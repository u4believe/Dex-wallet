import { utf8ToBytes } from '@noble/hashes/utils.js'
import { ConfigError, WebhookSignatureError, type IndexerAdapter, type RawTransfer, type Registry } from '@dex-wallet/core'

/**
 * Helius (Solana) enhanced-transaction webhooks. Helius authenticates by echoing
 * a secret you configure as the `Authorization` header — a shared secret, not a
 * signature over the body. That is weaker than an HMAC (TLS is what protects the
 * body in transit), which is acceptable only because the payload is never
 * trusted: every transfer is re-read from chain before anything is credited.
 */
export interface HeliusIndexerOptions {
  registry: Registry
  /** The exact Authorization header value configured on the Helius webhook. ≥ 32 chars. */
  authHeader: string
  networkId?: string
}

interface Enhanced {
  signature: string
  slot: number
  timestamp?: number
  tokenTransfers?: Array<{ fromUserAccount?: string; toUserAccount?: string; mint: string; tokenAmount: number | string }>
  nativeTransfers?: Array<{ fromUserAccount?: string; toUserAccount?: string; amount: number }>
}

function constantTimeEqual(a: string, b: string): boolean {
  const x = utf8ToBytes(a), y = utf8ToBytes(b)
  if (x.length !== y.length) return false
  let d = 0
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!
  return d === 0
}

/** "12.5" (UI units) → base units, exactly. Hint only: the chain re-read supplies the real amount. */
function uiToBase(v: number | string, decimals: number): bigint {
  const s = typeof v === 'number' ? v.toFixed(decimals) : v
  const [w, f = ''] = s.split('.')
  return BigInt((w ?? '0') + f.slice(0, decimals).padEnd(decimals, '0'))
}

export function heliusIndexer(o: HeliusIndexerOptions): IndexerAdapter {
  const networkId = o.networkId ?? 'solana'
  if (o.authHeader.length < 32) throw new ConfigError('heliusIndexer: authHeader must be at least 32 characters')
  const native = o.registry.getAsset(o.registry.getNetwork(networkId).nativeAssetId)
  const mints = new Map(o.registry.assetsOf(networkId).filter((a) => a.kind === 'spl').map((a) => [a.address!, a]))
  return {
    networkId,
    async parseWebhook(req) {
      const given = req.headers.authorization ?? req.headers.Authorization ?? ''
      if (!constantTimeEqual(given, o.authHeader)) throw new WebhookSignatureError() // before any parsing
      let txs: Enhanced[]
      try {
        txs = JSON.parse(new TextDecoder().decode(req.rawBody))
      } catch {
        return []
      }
      if (!Array.isArray(txs)) return []
      const out: RawTransfer[] = []
      for (const tx of txs) {
        const base = { networkId, txHash: tx.signature, blockNumber: BigInt(tx.slot), eventIndex: -1, ...(tx.timestamp ? { timestamp: tx.timestamp } : {}) }
        for (const t of tx.tokenTransfers ?? []) {
          const asset = mints.get(t.mint)
          if (!asset || !t.toUserAccount) continue // registry mints only
          out.push({ ...base, assetId: asset.id, from: t.fromUserAccount ?? 'unknown', to: t.toUserAccount, amount: uiToBase(t.tokenAmount, asset.decimals) })
        }
        for (const t of tx.nativeTransfers ?? []) {
          if (!t.toUserAccount || !(t.amount > 0)) continue
          out.push({ ...base, assetId: native.id, from: t.fromUserAccount ?? 'unknown', to: t.toUserAccount, amount: BigInt(t.amount) })
        }
      }
      return out
    },
  }
}
