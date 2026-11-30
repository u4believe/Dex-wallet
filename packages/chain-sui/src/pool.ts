import type { ObjectRef } from './tx.js'

export interface PoolCoin {
  ref: ObjectRef
  balance: bigint
}

/**
 * The relayer's gas-coin pool. A sponsored transaction locks the sponsor's gas
 * coin for that transaction: two in-flight transactions sharing one coin
 * version equivocate, and the coin is locked until the epoch ends. So every
 * sweep LEASES a distinct coin, and a coin returns to the pool only with its
 * post-transaction version. A coin whose fate is unknown is quarantined, never
 * re-used, until its on-chain version has been re-read.
 */
export class GasCoinPool {
  readonly #free: PoolCoin[] = []
  readonly #leased = new Map<string, PoolCoin>()
  readonly #quarantined = new Set<string>()
  readonly #waiters: Array<() => void> = []

  constructor(coins: PoolCoin[]) {
    for (const c of coins) this.#free.push(c)
    this.#sort()
  }

  get size(): number {
    return this.#free.length + this.#leased.size
  }

  get available(): number {
    return this.#free.length
  }

  /** Lease the smallest coin that covers `minBalance`, waiting if all are leased. */
  async lease(minBalance: bigint, timeoutMs = 60_000): Promise<PoolCoin> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const i = this.#free.findIndex((c) => c.balance >= minBalance)
      if (i >= 0) {
        const [c] = this.#free.splice(i, 1)
        this.#leased.set(c!.ref.objectId, c!)
        return c!
      }
      if (this.#free.length === 0 && this.#leased.size === 0) throw new Error('gas pool is empty')
      if (this.#leased.size === 0) throw new Error(`no pool coin holds ${minBalance} MIST`)
      if (Date.now() > until) throw new Error('timed out waiting for a free gas coin')
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve)
        setTimeout(resolve, 1_000).unref?.()
      })
    }
  }

  /** Return a coin with its new version and balance (from transaction effects). */
  release(objectId: string, next: PoolCoin): void {
    if (!this.#leased.delete(objectId)) throw new Error('releasing a coin that is not leased')
    this.#quarantined.delete(objectId)
    this.#free.push(next)
    this.#sort()
    this.#waiters.shift()?.()
  }

  /** The transaction's fate is unknown: keep the coin out of circulation until re-read from chain. */
  quarantine(objectId: string): void {
    if (this.#leased.has(objectId)) this.#quarantined.add(objectId)
  }

  isQuarantined(objectId: string): boolean {
    return this.#quarantined.has(objectId)
  }

  #sort(): void {
    this.#free.sort((a, b) => (a.balance < b.balance ? -1 : a.balance > b.balance ? 1 : 0))
  }
}
