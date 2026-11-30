import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import type { SweepOutcome } from '@dex-wallet/core'
import type { WalletKit } from '@dex-wallet/sdk'

/**
 * The reference minimal signer service (spec: "the one mitigation worth building").
 *
 * Run derivation and sweep signing HERE, in a separate minimal process; the main
 * application then holds no secret at all. The only operation is "sweep this
 * user's asset on this network". The destination is the treasury baked into the
 * service's kit at deploy time — no request field can name one, so a fully
 * compromised application can at worst sweep money to the treasury, which is
 * where it was going anyway.
 */
export interface SignerServiceOptions {
  /** A kit built with the treasury hard-coded (from the service's own environment). */
  kit: WalletKit
  /** Shared bearer token for the calling application. */
  authToken: string
  /** Bytes. Default 4096. */
  maxBodyBytes?: number
}

const SWEEP_FIELDS = new Set(['userId', 'networkId', 'assetId', 'dryRun'])

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
}

async function readBody(req: IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > max) throw new HttpError(413, 'request body too large')
    chunks.push(c as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'body is not JSON')
  }
}

/** Public view of an outcome: never includes error stacks or anything beyond code/message. */
function view(o: SweepOutcome) {
  if (o.status === 'failed') return { status: o.status, userId: o.userId, assetId: o.assetId, retryable: o.retryable, error: { code: o.error.code, message: o.error.message } }
  if (o.status === 'swept') {
    const r = o.result
    return { status: o.status, userId: o.userId, assetId: o.assetId, result: { strategy: r.strategy, amountSwept: r.amountSwept, amountArrived: r.amountArrived, gasCostNative: r.gasCostNative, sweepTxHash: r.sweepTxHash, txHashes: r.txHashes, blockNumber: r.blockNumber } }
  }
  if (o.status === 'skipped') return { status: o.status, userId: o.userId, assetId: o.assetId, reason: o.reason }
  return { status: o.status, userId: o.userId, assetId: o.assetId, plan: o.plan }
}

export function createSignerService(o: SignerServiceOptions): Server {
  const token = Buffer.from(`Bearer ${o.authToken}`)
  if (o.authToken.length < 32) throw new Error('authToken must be at least 32 characters')
  const max = o.maxBodyBytes ?? 4096

  return createServer(async (req, res) => {
    try {
      const auth = Buffer.from(req.headers.authorization ?? '')
      if (auth.length !== token.length || !timingSafeEqual(auth, token)) throw new HttpError(401, 'unauthorized')
      const url = new URL(req.url ?? '/', 'http://signer')

      if (req.method === 'GET' && url.pathname === '/v1/fingerprint') return json(res, 200, { fingerprint: o.kit.fingerprint() })
      if (req.method === 'GET' && url.pathname === '/v1/health') return json(res, 200, await o.kit.getRelayerHealth())

      if (req.method === 'POST' && url.pathname === '/v1/sweep') {
        const body = await readBody(req, max)
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'body must be an object')
        const b = body as Record<string, unknown>
        // Strict schema: anything else — a destination, a treasury, raw calldata — is refused outright.
        const extra = Object.keys(b).filter((k) => !SWEEP_FIELDS.has(k))
        if (extra.length) throw new HttpError(400, `unknown field(s): ${extra.join(', ')} — the destination is fixed by the service`)
        const { userId, networkId, assetId, dryRun } = b
        if (typeof userId !== 'string' || typeof networkId !== 'string' || typeof assetId !== 'string') throw new HttpError(400, 'userId, networkId and assetId are required strings')
        if (dryRun !== undefined && typeof dryRun !== 'boolean') throw new HttpError(400, 'dryRun must be a boolean')
        if (!o.kit.registry.hasAsset(assetId) || o.kit.registry.getAsset(assetId).networkId !== networkId) throw new HttpError(400, 'unknown asset for this network')
        const outcomes = await o.kit.sweep(userId, { networkId, assetId, dryRun: dryRun === true })
        return json(res, 200, outcomes.map(view))
      }
      throw new HttpError(404, 'not found')
    } catch (e) {
      if (e instanceof HttpError) return json(res, e.status, { error: e.message })
      return json(res, 500, { error: 'internal error' }) // never leak internals
    }
  })
}

/** What the main application uses. It holds a URL and a token — no key material. */
export class SignerClient {
  constructor(readonly baseUrl: string, readonly authToken: string, readonly fetchImpl: typeof fetch = fetch) {}

  async sweep(p: { userId: string; networkId: string; assetId: string; dryRun?: boolean }): Promise<unknown[]> {
    const r = await this.fetchImpl(`${this.baseUrl}/v1/sweep`, {
      method: 'POST', headers: { authorization: `Bearer ${this.authToken}`, 'content-type': 'application/json' }, body: JSON.stringify(p),
    })
    const body = await r.json()
    if (!r.ok) throw new Error(`signer service ${r.status}: ${(body as { error?: string }).error ?? ''}`)
    return body as unknown[]
  }
}
