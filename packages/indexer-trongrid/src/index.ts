import { createBase58check } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import { ConfigError, type IndexerAdapter, type RawTransfer, type Registry } from '@dex-wallet/core'
import { RestTransport } from '@dex-wallet/jsonrpc'

/**
 * TronGrid (Tron) account history. Its main job is native TRX: TRX transfers
 * emit no logs, so RPC-only mode reports tron:TRX as not covered. This adapter
 * fills that gap (inbound TransferContract history), plus TRC-20 inbound.
 * Only confirmed (solidified) transactions are returned.
 */
export interface TronGridIndexerOptions {
  registry: Registry
  baseUrl?: string
  /** TRON-PRO-API-KEY. Never logged. */
  apiKey?: string
  networkId?: string
  fetch?: typeof fetch
}

const b58c = createBase58check(sha256)
const fromHex41 = (h: string) => b58c.encode(hexToBytes(h.replace(/^0x/, '')))

interface TxRow {
  txID: string
  blockNumber: number
  block_timestamp: number
  ret?: Array<{ contractRet?: string }>
  raw_data: { contract: Array<{ type: string; parameter: { value: { owner_address?: string; to_address?: string; amount?: number } } }> }
}
interface Trc20Row { transaction_id: string; from: string; to: string; value: string; block_timestamp: number; token_info: { address: string } }

export function tronGridIndexer(o: TronGridIndexerOptions): IndexerAdapter {
  const networkId = o.networkId ?? 'tron'
  const rest = new RestTransport({
    urls: [o.baseUrl ?? 'https://api.trongrid.io'],
    ...(o.apiKey ? { headers: { 'TRON-PRO-API-KEY': o.apiKey } } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
  })
  const native = o.registry.getAsset(o.registry.getNetwork(networkId).nativeAssetId)
  const tokens = new Map(o.registry.assetsOf(networkId).filter((a) => a.kind === 'trc20').map((a) => [a.address!, a]))

  return {
    networkId,
    /**
     * ONE provider page per call (TronGrid rate-limits keyless clients hard):
     * the caller paces itself by passing back `nextCursor`, which is
     * "<address index>:<trx|trc20>:<fingerprint>". `fromBlock` filters results.
     */
    async getIncoming(p) {
      const want = new Set(p.assetIds ?? [native.id, ...[...tokens.values()].map((a) => a.id)])
      const kinds = (['trx', 'trc20'] as const).filter((k) => (k === 'trx' ? want.has(native.id) : [...tokens.values()].some((t) => want.has(t.id))))
      if (!kinds.length || !p.addresses.length) return { transfers: [] }
      const [ai = '0', k0 = kinds[0], fp = ''] = (p.sinceCursor ?? '').split(':')
      const i = Number(ai)
      const kind = (kinds as readonly string[]).includes(k0!) ? (k0 as 'trx' | 'trc20') : kinds[0]!
      const addr = p.addresses[i]
      if (!addr) return { transfers: [] }
      const q = new URLSearchParams({ only_to: 'true', only_confirmed: 'true', limit: String(Math.min(p.limit ?? 200, 200)), order_by: 'block_timestamp,asc' })
      if (fp) q.set('fingerprint', fp)
      const out: RawTransfer[] = []
      let next: string | undefined
      if (kind === 'trx') {
        const r = await rest.get<{ data?: TxRow[]; meta?: { fingerprint?: string } }>(`/v1/accounts/${addr}/transactions?${q}`)
        for (const tx of r.data ?? []) {
          if (tx.ret?.[0]?.contractRet && tx.ret[0].contractRet !== 'SUCCESS') continue
          const c = tx.raw_data.contract[0]
          const v = c?.parameter.value
          if (c?.type !== 'TransferContract' || !v?.to_address || !v.owner_address || !v.amount) continue
          const to = fromHex41(v.to_address)
          if (to !== addr) continue
          const blockNumber = BigInt(tx.blockNumber)
          if (p.fromBlock !== undefined && blockNumber < p.fromBlock) continue
          out.push({ networkId, assetId: native.id, from: fromHex41(v.owner_address), to, amount: BigInt(v.amount), txHash: tx.txID, eventIndex: 0, blockNumber, timestamp: Math.floor(tx.block_timestamp / 1000) })
        }
        next = r.meta?.fingerprint
      } else {
        const r = await rest.get<{ data?: Trc20Row[]; meta?: { fingerprint?: string } }>(`/v1/accounts/${addr}/transactions/trc20?${q}`)
        for (const t of r.data ?? []) {
          const asset = tokens.get(t.token_info.address)
          if (!asset || !want.has(asset.id) || t.to !== addr) continue // registry tokens only
          // The trc20 history omits block numbers; fetch them for matched rows only.
          const info = await rest.post<{ blockNumber?: number; log?: Array<{ topics: string[] }> }>('/walletsolidity/gettransactioninfobyid', { value: t.transaction_id })
          if (info.blockNumber === undefined) continue
          const blockNumber = BigInt(info.blockNumber)
          if (p.fromBlock !== undefined && blockNumber < p.fromBlock) continue
          const idx = (info.log ?? []).findIndex((l) => l.topics[0] === 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef')
          out.push({ networkId, assetId: asset.id, from: t.from, to: t.to, amount: BigInt(t.value), txHash: t.transaction_id, eventIndex: Math.max(idx, 0), blockNumber, timestamp: Math.floor(t.block_timestamp / 1000) })
        }
        next = r.meta?.fingerprint
      }
      if (next) return { transfers: out, nextCursor: `${i}:${kind}:${next}` }
      const ki = kinds.indexOf(kind)
      if (ki + 1 < kinds.length) return { transfers: out, nextCursor: `${i}:${kinds[ki + 1]}:` }
      if (i + 1 < p.addresses.length) return { transfers: out, nextCursor: `${i + 1}:${kinds[0]}:` }
      return { transfers: out }
    },
  }
}

export { ConfigError }
