import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { ConfigError, WebhookSignatureError, type IndexerAdapter, type RawTransfer, type Registry } from '@dex-wallet/core'
import { RpcTransport } from '@dex-wallet/jsonrpc'

/**
 * Alchemy (EVM). Webhooks: Notify "Address Activity", authenticated by
 * X-Alchemy-Signature = hex(HMAC-SHA256(signingKey, rawBody)). The signature is
 * checked over the raw bytes BEFORE parsing. A verified payload is still only a
 * hint: the orchestrator re-reads every transfer from chain.
 * Polling: alchemy_getAssetTransfers.
 */
export interface AlchemyIndexerOptions {
  networkId: string
  registry: Registry
  /** The webhook's signing key (Alchemy dashboard). */
  signingKey?: string
  /** For getIncoming: your Alchemy RPC URL (it embeds the API key, so it never appears in errors). */
  rpcUrl?: string
  fetch?: typeof fetch
}

interface Activity {
  fromAddress: string
  toAddress: string
  blockNum: string
  hash: string
  category: string
  rawContract?: { rawValue?: string; address?: string; decimals?: number }
  log?: { logIndex?: string }
}

const timingSafeHexEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

export function alchemyIndexer(o: AlchemyIndexerOptions): IndexerAdapter {
  const network = o.registry.getNetwork(o.networkId)
  if (network.family !== 'evm') throw new ConfigError('alchemyIndexer supports EVM networks')
  const tokens = new Map(o.registry.assetsOf(o.networkId).filter((a) => a.kind === 'erc20').map((a) => [a.address!.toLowerCase(), a]))
  const rpc = o.rpcUrl ? new RpcTransport({ urls: [o.rpcUrl], ...(o.fetch ? { fetch: o.fetch } : {}) }) : undefined

  const toRaw = (a: Activity, timestamp?: number): RawTransfer | undefined => {
    if (a.category !== 'token' && a.category !== 'erc20') return undefined // native value moves have no log to re-verify
    const asset = a.rawContract?.address ? tokens.get(a.rawContract.address.toLowerCase()) : undefined
    if (!asset || !a.log?.logIndex || !a.rawContract?.rawValue) return undefined // registry tokens only
    return {
      networkId: o.networkId, assetId: asset.id, from: a.fromAddress, to: a.toAddress,
      amount: BigInt(a.rawContract.rawValue), txHash: a.hash, eventIndex: Number(BigInt(a.log.logIndex)),
      blockNumber: BigInt(a.blockNum), ...(timestamp !== undefined ? { timestamp } : {}),
    }
  }

  return {
    networkId: o.networkId,

    async parseWebhook(req) {
      if (!o.signingKey) throw new ConfigError('alchemyIndexer: signingKey is required for webhooks')
      const given = (req.headers['x-alchemy-signature'] ?? req.headers['X-Alchemy-Signature'] ?? '').toLowerCase()
      const want = bytesToHex(hmac(sha256, utf8ToBytes(o.signingKey), req.rawBody))
      if (!timingSafeHexEqual(given, want)) throw new WebhookSignatureError() // before any parsing
      let body: { createdAt?: string; event?: { activity?: Activity[] } }
      try {
        body = JSON.parse(new TextDecoder().decode(req.rawBody))
      } catch {
        return []
      }
      const ts = body.createdAt ? Math.floor(Date.parse(body.createdAt) / 1000) : undefined
      return (body.event?.activity ?? []).map((a) => toRaw(a, ts)).filter((t): t is RawTransfer => !!t)
    },

    async getIncoming(p) {
      if (!rpc) throw new ConfigError('alchemyIndexer: rpcUrl is required for getIncoming')
      const contracts = [...tokens.values()].filter((a) => !p.assetIds || p.assetIds.includes(a.id)).map((a) => a.address!)
      const out: RawTransfer[] = []
      // cursor: "<address index>:<pageKey>"
      let [ai, pageKey] = (p.sinceCursor ?? '0:').split(/:(.*)/s) as [string, string | undefined]
      let idx = Number(ai)
      for (; idx < p.addresses.length; idx++, pageKey = '') {
        const r = await rpc.request<{ transfers: Array<{ uniqueId: string; from: string; to: string; blockNum: string; hash: string; category: string; rawContract: { value: string; address: string } }>; pageKey?: string }>(
          'alchemy_getAssetTransfers',
          [{ toAddress: p.addresses[idx], category: ['erc20'], contractAddresses: contracts, order: 'asc', withMetadata: false, excludeZeroValue: true,
            fromBlock: '0x' + (p.fromBlock ?? 0n).toString(16), toBlock: 'finalized', maxCount: '0x' + (p.limit ?? 1000).toString(16), ...(pageKey ? { pageKey } : {}) }],
        )
        for (const t of r.transfers) {
          const logIndex = /:log:(\d+)$/.exec(t.uniqueId)?.[1]
          const raw = toRaw({ fromAddress: t.from, toAddress: t.to, blockNum: t.blockNum, hash: t.hash, category: 'erc20', rawContract: { rawValue: t.rawContract.value, address: t.rawContract.address }, ...(logIndex ? { log: { logIndex: '0x' + Number(logIndex).toString(16) } } : {}) })
          if (raw) out.push(raw)
        }
        if (r.pageKey) return { transfers: out, nextCursor: `${idx}:${r.pageKey}` }
      }
      return { transfers: out }
    },
  }
}

/** For tests and for signing replays in staging: what Alchemy would send. */
export const alchemySignature = (signingKey: string, rawBody: Uint8Array) => bytesToHex(hmac(sha256, utf8ToBytes(signingKey), rawBody))
