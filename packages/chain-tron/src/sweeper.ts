import {
  ConfigError,
  RpcError,
  StrategyUnavailableError,
  SweepExecutionError,
  WalletKitError,
  type Asset,
  type Dwp1Keyring,
  type Network,
  type Registry,
  type SkipReason,
  type SweepOutcome,
  type SweepPlan,
  type SweepResult,
  type SweepStrategy,
  type TronPlannedTx,
  type SweepOptions,
  type SweeperAdapter,
} from '@dex-wallet/core'
import { RestTransport } from '@dex-wallet/jsonrpc'
import { TronReader } from './reader.js'
import { TronSweepSigner, keyringTronRelayer, type TronTxSigner } from './signer.js'
import { encodeRawData, encodeTrc20Transfer, evmWordAddr, refFromBlock, signedTxHex, txId, type TronContract } from './tx.js'

export interface TronSweeperOptions {
  network: Network
  registry: Registry
  keyring: Dwp1Keyring
  /** Base58 T-address. Required: no fallback treasury. */
  treasury: string
  relayer?: TronTxSigner
  rest?: RestTransport
  apiKey?: string
  fetch?: typeof fetch
  /** Energy estimate safety margin, percent. Default 20. */
  energyMarginPct?: number
  /** Native sweeps: skip unless amount ≥ fee × this. Default 3. */
  minProfitMultiple?: number
  maxDelegateSun?: bigint
  maxDripSun?: bigint
  pollMs?: number
  confirmTimeoutMs?: number
}

interface Resources {
  freeNetLimit: bigint; freeNetUsed: bigint; netLimit: bigint; netUsed: bigint
  energyLimit: bigint; energyUsed: bigint
  totalNetLimit: bigint; totalNetWeight: bigint; totalEnergyLimit: bigint; totalEnergyWeight: bigint
}
interface ChainParams { energyFee: bigint; bandwidthFee: bigint; createAccountFee: bigint }
interface TxInfo {
  id?: string; blockNumber?: number; fee?: number
  receipt?: { result?: string; energy_usage_total?: number; net_usage?: number }
  log?: Array<{ address: string; topics: string[]; data: string }>
}

type PlanBase = Omit<SweepPlan, 'amount' | 'expectedArrival' | 'txs' | 'maxRelayerCostNative' | 'maxUserFeeNative'>
type Step = { role: 'relayer' | 'user'; purpose: TronPlannedTx['purpose']; contract: TronContract; feeLimit?: bigint }

/** Energy staking is set up, but the user's bandwidth must regenerate first. Never a reason to drip. */
class ResourcesDeferred extends StrategyUnavailableError {}

const SUN = 1_000_000n
const BANDWIDTH_MARGIN_PCT = 150n
const TX_BYTES = 345n // a signed TRC-20 transfer, plus the 64-byte result allowance java-tron charges
const TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
const max = (a: bigint, b: bigint) => (a > b ? a : b)
const min = (a: bigint, b: bigint) => (a < b ? a : b)

/**
 * Tron sweeps. Tron has no fee-payer primitive, so sponsorship means lending
 * the user address resources. Preferred path, per sweep:
 *   [activate account] → delegate ENERGY (+BANDWIDTH) → user transfer → undelegate
 * The relayer's TRX stays staked, not spent; the user address holds zero TRX
 * throughout. Undelegation always runs, even when the transfer fails, and a
 * re-run reclaims any delegation a crash left behind.
 */
export class TronSweeper implements SweeperAdapter {
  readonly network: Network
  readonly reader: TronReader
  readonly signer: TronSweepSigner
  readonly #registry: Registry
  readonly #margin: bigint
  readonly #minProfit: bigint
  readonly #pollMs: number
  readonly #timeoutMs: number
  readonly #locks = new Map<string, Promise<unknown>>()
  #relayerQueue: Promise<unknown> = Promise.resolve()

  constructor(o: TronSweeperOptions) {
    if (o.network.family !== 'tron') throw new ConfigError('TronSweeper needs a Tron network')
    this.network = o.network
    this.#registry = o.registry
    this.reader = new TronReader(o.network, o.registry, {
      ...(o.rest ? { rest: o.rest } : {}), ...(o.apiKey ? { apiKey: o.apiKey } : {}), ...(o.fetch ? { fetch: o.fetch } : {}),
    })
    const tokens = o.registry.assetsOf(o.network.id).filter((a) => a.kind === 'trc20').map((a) => a.address!)
    this.signer = new TronSweepSigner(o.keyring, o.relayer ?? keyringTronRelayer(o.keyring), {
      treasury: o.treasury, tokens,
      maxDelegateSun: o.maxDelegateSun ?? 50_000n * SUN,
      maxDripSun: o.maxDripSun ?? 50n * SUN,
    })
    this.#margin = BigInt(100 + (o.energyMarginPct ?? 20))
    this.#minProfit = BigInt(o.minProfitMultiple ?? 3)
    this.#pollMs = o.pollMs ?? 1_500
    this.#timeoutMs = o.confirmTimeoutMs ?? 90_000
  }

  get relayerAddress(): string {
    return this.signer.relayerAddress
  }

  get treasuryAddress(): string {
    return this.signer.treasury
  }

  async relayerBalance(): Promise<bigint> {
    return (await this.reader.trxBalance(this.signer.relayerAddress, false)).balance
  }

  async estimateSweep(userId: string, assetId: string, opts: { strategy?: SweepStrategy } = {}): Promise<SweepPlan> {
    return (await this.#prepare(userId, assetId, opts.strategy)).plan
  }

  async sweep(userId: string, assetId: string, opts: SweepOptions = {}): Promise<SweepOutcome> {
    return this.#lock(userId, async () => {
      try {
        const p = await this.#prepare(userId, assetId, opts.strategy)
        if (p.plan.skip) return { status: 'skipped', userId, assetId, reason: p.plan.skip, plan: p.plan }
        if (opts.dryRun) return { status: 'planned', userId, assetId, plan: p.plan }
        if (opts.guard) {
          const reason = await opts.guard(p.plan) // spend caps, rate limits, economic gate: after planning, before signing
          if (reason) return { status: 'skipped', userId, assetId, reason, plan: p.plan }
        }
        return { status: 'swept', userId, assetId, result: await this.#execute(userId, p) }
      } catch (e) {
        const error = e instanceof WalletKitError ? e : new SweepExecutionError(e instanceof Error ? e.message : String(e))
        const retryable = 'retryable' in error ? Boolean((error as { retryable: boolean }).retryable) : false
        return { status: 'failed', userId, assetId, error, retryable }
      }
    })
  }

  /** One-off operator action: stake relayer TRX so it can delegate energy or bandwidth. */
  async stakeForResources(amountSun: bigint, resource: 'ENERGY' | 'BANDWIDTH'): Promise<string> {
    return this.#withRelayer(async () => {
      const raw = await this.#raw({ type: 'FreezeBalanceV2Contract', owner: this.signer.relayerAddress, amount: amountSun, resource })
      const sig = await this.signer.signStake(raw)
      const id = await this.#broadcast(raw, sig)
      await this.#confirm(id, 'stake')
      return id
    })
  }

  async waitForFinality(result: SweepResult): Promise<SweepResult> {
    const id = result.txHashes[result.txHashes.length - 1]!
    const until = Date.now() + this.#timeoutMs * 5
    for (;;) {
      const info = await this.reader.rest.post<TxInfo>('/walletsolidity/gettransactioninfobyid', { value: id })
      if (info.blockNumber !== undefined) return { ...result, finalized: true }
      if (Date.now() > until) throw new SweepExecutionError(`timed out waiting for finality of ${id}`, { txHash: id })
      await sleep(this.#pollMs)
    }
  }

  // ---- planning ------------------------------------------------------------------

  async #prepare(userId: string, assetId: string, forced?: SweepStrategy): Promise<{ plan: SweepPlan; steps: Step[] }> {
    if (!this.#registry.hasAsset(assetId)) throw new ConfigError(`"${assetId}" is not a registry asset; only registry assets are swept`)
    const asset = this.#registry.getAsset(assetId)
    if (asset.networkId !== this.network.id) throw new ConfigError(`"${assetId}" is not on "${this.network.id}"`)
    if (!this.#registry.isEnabled(assetId)) throw new ConfigError(`"${assetId}" is disabled`)
    const user = this.signer.userAddress(userId)
    const relayer = this.signer.relayerAddress
    const candidates: SweepStrategy[] = asset.kind === 'native' ? ['nativeSelfSend'] : asset.sweep.strategies.filter((s) => s === 'tronEnergyDelegation' || s === 'tronDrip')
    if (forced && !candidates.includes(forced)) throw new StrategyUnavailableError(`strategy "${forced}" is not configured for ${assetId}`)

    const base = (strategy: SweepStrategy) => ({ userId, networkId: this.network.id, assetId, strategy, from: user, to: this.signer.treasury })
    const skip = (strategy: SweepStrategy, reason: SkipReason) => ({
      plan: { ...base(strategy), amount: 0n, expectedArrival: 0n, txs: [], maxRelayerCostNative: 0n, maxUserFeeNative: 0n, skip: reason },
      steps: [],
    })

    // Only irreversible (solidified) funds are ever swept.
    const amount = asset.kind === 'native'
      ? min((await this.reader.trxBalance(user, true)).balance, (await this.reader.trxBalance(user, false)).balance)
      : min(await this.reader.trc20Balance(asset.address!, user, true), await this.reader.trc20Balance(asset.address!, user, false))
    const first = forced ?? candidates[0]!
    if (amount === 0n) return skip(first, 'zero-balance')
    if (amount < asset.sweep.minAmount) return skip(first, 'dust')

    const params = await this.#params()
    if (asset.kind === 'native') return this.#planNative(base('nativeSelfSend'), user, amount, asset, params)

    const data = encodeTrc20Transfer(this.signer.treasury, amount)
    const errors: string[] = []
    for (const strategy of forced ? [forced] : candidates) {
      try {
        const steps = strategy === 'tronEnergyDelegation'
          ? await this.#planEnergy(user, relayer, asset, data, params)
          : await this.#planDrip(user, relayer, asset, data, params)
        return this.#finishPlan(base(strategy), amount, steps, params)
      } catch (e) {
        // Once energy staking is set up, the user address must never be handed TRX:
        // a bandwidth shortfall defers the sweep instead of falling back to a drip.
        if (e instanceof ResourcesDeferred && !forced) return skip(strategy, 'awaiting-resources')
        if (!(e instanceof StrategyUnavailableError)) throw e
        errors.push(e.message)
      }
    }
    throw new StrategyUnavailableError(`no Tron strategy available for ${assetId}: ${errors.join('; ')}`)
  }

  async #planEnergy(user: string, relayer: string, asset: Asset, data: string, params: ChainParams): Promise<Step[]> {
    const steps: Step[] = []
    const { exists } = await this.reader.trxBalance(user, false)
    // AccountCreateContract activates without giving the address any TRX.
    if (!exists) steps.push({ role: 'relayer', purpose: 'activate', contract: { type: 'AccountCreateContract', owner: relayer, account: user } })

    const energy = ceilDiv((await this.#energyFor(asset, user, data)) * this.#margin, 100n)
    const res = exists ? await this.#resources(user) : undefined
    const haveEnergy = res ? max(res.energyLimit - res.energyUsed, 0n) : 0n
    const net = await this.#resources(relayer)
    if (energy > haveEnergy) {
      const sun = this.#stakeFor(energy - haveEnergy, net.totalEnergyWeight, net.totalEnergyLimit)
      if ((await this.#canDelegate(relayer, 1)) < sun) throw new StrategyUnavailableError(`relayer has under ${sun} sun of delegatable staked energy`)
      steps.push({ role: 'relayer', purpose: 'delegate', contract: { type: 'DelegateResourceContract', owner: relayer, receiver: user, balance: sun, resource: 'ENERGY', lock: false } })
    }
    // Bandwidth: delegate it if the relayer has bandwidth stake; otherwise the free daily allowance must cover one tx.
    const haveNet = res ? max(res.freeNetLimit - res.freeNetUsed, 0n) + max(res.netLimit - res.netUsed, 0n) : 0n
    if (haveNet < TX_BYTES) {
      // 1.5x the transfer's bandwidth: headroom for size variance without over-locking stake.
      const sun = this.#stakeFor(ceilDiv(TX_BYTES * BANDWIDTH_MARGIN_PCT, 100n), net.totalNetWeight, net.totalNetLimit)
      if ((await this.#canDelegate(relayer, 0)) >= sun) {
        steps.push({ role: 'relayer', purpose: 'delegate', contract: { type: 'DelegateResourceContract', owner: relayer, receiver: user, balance: sun, resource: 'BANDWIDTH', lock: false } })
      } else if (exists) {
        // A freshly activated account gets the free daily allowance; an exhausted one regenerates over 24h.
        throw new ResourcesDeferred('user has no free bandwidth left and the relayer cannot delegate enough bandwidth')
      }
    }
    steps.push({ role: 'user', purpose: 'sweep', contract: { type: 'TriggerSmartContract', owner: user, contract: asset.address!, data }, feeLimit: energy * params.energyFee })
    // Undelegation amounts are read from chain at execution time (covers leftovers from a crashed run).
    steps.push({ role: 'relayer', purpose: 'undelegate', contract: { type: 'UnDelegateResourceContract', owner: relayer, receiver: user, balance: 0n, resource: 'ENERGY' } })
    return steps
  }

  async #planDrip(user: string, relayer: string, asset: Asset, data: string, params: ChainParams): Promise<Step[]> {
    const energy = ceilDiv((await this.#energyFor(asset, user, data)) * this.#margin, 100n)
    const { balance, exists } = await this.reader.trxBalance(user, false)
    const res = exists ? await this.#resources(user) : undefined
    const freeNet = res ? max(res.freeNetLimit - res.freeNetUsed, 0n) + max(res.netLimit - res.netUsed, 0n) : 0n
    const need = energy * params.energyFee + (freeNet >= TX_BYTES ? 0n : TX_BYTES * params.bandwidthFee)
    const steps: Step[] = []
    if (need > balance) steps.push({ role: 'relayer', purpose: 'drip', contract: { type: 'TransferContract', owner: relayer, to: user, amount: need - balance } })
    steps.push({ role: 'user', purpose: 'sweep', contract: { type: 'TriggerSmartContract', owner: user, contract: asset.address!, data }, feeLimit: need })
    return steps
  }

  async #planNative(b: PlanBase, user: string, amount: bigint, asset: Asset, params: ChainParams) {
    const res = await this.#resources(user)
    const freeNet = max(res.freeNetLimit - res.freeNetUsed, 0n) + max(res.netLimit - res.netUsed, 0n)
    const fee = freeNet >= TX_BYTES ? 0n : TX_BYTES * params.bandwidthFee
    const { exists } = await this.reader.trxBalance(this.signer.treasury, false)
    if (!exists) throw new ConfigError('treasury account is not activated; activate it once before sweeping TRX to it')
    const value = amount - fee
    const skipped = (reason: SkipReason) => ({ plan: { ...b, amount: 0n, expectedArrival: 0n, txs: [], maxRelayerCostNative: 0n, maxUserFeeNative: 0n, skip: reason }, steps: [] as Step[] })
    if (value <= 0n || value < asset.sweep.minAmount) return skipped('dust')
    if (fee > 0n && value < fee * this.#minProfit) return skipped('below-profit-threshold')
    const steps: Step[] = [{ role: 'user', purpose: 'sweep', contract: { type: 'TransferContract', owner: user, to: this.signer.treasury, amount: value } }]
    return {
      plan: { ...b, amount: value, expectedArrival: value, txs: steps.map(planned), maxRelayerCostNative: 0n, maxUserFeeNative: fee },
      steps,
    }
  }

  #finishPlan(b: PlanBase, amount: bigint, steps: Step[], params: ChainParams) {
    // Relayer cost bound: account creation fee, bandwidth burn on its own txs (if no free/staked net), drip value.
    let relayerCost = 0n
    for (const s of steps.filter((x) => x.role === 'relayer')) {
      relayerCost += TX_BYTES * params.bandwidthFee
      if (s.contract.type === 'AccountCreateContract') relayerCost += params.createAccountFee
      if (s.contract.type === 'TransferContract') relayerCost += s.contract.amount
    }
    const userFee = steps.filter((s) => s.role === 'user').reduce((t, s) => t + (s.feeLimit ?? 0n), 0n)
    return {
      plan: {
        ...b, amount, expectedArrival: amount, txs: steps.map(planned), maxRelayerCostNative: relayerCost,
        maxUserFeeNative: b.strategy === 'tronEnergyDelegation' ? 0n : userFee,
      },
      steps,
    }
  }

  // ---- execution -----------------------------------------------------------------

  async #execute(userId: string, p: { plan: SweepPlan; steps: Step[] }): Promise<SweepResult> {
    const user = p.plan.from
    const relayer = this.signer.relayerAddress
    const done: Array<{ step: Step; id: string; info: TxInfo }> = []
    const run = async (step: Step) => {
      const send = async () => {
        const raw = await this.#raw(step.contract, step.feeLimit)
        const sig = step.role === 'user' ? await this.signer.signUser(userId, raw) : await this.signer.signRelayer(userId, raw)
        const id = await this.#broadcast(raw, sig)
        done.push({ step, id, info: await this.#confirm(id, step.purpose) })
      }
      return step.role === 'relayer' ? this.#withRelayer(send) : send()
    }

    const undelegate = p.steps.filter((s) => s.contract.type === 'UnDelegateResourceContract')
    const forward = p.steps.filter((s) => s.contract.type !== 'UnDelegateResourceContract')
    let failure: unknown
    try {
      for (const s of forward) await run(s)
    } catch (e) {
      failure = e
    } finally {
      // Always reclaim every resource the relayer has delegated to this user — including leftovers from a crash.
      if (undelegate.length) {
        for (const d of await this.#delegatedTo(relayer, user)) {
          await run({ role: 'relayer', purpose: 'undelegate', contract: { type: 'UnDelegateResourceContract', owner: relayer, receiver: user, balance: d.balance, resource: d.resource } })
            .catch((e) => { failure ??= e })
        }
      }
    }
    if (failure) throw failure instanceof WalletKitError ? failure : new SweepExecutionError(String(failure))

    const sweep = done.find((d) => d.step.purpose === 'sweep')!
    const asset = this.#registry.getAsset(p.plan.assetId)
    let arrived: bigint
    if (asset.kind === 'native') arrived = (sweep.step.contract as Extract<TronContract, { type: 'TransferContract' }>).amount
    else {
      const tokenHex = evmWordAddr(asset.address!).slice(24)
      const fromW = evmWordAddr(user), toW = evmWordAddr(this.signer.treasury)
      arrived = (sweep.info.log ?? [])
        .filter((l) => l.address.toLowerCase().endsWith(tokenHex) && l.topics[0] === TRANSFER_TOPIC && l.topics[1] === fromW && l.topics[2] === toW)
        .reduce((s, l) => s + BigInt('0x' + l.data), 0n)
    }
    const fee = (d: { info: TxInfo }) => BigInt(d.info.fee ?? 0)
    return {
      userId,
      assetId: p.plan.assetId,
      strategy: p.plan.strategy,
      amountSwept: p.plan.amount,
      amountArrived: arrived,
      gasCostNative: done.filter((d) => d.step.role === 'relayer').reduce((s, d) => s + fee(d) + (d.step.contract.type === 'TransferContract' ? d.step.contract.amount : 0n), 0n),
      feePaidByUser: done.filter((d) => d.step.role === 'user').reduce((s, d) => s + fee(d), 0n),
      txHashes: done.map((d) => d.id),
      sweepTxHash: sweep.id, // the transfer, not the trailing undelegation
      blockNumber: BigInt(sweep.info.blockNumber ?? 0),
      finalized: false,
    }
  }

  async #raw(contract: TronContract, feeLimit?: bigint): Promise<Uint8Array> {
    const head = await this.reader.getHead()
    return encodeRawData({
      contract, ...refFromBlock({ number: head.number, blockId: head.blockId, timestamp: head.timestamp }),
      expiration: head.timestamp + 120_000n, timestamp: head.timestamp, ...(feeLimit ? { feeLimit } : {}),
    })
  }

  async #broadcast(raw: Uint8Array, sig: string): Promise<string> {
    const r = await this.reader.rest.post<{ result?: boolean; txid?: string; code?: string; message?: string }>('/wallet/broadcasthex', { transaction: signedTxHex(raw, [sig]) })
    const id = txId(raw)
    if (!r.result) {
      const msg = r.message ? Buffer.from(r.message, 'hex').toString('utf8').replace(/[^\x20-\x7e]/g, '') : ''
      if (r.code === 'DUP_TRANSACTION_ERROR') return id
      throw new SweepExecutionError(`broadcast rejected: ${r.code ?? 'unknown'} ${msg}`, { txHash: id, retryable: r.code === 'SERVER_BUSY' || r.code === 'NOT_ENOUGH_EFFECTIVE_CONNECTION' })
    }
    return id
  }

  async #confirm(id: string, purpose: string): Promise<TxInfo> {
    const until = Date.now() + this.#timeoutMs
    for (;;) {
      try {
        const info = await this.reader.rest.post<TxInfo>('/wallet/gettransactioninfobyid', { value: id })
        if (info.blockNumber !== undefined) {
          const tx = await this.reader.rest.post<{ ret?: Array<{ contractRet?: string }> }>('/wallet/gettransactionbyid', { value: id })
          const ret = tx.ret?.[0]?.contractRet
          if ((ret && ret !== 'SUCCESS') || (info.receipt?.result && info.receipt.result !== 'SUCCESS')) {
            throw new SweepExecutionError(`${purpose} tx ${id} failed: ${info.receipt?.result ?? ret}`, { txHash: id, retryable: true })
          }
          return info
        }
      } catch (e) {
        if (!(e instanceof RpcError)) throw e // flaky reads after broadcast are "not yet", never "failed"
      }
      if (Date.now() > until) throw new SweepExecutionError(`${purpose} tx ${id} not confirmed in time`, { txHash: id, retryable: true })
      await sleep(this.#pollMs)
    }
  }

  // ---- chain helpers -------------------------------------------------------------

  /** TRX (sun) the relayer must delegate for `amount` units, from network-wide stake ratios. Minimum 1 TRX. */
  #stakeFor(amount: bigint, totalWeight: bigint, totalLimit: bigint): bigint {
    if (totalLimit === 0n) throw new StrategyUnavailableError('network reports no resource limit')
    return max(ceilDiv(amount * totalWeight, totalLimit) * SUN, SUN)
  }

  async #energyFor(asset: Asset, user: string, data: string): Promise<bigint> {
    try {
      return await this.reader.estimateEnergy(asset.address!, user, data)
    } catch {
      return 131_000n // USDT to a fresh holder under dynamic energy; a conservative ceiling
    }
  }

  async #resources(address: string): Promise<Resources> {
    const r = await this.reader.rest.post<Record<string, number | undefined>>('/wallet/getaccountresource', { address, visible: true })
    const n = (k: string) => BigInt(r[k] ?? 0)
    return {
      freeNetLimit: n('freeNetLimit'), freeNetUsed: n('freeNetUsed'), netLimit: n('NetLimit'), netUsed: n('NetUsed'),
      energyLimit: n('EnergyLimit'), energyUsed: n('EnergyUsed'),
      totalNetLimit: n('TotalNetLimit'), totalNetWeight: n('TotalNetWeight'), totalEnergyLimit: n('TotalEnergyLimit'), totalEnergyWeight: n('TotalEnergyWeight'),
    }
  }

  async #canDelegate(relayer: string, type: 0 | 1): Promise<bigint> {
    const r = await this.reader.rest.post<{ max_size?: number }>('/wallet/getcandelegatedmaxsize', { owner_address: relayer, type, visible: true })
    return BigInt(r.max_size ?? 0)
  }

  async #delegatedTo(from: string, to: string): Promise<Array<{ resource: 'ENERGY' | 'BANDWIDTH'; balance: bigint }>> {
    const r = await this.reader.rest.post<{ delegatedResource?: Array<{ frozen_balance_for_energy?: number; frozen_balance_for_bandwidth?: number }> }>(
      '/wallet/getdelegatedresourcev2', { fromAddress: from, toAddress: to, visible: true },
    )
    const out: Array<{ resource: 'ENERGY' | 'BANDWIDTH'; balance: bigint }> = []
    for (const d of r.delegatedResource ?? []) {
      if (d.frozen_balance_for_energy) out.push({ resource: 'ENERGY', balance: BigInt(d.frozen_balance_for_energy) })
      if (d.frozen_balance_for_bandwidth) out.push({ resource: 'BANDWIDTH', balance: BigInt(d.frozen_balance_for_bandwidth) })
    }
    return out
  }

  async #params(): Promise<ChainParams> {
    const r = await this.reader.rest.post<{ chainParameter?: Array<{ key: string; value?: number }> }>('/wallet/getchainparameters')
    const get = (k: string, d: bigint) => { const v = r.chainParameter?.find((p) => p.key === k)?.value; return v === undefined ? d : BigInt(v) }
    return {
      energyFee: get('getEnergyFee', 100n),
      bandwidthFee: get('getTransactionFee', 1000n),
      createAccountFee: get('getCreateNewAccountFeeInSystemContract', 1_000_000n) + get('getCreateAccountFee', 100_000n),
    }
  }

  /** Relayer txs are serialised: delegations and undelegations must not race. */
  #withRelayer<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#relayerQueue.then(fn)
    this.#relayerQueue = run.catch(() => undefined)
    return run
  }

  async #lock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(userId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.catch(() => undefined)
    this.#locks.set(userId, tail)
    try {
      return await run
    } finally {
      if (this.#locks.get(userId) === tail) this.#locks.delete(userId)
    }
  }
}

function planned(s: Step): TronPlannedTx {
  const c = s.contract
  return {
    family: 'tron', role: s.role, purpose: s.purpose, contractType: c.type, owner: c.owner,
    ...(c.type === 'TransferContract' ? { to: c.to, value: c.amount } : {}),
    ...(c.type === 'TriggerSmartContract' ? { to: c.contract } : {}),
    ...(c.type === 'AccountCreateContract' ? { to: c.account } : {}),
    ...(c.type === 'DelegateResourceContract' || c.type === 'UnDelegateResourceContract' ? { to: c.receiver, resource: c.resource, value: c.balance } : {}),
    ...(s.feeLimit ? { feeLimit: s.feeLimit } : {}),
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
