import type { Asset, PriceSource, SkipReason, SweepPlan } from '@dex-wallet/core'

const HOUR = 3_600_000

/**
 * Relayer spend per network per rolling hour, with RESERVATIONS: before a sweep
 * is signed, its worst-case relayer cost (plan.maxRelayerCostNative) is set
 * aside, so concurrent sweeps cannot jointly blow through the cap. After the
 * sweep, the reservation becomes the actual cost. A failed sweep keeps its
 * reservation as spent: it may well have burned gas.
 */
export class SpendGuard {
  readonly #cap: Readonly<Record<string, bigint>>
  readonly #spent = new Map<string, Array<{ at: number; amount: bigint }>>()
  readonly #reserved = new Map<string, bigint>()
  readonly #now: () => number

  constructor(capPerHour: Record<string, bigint>, now: () => number = Date.now) {
    this.#cap = { ...capPerHour }
    this.#now = now
  }

  capFor(networkId: string): bigint | undefined {
    return this.#cap[networkId]
  }

  spentLastHour(networkId: string): bigint {
    const cutoff = this.#now() - HOUR
    const entries = (this.#spent.get(networkId) ?? []).filter((e) => e.at > cutoff)
    this.#spent.set(networkId, entries)
    return entries.reduce((s, e) => s + e.amount, 0n)
  }

  /** Try to set `amount` aside. Returns false (circuit open) if it would exceed the cap. */
  reserve(networkId: string, amount: bigint): boolean {
    const cap = this.#cap[networkId]
    if (cap === undefined) return true // no cap configured for this network
    const reserved = this.#reserved.get(networkId) ?? 0n
    if (this.spentLastHour(networkId) + reserved + amount > cap) return false
    this.#reserved.set(networkId, reserved + amount)
    return true
  }

  /** Turn a reservation into actual spend (or keep it whole when the actual is unknown). */
  settle(networkId: string, reserved: bigint, actual: bigint | undefined): void {
    const cap = this.#cap[networkId]
    if (cap === undefined) return
    this.#reserved.set(networkId, (this.#reserved.get(networkId) ?? 0n) - reserved)
    const amount = actual === undefined ? reserved : actual > 0n ? actual : 0n
    if (amount > 0n) this.#spent.set(networkId, [...(this.#spent.get(networkId) ?? []), { at: this.#now(), amount }])
  }
}

/** Sweeps per deposit address per rolling hour: one address cannot drive the loop. */
export class AddressRateLimiter {
  readonly #max: number
  readonly #hits = new Map<string, number[]>()
  readonly #now: () => number

  constructor(maxPerHour: number, now: () => number = Date.now) {
    this.#max = maxPerHour
    this.#now = now
  }

  allow(key: string): boolean {
    const cutoff = this.#now() - HOUR
    const hits = (this.#hits.get(key) ?? []).filter((t) => t > cutoff)
    this.#hits.set(key, hits)
    return hits.length < this.#max
  }

  record(key: string): void {
    this.#hits.set(key, [...(this.#hits.get(key) ?? []), this.#now()])
  }
}

/** Decimal string → integer scaled by 1e8. Exact; no floating point near money. */
export function decimalToE8(d: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(d.trim())
  if (!m) throw new Error(`not a decimal price: ${d}`)
  return BigInt(m[1]! + (m[2] ?? '').slice(0, 8).padEnd(8, '0'))
}

/**
 * Skip unless valueUSD(amount) ≥ gasCostUSD × minProfitMultiple. Without a
 * price for either side, the gate does not guess: the registry's minAmount
 * floor (already applied by the sweeper) is the only gate.
 */
export async function economicGate(
  plan: SweepPlan, asset: Asset, native: Asset, multiple: number, prices: PriceSource | undefined,
): Promise<SkipReason | undefined> {
  if (!prices || plan.maxRelayerCostNative <= 0n || asset.kind === 'native') return undefined
  const [pa, pn] = await Promise.all([prices.usdPrice(asset.id), prices.usdPrice(native.id)])
  if (pa === undefined || pn === undefined) return undefined
  // value and cost in USD × 1e8 × 10^(decimals) — compare cross-multiplied to stay in integers
  const value = plan.amount * decimalToE8(pa) * 10n ** BigInt(native.decimals)
  const cost = plan.maxRelayerCostNative * decimalToE8(pn) * 10n ** BigInt(asset.decimals)
  return value * 1000n >= cost * BigInt(Math.round(multiple * 1000)) ? undefined : 'below-profit-threshold'
}
