import {
  ConfigError,
  SCHEME_ID,
  WalletKitError,
  WebhookSignatureError,
  verifyRegistry,
  type Asset,
  type CreditEvent,
  type DepositEvent,
  type Dwp1Keyring,
  type IndexerAdapter,
  type InboundTransfer,
  type RawTransfer,
  type PriceSource,
  type Registry,
  type RegistryReader,
  type RegistryReport,
  type SweepGuard,
  type SweepOutcome,
  type SweeperAdapter,
  type ChainReader,
  type VerificationMode,
  type WebhookRequest,
} from '@dex-wallet/core'
import { AddressRateLimiter, SpendGuard, economicGate } from './limits.js'
import { RelayerMonitor, type RelayerEvent, type RelayerHealth, type RelayerThresholds } from './health.js'

export type KitEvent =
  | RelayerEvent
  | { type: 'circuit.open'; networkId: string; spentLastHour: bigint; cap: bigint }
  | { type: 'credit.retry'; creditId: string; attempt: number; error: unknown }
  | { type: 'sweep.failed'; outcome: Extract<SweepOutcome, { status: 'failed' }> }
  | { type: 'webhook.rejected'; networkId: string; reason: string }
  | { type: 'sweeping.changed'; networkId: string; state: 'on' | 'off' }
  /** Credit-on-deposit cannot see these assets on this network (no reader coverage and no indexer): they will not be credited. */
  | { type: 'deposit.notCovered'; networkId: string; assetIds: string[] }

export interface Limits {
  /** Economic gate: amount must be worth ≥ this × the worst-case relayer cost. Needs a priceSource. Default 3. */
  minProfitMultiple?: number
  /** Hourly relayer spend cap per network, native base units. The control that matters against dust floods. */
  relayerSpendPerHour?: Record<string, bigint>
  /** Sweeps per deposit address per hour. */
  sweepsPerAddressPerHour?: number
  /** Relayer balance thresholds per network. */
  relayer?: Record<string, RelayerThresholds>
}

export interface OrchestratorOptions {
  registry: Registry
  keyring: Dwp1Keyring
  /** One per network that has a treasury. Looked up by network id. */
  sweepers: readonly SweeperAdapter[]
  /**
   * Readers for enabled networks WITHOUT a treasury: deposits there stay at the
   * users' own addresses (never sent anywhere), but addresses, balances and
   * deposit detection still work.
   */
  readers?: readonly ChainReader[]
  /** Initial sweeping state per network id (default 'on' wherever a sweeper exists). */
  sweeping?: Readonly<Record<string, 'on' | 'off'>>
  limits?: Limits
  priceSource?: PriceSource
  indexers?: Readonly<Record<string, IndexerAdapter>>
  onEvent?: (e: KitEvent) => void
  /** Webhook deliveries older than this are dropped (replays are harmless anyway). Default 10 minutes. */
  webhookMaxAgeMs?: number
}

interface WatchCommon {
  userIds: readonly string[] | (() => AsyncIterable<string>)
  onError: (e: Error) => void
  intervalMs?: number
  concurrency?: number
  retry?: { initialMs?: number; maxMs?: number }
}

/** Credit-on-sweep (default): credit `amountArrived` once the sweep is final, keyed on the sweep tx hash. */
export interface CreditOnSweep {
  creditPolicy?: 'on-sweep'
  /** Retried with backoff; the loop never advances past a failing credit. */
  onSweep: (e: CreditEvent) => Promise<void>
  /**
   * Crash recovery: on start (and every `everyTicks` ticks), reconcile each
   * network over its lookback window and re-deliver any sweep the ledger is
   * missing. Safe because credits are idempotent on creditId.
   */
  recovery?: {
    lookbackBlocks: Readonly<Record<string, bigint>>
    isCredited: (creditIds: string[]) => Promise<ReadonlySet<string>>
    everyTicks?: number
  }
}

/** Credit-on-deposit at the finality gate (the honest default for on-deposit). */
export interface CreditOnDepositFinal {
  creditPolicy: 'on-deposit'
  creditBeforeFinality?: false
  onDeposit: (e: DepositEvent) => Promise<void>
  /** Blocks/slots to rescan on start (deposits are idempotent on depositId). Default 1,000. */
  depositLookback?: bigint
}

/**
 * Credit-on-deposit BEFORE finality: faster UX, three-state lifecycle. Opting in
 * makes `onDropped` a required field — the type system will not let you take
 * fast credits without writing the reversal path. Needs an indexer with `subscribe`.
 */
export interface CreditOnDepositFast {
  creditPolicy: 'on-deposit'
  creditBeforeFinality: true
  onDeposit: (e: DepositEvent) => Promise<void>
  onDropped: (e: DepositEvent) => Promise<void>
  depositLookback?: bigint
}

export type WatchOptions = WatchCommon & (CreditOnSweep | CreditOnDepositFinal | CreditOnDepositFast)

export interface ReconcileParams {
  userIds: readonly string[]
  networkId: string
  fromBlock: bigint
  toBlock?: bigint
  /** The developer's ledger: which of these credit ids already exist. */
  isCredited?: (creditIds: string[]) => Promise<ReadonlySet<string>>
}

export interface ReconcileReport {
  networkId: string
  fromBlock: bigint
  scannedTo: bigint
  /** Every treasury inbound from a candidate user's deposit address in the window. */
  onChain: CreditEvent[]
  /** Those the ledger does not have: credit these (idempotently). */
  missing: CreditEvent[]
  totals: Record<string, { onChain: bigint; credited: bigint }>
  /** Assets this network's reader cannot see in this mode (stated, not faked). */
  notCovered: string[]
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Ties the chain sweepers together: limits and health are enforced through the
 * sweepers' `guard` hook (after planning, before signing); credits are keyed on
 * the sweep transaction hash; nothing is persisted.
 */
export class Orchestrator {
  readonly registry: Registry
  readonly #keyring: Dwp1Keyring
  readonly #sweepers: ReadonlyMap<string, SweeperAdapter>
  readonly #readers: ReadonlyMap<string, ChainReader>
  readonly #sweepingOn = new Map<string, boolean>()
  readonly #spend: SpendGuard
  readonly #rate: AddressRateLimiter | undefined
  readonly #monitor: RelayerMonitor
  readonly #multiple: number
  readonly #prices: PriceSource | undefined
  readonly #indexers: Readonly<Record<string, IndexerAdapter>>
  readonly #emit: (e: KitEvent) => void
  readonly #webhookMaxAgeMs: number
  readonly #circuitNotified = new Map<string, number>()
  readonly #nudged = new Set<string>()

  constructor(o: OrchestratorOptions) {
    this.registry = o.registry
    this.#keyring = o.keyring
    const map = new Map<string, SweeperAdapter>()
    for (const s of o.sweepers) {
      if (map.has(s.network.id)) throw new ConfigError(`Two sweepers for network "${s.network.id}"`)
      map.set(s.network.id, s)
    }
    const readers = new Map<string, ChainReader>([...map].map(([id, s]) => [id, s.reader]))
    for (const r of o.readers ?? []) {
      if (map.has(r.network.id)) throw new ConfigError(`Network "${r.network.id}" has both a sweeper and a separate reader`)
      readers.set(r.network.id, r)
    }
    for (const n of o.registry.enabledNetworks()) {
      if (!readers.has(n.id)) throw new ConfigError(`Network "${n.id}" is enabled but has neither a sweeper nor a reader`)
    }
    this.#sweepers = map
    this.#readers = readers
    for (const id of map.keys()) this.#sweepingOn.set(id, (o.sweeping?.[id] ?? 'on') === 'on')
    for (const [id, st] of Object.entries(o.sweeping ?? {})) {
      if (st === 'on' && !map.has(id)) throw new ConfigError(`Sweeping cannot be on for "${id}": no treasury is configured there`)
    }
    this.#emit = o.onEvent ?? (() => {})
    this.#spend = new SpendGuard(o.limits?.relayerSpendPerHour ?? {})
    this.#rate = o.limits?.sweepsPerAddressPerHour ? new AddressRateLimiter(o.limits.sweepsPerAddressPerHour) : undefined
    this.#monitor = new RelayerMonitor(o.limits?.relayer ?? {}, (e) => this.#emit(e))
    this.#multiple = o.limits?.minProfitMultiple ?? 3
    this.#prices = o.priceSource
    this.#indexers = o.indexers ?? {}
    this.#webhookMaxAgeMs = o.webhookMaxAgeMs ?? 600_000
  }

  /** Startup check (spec: strict by default; a mismatch throws before serving traffic). */
  async verifyRegistry(mode: VerificationMode = 'strict'): Promise<RegistryReport> {
    const byFamily = new Map<string, RegistryReader>()
    for (const r of this.#readers.values()) {
      if (byFamily.has(r.network.family)) continue
      const family = r.network.family
      byFamily.set(family, {
        family,
        readAssetMetadata: (n, a) => {
          const rd = this.#readers.get(n.id)
          if (!rd) throw new ConfigError(`no reader for "${n.id}"`)
          return rd.readAssetMetadata(n, a)
        },
      })
    }
    return verifyRegistry(this.registry, [...byFamily.values()], { mode })
  }

  async getRelayerHealth(): Promise<RelayerHealth[]> {
    return Promise.all([...this.#sweepers.values()].map((s) => this.#monitor.check(s, this.#spend.spentLastHour(s.network.id), true)))
  }

  // ---- sweeping ------------------------------------------------------------------

  /**
   * Switch sweeping on or off, for one network or for all. Takes effect from the
   * next sweep; in-flight sweeps finish. Switching ON needs a treasury on that
   * network. Switching OFF leaves deposits at the users' own addresses.
   */
  setSweeping(state: 'on' | 'off', opts: { networkId?: string } = {}): void {
    const ids = opts.networkId ? [opts.networkId] : [...this.#readers.keys()]
    for (const id of ids) {
      if (!this.#readers.has(id)) throw new ConfigError(`network "${id}" is not enabled`)
      if (state === 'on' && !this.#sweepers.has(id)) {
        if (opts.networkId) throw new ConfigError(`Sweeping cannot be switched on for "${id}": no treasury is configured there (use withTreasury)`)
        continue // switching everything on: networks without a treasury stay off
      }
      if (!this.#sweepers.has(id)) continue
      if (this.#sweepingOn.get(id) !== (state === 'on')) {
        this.#sweepingOn.set(id, state === 'on')
        this.#emit({ type: 'sweeping.changed', networkId: id, state })
      }
    }
  }

  /** Per enabled network: 'on', 'off', or 'no-treasury' (deposits always stay at user addresses). */
  getSweeping(): Record<string, 'on' | 'off' | 'no-treasury'> {
    const out: Record<string, 'on' | 'off' | 'no-treasury'> = {}
    for (const id of this.#readers.keys()) out[id] = !this.#sweepers.has(id) ? 'no-treasury' : this.#sweepingOn.get(id) ? 'on' : 'off'
    return out
  }

  #isSweeping(networkId: string): boolean {
    return this.#sweepers.has(networkId) && this.#sweepingOn.get(networkId) === true
  }

  /** Every enabled asset for one user (tokens before natives, so a drip never strands the native sweep). */
  async sweep(userId: string, opts: { networkId?: string; assetId?: string; dryRun?: boolean } = {}): Promise<SweepOutcome[]> {
    const out: SweepOutcome[] = []
    for (const networkId of this.#readers.keys()) {
      if (opts.networkId && opts.networkId !== networkId) continue
      const assets = this.registry.assetsOf(networkId)
        .filter((a) => this.registry.isEnabled(a.id) && (!opts.assetId || a.id === opts.assetId))
        .sort((a, b) => Number(a.kind === 'native') - Number(b.kind === 'native'))
      for (const a of assets) {
        // Checked per asset, so a switch flipped mid-run applies to the very next sweep.
        if (!this.#isSweeping(networkId)) {
          // Only reported when the caller asked for this network or asset; a sweep over everything skips quietly.
          if (opts.networkId || opts.assetId) out.push({ status: 'skipped', userId, assetId: a.id, reason: 'sweeping-off' })
          continue
        }
        out.push(await this.#sweepOne(this.#sweepers.get(networkId)!, userId, a, opts.dryRun ?? false))
      }
    }
    return out
  }

  /** Never throws per address: one bad RPC or one dust balance cannot abort a run over many users. */
  async *sweepAll(p: { userIds: readonly string[]; concurrency?: number; dryRun?: boolean }): AsyncIterable<SweepOutcome> {
    const queue = [...p.userIds]
    const results: SweepOutcome[] = []
    let wake: (() => void) | undefined
    let active = 0
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        active++
        for (const o of await this.sweep(id, { dryRun: p.dryRun ?? false })) { results.push(o); wake?.() }
        active--
      }
      wake?.()
    }
    const workers = Array.from({ length: Math.max(1, p.concurrency ?? 4) }, worker)
    const all = Promise.all(workers)
    for (;;) {
      while (results.length) yield results.shift()!
      if (queue.length === 0 && active === 0) break
      await new Promise<void>((r) => { wake = r; setTimeout(r, 200) })
    }
    await all
    while (results.length) yield results.shift()!
  }

  async #sweepOne(s: SweeperAdapter, userId: string, asset: Asset, dryRun: boolean): Promise<SweepOutcome> {
    const net = s.network.id
    const native = this.registry.getAsset(s.network.nativeAssetId)
    let reserved: bigint | undefined
    const guard: SweepGuard = async (plan) => {
      const health = await this.#monitor.check(s, this.#spend.spentLastHour(net))
      if (health.status === 'critical') return 'circuit-open'
      const key = `${net}:${plan.from}`
      if (this.#rate && !this.#rate.allow(key)) return 'rate-limited'
      const gate = await economicGate(plan, asset, native, this.#multiple, this.#prices)
      if (gate) return gate
      if (!this.#spend.reserve(net, plan.maxRelayerCostNative)) {
        const last = this.#circuitNotified.get(net) ?? 0
        if (Date.now() - last > 60_000) {
          this.#circuitNotified.set(net, Date.now())
          this.#emit({ type: 'circuit.open', networkId: net, spentLastHour: this.#spend.spentLastHour(net), cap: this.#spend.capFor(net)! })
        }
        return 'circuit-open'
      }
      reserved = plan.maxRelayerCostNative
      this.#rate?.record(key)
      return undefined
    }
    let outcome: SweepOutcome
    try {
      outcome = await s.sweep(userId, asset.id, dryRun ? { dryRun } : { guard })
    } catch (e) {
      // Sweepers return failures as outcomes; anything thrown here is a bug — still never abort the caller's run.
      const error = e instanceof WalletKitError ? e : new ConfigError(e instanceof Error ? e.message : String(e))
      outcome = { status: 'failed', userId, assetId: asset.id, error, retryable: false }
    }
    if (reserved !== undefined) {
      this.#spend.settle(net, reserved, outcome.status === 'swept' ? outcome.result.gasCostNative : outcome.status === 'failed' ? undefined : 0n)
      this.#monitor.invalidate(net)
    }
    if (outcome.status === 'swept') this.#monitor.recordCost(net, outcome.result.gasCostNative)
    if (outcome.status === 'failed') this.#emit({ type: 'sweep.failed', outcome })
    return outcome
  }

  // ---- watch loop ------------------------------------------------------------------

  /** Returns `stop()`, which resolves once the current tick has finished. */
  async watch(w: WatchOptions): Promise<() => Promise<void>> {
    let stopped = false
    let wakeSleep: (() => void) | undefined
    const interval = w.intervalMs ?? 60_000
    const concurrency = Math.max(1, w.concurrency ?? 4)
    const unsubscribes: Array<() => void> = []
    const retrying = async <T extends { creditId?: string; depositId?: string }>(handler: (e: T) => Promise<void>, e: T) => {
      let delay = w.retry?.initialMs ?? 500
      for (let attempt = 1; ; attempt++) {
        try {
          await handler(e)
          return
        } catch (err) {
          // The developer's ledger write failed: never advance past it.
          this.#emit({ type: 'credit.retry', creditId: e.creditId ?? e.depositId ?? '', attempt, error: err })
          if (stopped) return // recovered on the next start (credits are idempotent)
          await sleep(delay)
          delay = Math.min(delay * 2, w.retry?.maxMs ?? 30_000)
        }
      }
    }

    // ---- credit-on-sweep
    const onSweep = 'onSweep' in w ? w.onSweep : undefined
    if (onSweep) {
      const untreasured = [...this.#readers.keys()].filter((id) => !this.#sweepers.has(id))
      if (untreasured.length) {
        throw new ConfigError(
          `No treasury on ${untreasured.join(', ')}: deposits there are never swept, so credit-on-sweep would never credit them. ` +
            "Use creditPolicy 'on-deposit', or configure a treasury (withTreasury).",
        )
      }
    }
    const recover = async () => {
      if (!('recovery' in w) || !w.recovery || !onSweep) return
      const ids = await collectIds(w.userIds)
      for (const [networkId, lookback] of Object.entries(w.recovery.lookbackBlocks)) {
        const s = this.#sweepers.get(networkId)
        if (!s) continue
        const head = (await s.reader.getFinalizedBlock()).number
        const report = await this.reconcile({ userIds: ids, networkId, fromBlock: head > lookback ? head - lookback : 0n, isCredited: w.recovery.isCredited })
        for (const e of report.missing) await retrying(onSweep, e)
      }
    }
    const processUser = async (userId: string) => {
      for (const o of await this.sweep(userId)) {
        if (stopped) return
        if (o.status === 'failed') { w.onError(o.error); continue }
        if (o.status !== 'swept' || !onSweep) continue // on-deposit: sweeps happen, credits come from deposits
        const s = this.#sweepers.get(this.registry.getAsset(o.assetId).networkId)!
        let r = o.result
        try {
          r = await s.waitForFinality(r) // credit only at finality
        } catch (err) {
          w.onError(err as Error) // reconcile picks it up once final
          continue
        }
        await retrying(onSweep, {
          creditId: r.sweepTxHash, userId, networkId: s.network.id, assetId: o.assetId,
          amount: r.amountArrived, decimals: this.registry.getAsset(o.assetId).decimals, source: 'sweep' as const, result: r,
        })
      }
    }

    // ---- credit-on-deposit
    const onDeposit = 'onDeposit' in w ? w.onDeposit : undefined
    const fast = 'creditBeforeFinality' in w && w.creditBeforeFinality === true ? (w as CreditOnDepositFast) : undefined
    const cursors = new Map<string, string>()
    const pending = new Map<string, { event: DepositEvent; seen: boolean; misses: number }>()
    const depositEvent = (t: RawTransfer, userId: string, status: DepositEvent['status']): DepositEvent => ({
      depositId: `${t.networkId}:${t.txHash}:${t.eventIndex}`, userId, address: t.to, networkId: t.networkId, assetId: t.assetId,
      amount: t.amount, decimals: this.registry.getAsset(t.assetId).decimals, from: t.from, txHash: t.txHash, blockNumber: t.blockNumber,
      status, schemeId: SCHEME_ID, observedAt: new Date().toISOString(),
    })
    const indexerCursors = new Map<string, string | undefined>()
    const warnedNotCovered = new Set<string>()
    const scanDeposits = async () => {
      if (!onDeposit) return
      const ids = await collectIds(w.userIds)
      for (const [networkId, reader] of this.#readers) {
        const family = reader.network.family
        const addresses = ids.map((id) => this.#keyring.deriveAddress(id, family))
        const byAddr = new Map(ids.map((id, i) => [this.#norm(family, addresses[i]!), id]))
        let cursor = cursors.get(networkId)
        let fromBlock: bigint | undefined
        if (!cursor) {
          const head = (await reader.getFinalizedBlock()).number
          const lookback = ('depositLookback' in w && w.depositLookback) || 1_000n
          fromBlock = head > lookback ? head - lookback : 0n
        }
        const r = await reader.scanTransfers({ addresses, ...(cursor ? { sinceCursor: cursor } : { fromBlock: fromBlock! }) })
        const transfers = [...r.transfers]
        // Where the reader is blind (EVM/Tron natives, Aptos), a configured indexer fills the gap.
        let blind = r.notCovered.filter((a) => this.registry.isEnabled(a))
        const indexer = this.#indexers[networkId]
        if (blind.length && indexer?.getIncoming) {
          const start = indexerCursors.has(networkId) ? undefined : fromBlock ?? 0n
          const g = await indexer.getIncoming({ addresses, assetIds: blind, ...(indexerCursors.get(networkId) ? { sinceCursor: indexerCursors.get(networkId)! } : start !== undefined ? { fromBlock: start } : {}) })
          transfers.push(...g.transfers.filter((t) => blind.includes(t.assetId)))
          indexerCursors.set(networkId, g.nextCursor ?? indexerCursors.get(networkId))
          blind = []
        }
        if (blind.length) {
          const key = `${networkId}:${blind.join(',')}`
          if (!warnedNotCovered.has(key)) {
            warnedNotCovered.add(key)
            this.#emit({ type: 'deposit.notCovered', networkId, assetIds: blind })
          }
        }
        for (const t of transfers) {
          const userId = byAddr.get(this.#norm(family, t.to))
          if (!userId || !this.registry.hasAsset(t.assetId) || !this.registry.isEnabled(t.assetId)) continue
          const e = depositEvent(t, userId, 'confirmed') // readers and indexers return finalized transfers only
          pending.delete(e.depositId)
          await retrying(onDeposit, e)
        }
        cursors.set(networkId, r.nextCursor) // only after every deposit in the batch was delivered
      }
    }
    const settlePending = async () => {
      if (!fast) return
      for (const [id, p] of pending) {
        const rd = this.#readers.get(p.event.networkId)
        const v = await rd?.verifyTransfer?.(p.event.txHash, Number(id.split(':').pop()), { to: p.event.address, assetId: p.event.assetId })
        if (v?.finalized) {
          pending.delete(id)
          await retrying(fast.onDeposit, { ...p.event, amount: v.transfer.amount, status: 'confirmed' })
        } else if (v) {
          p.seen = true
        } else if (p.seen || ++p.misses >= 5) {
          // It was on chain and now is not (reorged out), or never appeared: reverse the fast credit.
          pending.delete(id)
          await retrying(fast.onDropped, { ...p.event, status: 'dropped' })
        }
      }
    }
    if (fast) {
      const ids = await collectIds(w.userIds)
      for (const [networkId, rd] of this.#readers) {
        const indexer = this.#indexers[networkId]
        if (!indexer?.subscribe) throw new ConfigError(`creditBeforeFinality needs an indexer with subscribe() for "${networkId}"`)
        const family = rd.network.family
        const byAddr = new Map(ids.map((id) => [this.#norm(family, this.#keyring.deriveAddress(id, family)), id]))
        unsubscribes.push(await indexer.subscribe({
          addresses: [...byAddr.keys()],
          onTransfer: (t) => {
            const userId = byAddr.get(this.#norm(family, t.to))
            if (!userId || !this.registry.hasAsset(t.assetId) || !this.registry.isEnabled(t.assetId)) return // never introduce assets
            const e = depositEvent(t, userId, 'pending')
            if (pending.has(e.depositId)) return
            pending.set(e.depositId, { event: e, seen: false, misses: 0 })
            void retrying(fast.onDeposit, e)
          },
          onError: (err) => w.onError(err),
        }))
      }
    }

    const loop = (async () => {
      let tick = 0
      while (!stopped) {
        try {
          if (onSweep && 'recovery' in w && w.recovery && tick % (w.recovery.everyTicks ?? 10) === 0) await recover()
          await settlePending()
          await scanDeposits()
          const ids = [...this.#nudged, ...(await collectIds(w.userIds))]
          this.#nudged.clear()
          const queue = [...new Set(ids)]
          await Promise.all(Array.from({ length: concurrency }, async () => {
            for (let id = queue.shift(); id !== undefined && !stopped; id = queue.shift()) await processUser(id)
          }))
        } catch (err) {
          w.onError(err as Error)
        }
        tick++
        if (!stopped) await new Promise<void>((r) => { wakeSleep = r; setTimeout(r, interval) })
      }
    })()
    return async () => {
      stopped = true
      wakeSleep?.()
      for (const u of unsubscribes) u()
      await loop
    }
  }

  #norm(family: string, a: string): string {
    return family === 'evm' || family === 'sui' || family === 'aptos' ? a.toLowerCase() : a
  }

  // ---- reconcile -------------------------------------------------------------------

  /**
   * Compare chain and ledger: the treasury's inbounds from the candidates'
   * deposit addresses vs what the developer has credited. Also the crash-recovery
   * path. The address → userId reverse lookup is by deriving over the candidate
   * set (not invertible by design), so keep the set to the users in question.
   */
  async reconcile(p: ReconcileParams): Promise<ReconcileReport> {
    const s = this.#sweepers.get(p.networkId)
    if (!s) throw new ConfigError(`"${p.networkId}" has no treasury: there are no sweeps to reconcile (deposits stay at user addresses)`)
    const family = s.network.family
    const norm = (a: string) => (family === 'evm' || family === 'sui' || family === 'aptos' ? a.toLowerCase() : a)
    const byAddr = new Map<string, string>()
    for (const id of p.userIds) byAddr.set(norm(this.#keyring.deriveAddress(id, family)), id)
    const senders = [...byAddr.keys()].map((a) => this.#keyring.deriveAddress(byAddr.get(a)!, family))

    let inbound: InboundTransfer[]
    let notCovered: string[]
    let scannedTo: bigint
    if (s.reader.scanInbound) {
      const r = await s.reader.scanInbound({ treasury: s.treasuryAddress, senders, fromBlock: p.fromBlock, ...(p.toBlock !== undefined ? { toBlock: p.toBlock } : {}) })
      inbound = r.transfers
      notCovered = r.notCovered
      scannedTo = r.scannedTo
    } else {
      const r = await s.reader.scanTransfers({ addresses: [s.treasuryAddress], fromBlock: p.fromBlock, ...(p.toBlock !== undefined ? { toBlock: p.toBlock } : {}) })
      inbound = r.transfers.filter((t) => byAddr.has(norm(t.from))).map((t) => ({ networkId: t.networkId, assetId: t.assetId, from: t.from, amount: t.amount, txHash: t.txHash, blockNumber: t.blockNumber }))
      notCovered = r.notCovered
      scannedTo = r.scannedTo
    }
    // Where the chain reader is blind in RPC-only mode, a configured indexer fills the gap.
    const indexer = this.#indexers[p.networkId]
    if (notCovered.length && indexer?.getIncoming) {
      let cursor: string | undefined
      for (let page = 0; page < 100; page++) {
        const r = await indexer.getIncoming({ addresses: [s.treasuryAddress], assetIds: notCovered, fromBlock: p.fromBlock, ...(cursor ? { sinceCursor: cursor } : {}) })
        for (const t of r.transfers) {
          if (t.blockNumber < p.fromBlock || t.blockNumber > scannedTo || !notCovered.includes(t.assetId)) continue
          inbound.push({ networkId: t.networkId, assetId: t.assetId, from: t.from, amount: t.amount, txHash: t.txHash, blockNumber: t.blockNumber })
        }
        if (!r.nextCursor || r.transfers.length === 0) break
        cursor = r.nextCursor
      }
      notCovered = []
    }
    const onChain: CreditEvent[] = inbound
      .filter((t) => byAddr.has(norm(t.from)))
      .map((t) => ({
        creditId: t.txHash, userId: byAddr.get(norm(t.from))!, networkId: p.networkId, assetId: t.assetId,
        amount: t.amount, decimals: this.registry.getAsset(t.assetId).decimals, source: 'reconcile' as const,
      }))
    const credited = p.isCredited ? await p.isCredited(onChain.map((c) => c.creditId)) : new Set<string>()
    const totals: ReconcileReport['totals'] = {}
    for (const c of onChain) {
      const t = (totals[c.assetId] ??= { onChain: 0n, credited: 0n })
      t.onChain += c.amount
      if (credited.has(c.creditId)) t.credited += c.amount
    }
    return {
      networkId: p.networkId, fromBlock: p.fromBlock, scannedTo, onChain,
      missing: p.isCredited ? onChain.filter((c) => !credited.has(c.creditId)) : [], totals, notCovered,
    }
  }

  // ---- webhooks --------------------------------------------------------------------

  /**
   * The four webhook rules: (1) the indexer verifies the signature over the raw
   * bytes before parsing — a forgery throws WebhookSignatureError (→ HTTP 401),
   * nothing processed; (2) the payload is a hint: amount, asset and recipient
   * are re-read from chain; (3) it is not the credit path: it nudges the user's
   * sweep, and only finalized, chain-verified transfers come back as events;
   * (4) stale deliveries are dropped. Duplicates are harmless (same depositId).
   */
  async handleWebhook(networkId: string, req: WebhookRequest, opts: { userIds: readonly string[] }): Promise<DepositEvent[]> {
    const indexer = this.#indexers[networkId]
    if (!indexer?.parseWebhook) throw new ConfigError(`no webhook-capable indexer configured for "${networkId}"`)
    const reader = this.#readers.get(networkId)
    if (!reader) throw new ConfigError(`network "${networkId}" is not enabled`)
    if (!reader.verifyTransfer) throw new ConfigError(`"${networkId}" reader cannot re-verify transfers yet`)
    let hints
    try {
      hints = await indexer.parseWebhook(req)
    } catch (e) {
      if (e instanceof WebhookSignatureError) this.#emit({ type: 'webhook.rejected', networkId, reason: e.message })
      throw e
    }
    const family = reader.network.family
    const byAddr = new Map(opts.userIds.map((id) => [this.#norm(family, this.#keyring.deriveAddress(id, family)), id]))
    const out = new Map<string, DepositEvent>()
    for (const h of hints) {
      if (h.timestamp !== undefined && Date.now() - h.timestamp * 1000 > this.#webhookMaxAgeMs) continue // stale
      const v = await reader.verifyTransfer(h.txHash, h.eventIndex, { to: h.to, assetId: h.assetId })
      if (!v) continue // no such transfer on chain: a hint is not a fact
      const t = v.transfer
      if (!this.registry.hasAsset(t.assetId) || !this.registry.isEnabled(t.assetId)) continue // never introduce assets
      const userId = byAddr.get(this.#norm(family, t.to))
      if (!userId) continue
      if (this.#isSweeping(networkId)) this.#nudged.add(userId) // sweep this user on the next tick
      if (!v.finalized) continue // credited only past the finality gate (polling/sweep catches it then)
      const depositId = `${networkId}:${t.txHash}:${t.eventIndex}`
      out.set(depositId, {
        depositId, userId, address: t.to, networkId, assetId: t.assetId, amount: t.amount,
        decimals: this.registry.getAsset(t.assetId).decimals, from: t.from, txHash: t.txHash, blockNumber: t.blockNumber,
        status: 'confirmed', schemeId: SCHEME_ID, observedAt: new Date().toISOString(),
      })
    }
    return [...out.values()]
  }
}

async function collectIds(src: WatchOptions['userIds']): Promise<string[]> {
  if (typeof src !== 'function') return [...src]
  const out: string[] = []
  for await (const id of src()) out.push(id)
  return out
}
