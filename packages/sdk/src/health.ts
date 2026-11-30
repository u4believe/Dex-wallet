import type { SweeperAdapter } from '@dex-wallet/core'

export type RelayerStatus = 'ok' | 'low' | 'critical'

export interface RelayerHealth {
  networkId: string
  address: string
  gasBalance: bigint
  /** From the running average relayer cost of completed sweeps; Infinity until one has completed. */
  estimatedSweepsRemaining: number
  status: RelayerStatus
  spentLastHour: bigint
}

export type RelayerEvent = { type: 'relayer.low' | 'relayer.critical' | 'relayer.ok'; health: RelayerHealth }

export interface RelayerThresholds {
  /** Native base units. At or below: 'low' (alert). */
  low: bigint
  /** Native base units. At or below: 'critical' (alert, and sweeping on this network stops). */
  critical: bigint
}

/**
 * Relayer gas health per network. Emits relayer.low / relayer.critical on
 * status transitions; sweeping halts at critical rather than burning through
 * retries on transactions that cannot pay.
 */
export class RelayerMonitor {
  readonly #thresholds: Readonly<Record<string, RelayerThresholds>>
  readonly #status = new Map<string, RelayerStatus>()
  readonly #cache = new Map<string, { at: number; balance: bigint }>()
  readonly #costs = new Map<string, { n: bigint; total: bigint }>()
  readonly #ttlMs: number
  readonly #emit: (e: RelayerEvent) => void

  constructor(thresholds: Record<string, RelayerThresholds>, emit: (e: RelayerEvent) => void, ttlMs = 15_000) {
    this.#thresholds = { ...thresholds }
    this.#emit = emit
    this.#ttlMs = ttlMs
  }

  recordCost(networkId: string, cost: bigint): void {
    if (cost <= 0n) return
    const c = this.#costs.get(networkId) ?? { n: 0n, total: 0n }
    this.#costs.set(networkId, { n: c.n + 1n, total: c.total + cost })
  }

  /** Drop the cached balance (after a sweep spent gas). */
  invalidate(networkId: string): void {
    this.#cache.delete(networkId)
  }

  async check(s: SweeperAdapter, spentLastHour: bigint, fresh = false): Promise<RelayerHealth> {
    const id = s.network.id
    const cached = this.#cache.get(id)
    const balance = !fresh && cached && Date.now() - cached.at < this.#ttlMs ? cached.balance : await s.relayerBalance()
    this.#cache.set(id, { at: Date.now(), balance })
    const t = this.#thresholds[id]
    const status: RelayerStatus = !t ? 'ok' : balance <= t.critical ? 'critical' : balance <= t.low ? 'low' : 'ok'
    const c = this.#costs.get(id)
    const health: RelayerHealth = {
      networkId: id, address: s.relayerAddress, gasBalance: balance, status, spentLastHour,
      estimatedSweepsRemaining: c && c.n > 0n ? Number(balance / (c.total / c.n || 1n)) : Number.POSITIVE_INFINITY,
    }
    const prev = this.#status.get(id) ?? 'ok'
    if (status !== prev) {
      this.#status.set(id, status)
      this.#emit({ type: status === 'ok' ? 'relayer.ok' : status === 'low' ? 'relayer.low' : 'relayer.critical', health })
    }
    return health
  }
}
