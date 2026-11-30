import { RpcError } from '@dex-wallet/core'

export interface RpcCall {
  method: string
  params: readonly unknown[]
}

export interface RpcTransportOptions {
  /** Failover order. These are the only hosts the transport will ever contact. */
  urls: readonly string[]
  fetch?: typeof fetch
  timeoutMs?: number
  /** Full passes over the URL list before giving up on a retryable failure. */
  maxRounds?: number
  /** Calls per JSON-RPC batch request. Providers commonly cap this. */
  maxBatchSize?: number
}

/** JSON-RPC error codes that mean "this node is unhappy", not "your call is wrong". */
const RETRYABLE_RPC_CODES = new Set([-32005, -32603, -32000, 429])
const RETRYABLE_MESSAGE = /rate|limit exceeded|too many requests|timeout|timed out|unavailable|overloaded|header not found|busy/i

interface JsonRpcResponse {
  id: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

/**
 * Minimal JSON-RPC over HTTP with ordered failover. Error messages refer to
 * endpoints by index only: provider URLs routinely carry API keys.
 */
export class RpcTransport {
  readonly #urls: readonly string[]
  readonly #fetch: typeof fetch
  readonly #timeoutMs: number
  readonly #maxRounds: number
  readonly #maxBatch: number
  #active = 0
  #nextId = 1
  #batchUnsupported = false

  constructor(opts: RpcTransportOptions) {
    if (opts.urls.length === 0) throw new RpcError('No RPC URLs configured')
    for (const u of opts.urls) {
      const p = new URL(u).protocol
      if (p !== 'https:' && p !== 'http:') throw new RpcError('JSON-RPC transport supports http(s) URLs only')
    }
    this.#urls = [...opts.urls]
    const f = opts.fetch ?? globalThis.fetch
    if (!f) throw new RpcError('No fetch implementation available; pass opts.fetch')
    this.#fetch = f
    this.#timeoutMs = opts.timeoutMs ?? 15_000
    this.#maxRounds = opts.maxRounds ?? 2
    this.#maxBatch = opts.maxBatchSize ?? 50
  }

  async request<T = unknown>(method: string, params: readonly unknown[] = []): Promise<T> {
    const [res] = await this.#withFailover([{ method, params }])
    return unwrap(res!, method) as T
  }

  /**
   * Many calls, results in input order. Each element is either the result or
   * an RpcError for that call; transport failures throw for the whole batch.
   */
  async batch(calls: readonly RpcCall[]): Promise<Array<unknown | RpcError>> {
    const out: Array<unknown | RpcError> = []
    for (let i = 0; i < calls.length; i += this.#maxBatch) {
      const chunk = calls.slice(i, i + this.#maxBatch)
      const res = await this.#withFailover(chunk)
      res.forEach((r, j) => {
        try {
          out.push(unwrap(r, chunk[j]!.method))
        } catch (e) {
          out.push(e as RpcError)
        }
      })
    }
    return out
  }

  async #withFailover(calls: readonly RpcCall[]): Promise<JsonRpcResponse[]> {
    let last: RpcError | undefined
    const attempts = this.#urls.length * this.#maxRounds
    for (let a = 0; a < attempts; a++) {
      const idx = (this.#active + a) % this.#urls.length
      try {
        const res = await this.#send(idx, calls)
        // A node-side retryable error on any element fails over the whole call.
        const bad = res.find((r) => r.error && isRetryable(r.error))
        if (bad) throw new RpcError(`rpc[${idx}] ${bad.error!.message}`, { rpcCode: bad.error!.code, retryable: true })
        this.#active = idx
        return res
      } catch (e) {
        if (!(e instanceof RpcError) || !e.retryable) throw e
        last = e
      }
    }
    throw last ?? new RpcError('All RPC endpoints failed', { retryable: true })
  }

  async #send(idx: number, calls: readonly RpcCall[]): Promise<JsonRpcResponse[]> {
    const useBatch = calls.length > 1 && !this.#batchUnsupported
    if (calls.length > 1 && !useBatch) {
      const out: JsonRpcResponse[] = []
      for (const c of calls) out.push(...(await this.#send(idx, [c])))
      return out
    }
    const payload = calls.map((c) => ({ jsonrpc: '2.0', id: this.#nextId++, method: c.method, params: c.params }))
    const body = JSON.stringify(useBatch ? payload : payload[0], (_k, v) => (typeof v === 'bigint' ? toHex(v) : v))

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.#timeoutMs)
    let resp: Response
    try {
      resp = await this.#fetch(this.#urls[idx]!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: ctrl.signal,
      })
    } catch (e) {
      const aborted = e instanceof Error && e.name === 'AbortError'
      throw new RpcError(`rpc[${idx}] ${aborted ? 'timed out' : 'unreachable'}`, { retryable: true })
    } finally {
      clearTimeout(timer)
    }
    if (resp.status === 429 || resp.status >= 500) {
      throw new RpcError(`rpc[${idx}] HTTP ${resp.status}`, { retryable: true })
    }
    let json: unknown
    try {
      json = await resp.json()
    } catch {
      throw new RpcError(`rpc[${idx}] returned non-JSON (HTTP ${resp.status})`, { retryable: true })
    }

    if (useBatch) {
      if (!Array.isArray(json)) {
        // Provider rejected batching. Remember, and retry one by one.
        this.#batchUnsupported = true
        return this.#send(idx, calls)
      }
      const byId = new Map((json as JsonRpcResponse[]).map((r) => [r.id, r]))
      return payload.map((p) => byId.get(p.id) ?? missing(idx))
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new RpcError(`rpc[${idx}] malformed response`, { retryable: true })
    return [json as JsonRpcResponse]
  }
}

const missing = (idx: number): never => {
  throw new RpcError(`rpc[${idx}] batch response missing an id`, { retryable: true })
}

function isRetryable(err: { code: number; message: string }): boolean {
  if (/execution reverted|revert|invalid opcode|out of gas/i.test(err.message)) return false
  return RETRYABLE_RPC_CODES.has(err.code) && RETRYABLE_MESSAGE.test(err.message)
}

function unwrap(r: JsonRpcResponse, method: string): unknown {
  if (r.error) throw new RpcError(`${method}: ${r.error.message}`, { rpcCode: r.error.code })
  if (!('result' in r)) throw new RpcError(`${method}: response has neither result nor error`)
  return r.result
}

export const toHex = (n: bigint | number): string => '0x' + BigInt(n).toString(16)
export const fromHex = (h: unknown): bigint => {
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]*$/.test(h)) throw new RpcError(`expected hex quantity, got ${typeof h}`)
  return h === '0x' ? 0n : BigInt(h)
}

// ---------------------------------------------------------------------------
// REST (JSON over HTTP POST), for node APIs that are not JSON-RPC (Tron, Aptos).
// Same failover and redaction rules as RpcTransport.
// ---------------------------------------------------------------------------

export interface RestTransportOptions {
  /** Base URLs in failover order, e.g. https://api.trongrid.io */
  urls: readonly string[]
  fetch?: typeof fetch
  timeoutMs?: number
  maxRounds?: number
  /** Extra headers (e.g. an API key header). Never logged. */
  headers?: Record<string, string>
}

export class RestTransport {
  readonly #urls: readonly string[]
  readonly #fetch: typeof fetch
  readonly #timeoutMs: number
  readonly #maxRounds: number
  readonly #headers: Record<string, string>
  #active = 0

  constructor(opts: RestTransportOptions) {
    if (opts.urls.length === 0) throw new RpcError('No API URLs configured')
    for (const u of opts.urls) {
      const p = new URL(u).protocol
      if (p !== 'https:' && p !== 'http:') throw new RpcError('REST transport supports http(s) URLs only')
    }
    this.#urls = opts.urls.map((u) => u.replace(/\/+$/, ''))
    const f = opts.fetch ?? globalThis.fetch
    if (!f) throw new RpcError('No fetch implementation available; pass opts.fetch')
    this.#fetch = f
    this.#timeoutMs = opts.timeoutMs ?? 15_000
    this.#maxRounds = opts.maxRounds ?? 3
    this.#headers = { ...(opts.headers ?? {}) }
  }

  /** The active base URL, for building a JSON-RPC sub-endpoint. Never put this in an error. */
  baseUrls(): readonly string[] {
    return this.#urls
  }

  /** POST a JSON body. */
  post<T = unknown>(path: string, body: unknown = {}): Promise<T> {
    return this.#send<T>('POST', path, JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), 'application/json', false) as Promise<T>
  }

  /** POST raw bytes (e.g. a BCS-encoded transaction). */
  postBytes<T = unknown>(path: string, body: Uint8Array, contentType: string): Promise<T> {
    return this.#send<T>('POST', path, body, contentType, false) as Promise<T>
  }

  /** GET; a 404 throws. */
  get<T = unknown>(path: string): Promise<T> {
    return this.#send<T>('GET', path, undefined, undefined, false) as Promise<T>
  }

  /** GET; a 404 returns null (e.g. an account that has never transacted). */
  getOrNull<T = unknown>(path: string): Promise<T | null> {
    return this.#send<T>('GET', path, undefined, undefined, true)
  }

  async #send<T>(method: 'GET' | 'POST', path: string, body: string | Uint8Array | undefined, contentType: string | undefined, nullOn404: boolean): Promise<T | null> {
    let last: RpcError | undefined
    for (let a = 0; a < this.#urls.length * this.#maxRounds; a++) {
      const idx = (this.#active + a) % this.#urls.length
      // Between full rounds over the URL list, back off: rate limits (429) do not clear instantly.
      if (a > 0 && a % this.#urls.length === 0) await new Promise((r) => setTimeout(r, 500 * 2 ** (a / this.#urls.length - 1)))
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), this.#timeoutMs)
      try {
        const resp = await this.#fetch(this.#urls[idx]! + path, {
          method,
          headers: { accept: 'application/json', ...(contentType ? { 'content-type': contentType } : {}), ...this.#headers },
          ...(body !== undefined ? { body: body as NonNullable<RequestInit['body']> } : {}),
          signal: ctrl.signal,
        })
        if (resp.status === 429 || resp.status >= 500) throw new RpcError(`api[${idx}] HTTP ${resp.status}`, { retryable: true })
        const text = await resp.text()
        if (resp.status === 404 && nullOn404) return null
        if (!resp.ok) {
          // Node error bodies are safe to surface (they never contain our URL); trim to keep errors readable.
          throw new RpcError(`api[${idx}] ${path.split('?')[0]}: HTTP ${resp.status} ${text.slice(0, 300)}`, { rpcCode: resp.status })
        }
        let json: unknown
        try {
          json = text === '' ? {} : JSON.parse(text)
        } catch {
          throw new RpcError(`api[${idx}] ${path.split('?')[0]}: non-JSON response`, { retryable: true })
        }
        this.#active = idx
        return json as T
      } catch (e) {
        const err = e instanceof RpcError ? e
          : new RpcError(`api[${idx}] ${e instanceof Error && e.name === 'AbortError' ? 'timed out' : 'unreachable'}`, { retryable: true })
        if (!err.retryable) throw err
        last = err
      } finally {
        clearTimeout(timer)
      }
    }
    throw last ?? new RpcError('All API endpoints failed', { retryable: true })
  }
}
