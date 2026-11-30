import { randomBytes } from 'node:crypto'
import { NonceStalledError } from '@dex-wallet/core'
import type { NonceStore } from '@dex-wallet/chain-evm'

/**
 * A shared EVM relayer nonce store over Redis — for developers who must run
 * several sweeper processes per relayer per network. This is the one place the
 * SDK's zero-database claim bends; the docs say so plainly.
 *
 * Each `withNonce` holds a Redis lock (SET NX PX + random token, released by
 * an atomic compare-and-delete) for the duration of sign-and-broadcast, and
 * keeps the next nonce in Redis. As with the in-memory store, if the chain's
 * pending nonce is ever AHEAD of the store, something outside the store sent
 * from this relayer, and the store refuses loudly.
 */
export interface RedisCommands {
  /** SET key value NX PX ms → true if set. */
  setNxPx(key: string, value: string, ms: number): Promise<boolean>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  del(key: string): Promise<void>
  /** Delete `key` only if it still holds `token` (atomic). */
  compareAndDelete(key: string, token: string): Promise<void>
}

const CAD = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"

/** Adapter for node-redis v4 (`createClient()`). */
export function fromNodeRedis(c: {
  set(k: string, v: string, o?: { NX?: boolean; PX?: number }): Promise<string | null>
  get(k: string): Promise<string | null>
  del(k: string): Promise<number>
  eval(script: string, o: { keys: string[]; arguments: string[] }): Promise<unknown>
}): RedisCommands {
  return {
    setNxPx: async (k, v, ms) => (await c.set(k, v, { NX: true, PX: ms })) === 'OK',
    get: (k) => c.get(k),
    set: async (k, v) => { await c.set(k, v) },
    del: async (k) => { await c.del(k) },
    compareAndDelete: async (k, t) => { await c.eval(CAD, { keys: [k], arguments: [t] }) },
  }
}

/** Adapter for ioredis. */
export function fromIoredis(c: {
  set(k: string, v: string, ...args: Array<string | number>): Promise<string | null>
  get(k: string): Promise<string | null>
  del(k: string): Promise<number>
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>
}): RedisCommands {
  return {
    setNxPx: async (k, v, ms) => (await c.set(k, v, 'PX', ms, 'NX')) === 'OK',
    get: (k) => c.get(k),
    set: async (k, v) => { await c.set(k, v) },
    del: async (k) => { await c.del(k) },
    compareAndDelete: async (k, t) => { await c.eval(CAD, 1, k, t) },
  }
}

export interface RedisNonceStoreOptions {
  redis: RedisCommands
  /** Key namespace. Default "dwk:nonce". */
  prefix?: string
  /** Lock lease. Must exceed one sign-and-broadcast. Default 30s. */
  lockTtlMs?: number
  /** Give up acquiring the lock after this long. Default 60s. */
  acquireTimeoutMs?: number
}

export class RedisNonceStore implements NonceStore {
  readonly #r: RedisCommands
  readonly #prefix: string
  readonly #ttl: number
  readonly #timeout: number

  constructor(o: RedisNonceStoreOptions) {
    this.#r = o.redis
    this.#prefix = o.prefix ?? 'dwk:nonce'
    this.#ttl = o.lockTtlMs ?? 30_000
    this.#timeout = o.acquireTimeoutMs ?? 60_000
  }

  async withNonce<T>(key: string, chainPending: () => Promise<bigint>, fn: (nonce: bigint) => Promise<T>): Promise<T> {
    const lock = `${this.#prefix}:${key}:lock`
    const next = `${this.#prefix}:${key}:next`
    const token = randomBytes(16).toString('hex')
    const until = Date.now() + this.#timeout
    for (let delay = 20; !(await this.#r.setNxPx(lock, token, this.#ttl)); delay = Math.min(delay * 2, 500)) {
      if (Date.now() > until) throw new NonceStalledError(`could not acquire the relayer nonce lock for ${key} within ${this.#timeout}ms`)
      await new Promise((r) => setTimeout(r, delay + Math.floor(Math.random() * delay)))
    }
    try {
      const onChain = await chainPending()
      const stored = await this.#r.get(next)
      const local = stored === null ? undefined : BigInt(stored)
      if (local !== undefined && onChain > local) {
        await this.#r.del(next)
        throw new NonceStalledError(`relayer nonce advanced outside the shared store (chain pending ${onChain}, store ${local}): every sender must use this store`)
      }
      const nonce = local ?? onChain
      try {
        const out = await fn(nonce)
        await this.#r.set(next, (nonce + 1n).toString())
        return out
      } catch (e) {
        await this.#r.del(next) // resync from chain next time
        throw e
      }
    } finally {
      await this.#r.compareAndDelete(lock, token)
    }
  }
}
