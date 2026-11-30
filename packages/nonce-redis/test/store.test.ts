import { describe, expect, test } from 'vitest'
import { NonceStalledError } from '@dex-wallet/core'
import { RedisNonceStore, type RedisCommands } from '../src/index.js'

/** A faithful in-memory model of the five Redis commands (with PX expiry). */
function fakeRedis(): RedisCommands & { data: Map<string, { v: string; exp?: number }> } {
  const data = new Map<string, { v: string; exp?: number }>()
  const live = (k: string) => { const e = data.get(k); if (e?.exp !== undefined && e.exp <= Date.now()) { data.delete(k); return undefined } return e }
  return {
    data,
    setNxPx: async (k, v, ms) => { if (live(k)) return false; data.set(k, { v, exp: Date.now() + ms }); return true },
    get: async (k) => live(k)?.v ?? null,
    set: async (k, v) => { data.set(k, { v }) },
    del: async (k) => { data.delete(k) },
    compareAndDelete: async (k, t) => { if (live(k)?.v === t) data.delete(k) },
  }
}

describe('RedisNonceStore', () => {
  test('two "processes" sharing one store hand out distinct, gapless nonces under concurrency', async () => {
    const redis = fakeRedis()
    const p1 = new RedisNonceStore({ redis })
    const p2 = new RedisNonceStore({ redis })
    let chain = 100n // pending count on chain advances as txs are "broadcast"
    const used: bigint[] = []
    const send = (s: RedisNonceStore) => s.withNonce('8453:0xrelayer', async () => chain, async (n) => {
      await new Promise((r) => setTimeout(r, Math.random() * 10))
      used.push(n)
      chain = n + 1n
      return n
    })
    await Promise.all(Array.from({ length: 30 }, (_, i) => send(i % 2 ? p1 : p2)))
    expect([...used].sort((a, b) => (a < b ? -1 : 1))).toEqual(Array.from({ length: 30 }, (_, i) => 100n + BigInt(i)))
  })

  test('a sender outside the store is detected loudly; the store resyncs afterwards', async () => {
    const redis = fakeRedis()
    const s = new RedisNonceStore({ redis })
    await s.withNonce('k', async () => 5n, async (n) => n)
    await expect(s.withNonce('k', async () => 9n, async (n) => n)).rejects.toBeInstanceOf(NonceStalledError)
    expect(await s.withNonce('k', async () => 9n, async (n) => n)).toBe(9n)
  })

  test('a failed broadcast does not consume the nonce; the lock is always released', async () => {
    const redis = fakeRedis()
    const s = new RedisNonceStore({ redis })
    await expect(s.withNonce('k', async () => 3n, async () => { throw new Error('nonce too low') })).rejects.toThrow()
    expect(await s.withNonce('k', async () => 3n, async (n) => n)).toBe(3n)
    expect([...redis.data.keys()].some((k) => k.endsWith(':lock'))).toBe(false)
  })

  test('a crashed holder\'s lock expires; another process proceeds', async () => {
    const redis = fakeRedis()
    await redis.setNxPx('dwk:nonce:k:lock', 'dead-process', 50) // never released
    const s = new RedisNonceStore({ redis, acquireTimeoutMs: 2_000 })
    expect(await s.withNonce('k', async () => 1n, async (n) => n)).toBe(1n)
  })
})
