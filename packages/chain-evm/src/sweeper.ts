import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import {
  ConfigError,
  NonceStalledError,
  RpcError,
  StrategyUnavailableError,
  SweepExecutionError,
  WalletKitError,
  type Asset,
  type Dwp1Keyring,
  type Network,
  type EvmPlannedTx,
  type Registry,
  type SkipReason,
  type SweepOutcome,
  type SweepPlan,
  type SweepResult,
  type SweepStrategy,
  type SweepOptions,
  type SweeperAdapter,
} from '@dex-wallet/core'
import { EvmReader } from './reader.js'
import { InMemoryNonceStore, type NonceStore } from './nonce.js'
import { RpcTransport, fromHex, toHex } from '@dex-wallet/jsonrpc'
import { SweepSigner, keyringRelayer, type DigestSigner } from './signer.js'
import { SEL, TRANSFER_TOPIC, addressTopic, decodeString, selector } from './abi.js'
import {
  SWEEPER_ADDRESS,
  SWEEP_DELEGATE_ADDRESS,
  delegationCode,
  encodeDelegateSweep,
  encodePullWithPermit,
  encodeTransfer,
  encodeTransferWithAuthorization,
} from './calldata.js'
import { domainSeparator, hex, serializeUnsigned, signatureToRsv, type Eip712Domain, type EvmTx, type SignedAuthorization } from './tx.js'

export interface EvmSweeperOptions {
  network: Network
  registry: Registry
  keyring: Dwp1Keyring
  /** EIP-55 checksummed. Required: there is never a fallback treasury. */
  treasury: string
  /** Defaults to the keyring relayer (the pasted key, or m/44'/60'/account'/0'). Use a KMS signer in production. */
  relayer?: DigestSigner
  transport?: RpcTransport
  fetch?: typeof fetch
  sweeper?: string
  delegate?: string
  /** Native sweeps: skip unless the amount is at least this multiple of the fee. Default 3. */
  minProfitMultiple?: number
  /** Cap on one gas drip, wei. Default 0.05 native. */
  maxDripWei?: bigint
  /** Validity window of signed authorisations, seconds. Default 300. */
  validitySeconds?: number
  receiptPollMs?: number
  receiptTimeoutMs?: number
  /** Relayer nonce source. Default: in-process (one sweeper per relayer per network). */
  nonceStore?: NonceStore
  /** A relayer tx unmined after this long is re-sent at the same nonce with higher fees. Default 60s. */
  stuckAfterMs?: number
  /** Fee bumps before giving up with NonceStalledError. Default 5. */
  maxReplacements?: number
  /** Notified each time a stuck relayer tx is replaced. */
  onReplacement?: (e: { nonce: bigint; replaced: string; replacement: string; maxFeePerGas: bigint }) => void
}

interface FeeQuote {
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}

/** A planned tx plus what the executor needs that the public plan does not show. */
interface PreparedTx extends EvmPlannedTx {
  authorizationList?: SignedAuthorization[]
}

interface Prepared {
  plan: SweepPlan
  txs: PreparedTx[]
}

interface ResolvedStrategy {
  strategy: SweepStrategy
  domain?: Eip712Domain
}

interface Receipt {
  status: string
  transactionHash: string
  blockNumber: string
  blockHash: string
  gasUsed: string
  effectiveGasPrice: string
  l1Fee?: string
  logs: Array<{ address: string; topics: string[]; data: string }>
}

const ZERO = '0x0000000000000000000000000000000000000000'
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F'
const ceilMul = (v: bigint, num: bigint, den: bigint) => (v * num + den - 1n) / den
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * Sweeps one (user, asset) on one EVM network into the treasury. One user per
 * transaction, always. Preconditions are read from chain on every call, so a
 * re-run after a crash converges on the correct end state.
 *
 * Deployment constraint: exactly ONE process may run sweeps per relayer per
 * network. The relayer nonce is held in memory.
 */
export class EvmSweeper implements SweeperAdapter {
  readonly network: Network
  readonly reader: EvmReader
  readonly signer: SweepSigner
  readonly #registry: Registry
  readonly #rpc: RpcTransport
  readonly #opts: Required<Pick<EvmSweeperOptions, 'minProfitMultiple' | 'validitySeconds' | 'receiptPollMs' | 'receiptTimeoutMs'>>
  readonly #sweeper: string
  readonly #delegate: string
  readonly #strategies = new Map<string, Promise<ResolvedStrategy[]>>()
  readonly #userLocks = new Map<string, Promise<unknown>>()
  readonly #nonces: NonceStore
  readonly #stuckAfterMs: number
  readonly #maxReplacements: number
  readonly #onReplacement: EvmSweeperOptions['onReplacement']

  constructor(o: EvmSweeperOptions) {
    if (o.network.family !== 'evm' || o.network.chainId === undefined) throw new ConfigError('EvmSweeper needs an EVM network')
    this.network = o.network
    this.#registry = o.registry
    this.#rpc = o.transport ?? new RpcTransport({ urls: o.network.rpc, ...(o.fetch ? { fetch: o.fetch } : {}) })
    this.reader = new EvmReader(o.network, o.registry, { transport: this.#rpc })
    this.#sweeper = o.sweeper ?? SWEEPER_ADDRESS
    this.#delegate = o.delegate ?? SWEEP_DELEGATE_ADDRESS
    const tokens = o.registry.assetsOf(o.network.id).filter((a) => a.kind === 'erc20').map((a) => a.address!)
    this.signer = new SweepSigner(o.keyring, o.relayer ?? keyringRelayer(o.keyring), {
      chainId: BigInt(o.network.chainId),
      treasury: o.treasury,
      tokens,
      sweeper: this.#sweeper,
      delegate: this.#delegate,
      maxDripWei: o.maxDripWei ?? 5n * 10n ** 16n,
    })
    this.#opts = {
      minProfitMultiple: o.minProfitMultiple ?? 3,
      validitySeconds: o.validitySeconds ?? 300,
      receiptPollMs: o.receiptPollMs ?? 2_000,
      receiptTimeoutMs: o.receiptTimeoutMs ?? 180_000,
    }
    this.#nonces = o.nonceStore ?? new InMemoryNonceStore()
    this.#stuckAfterMs = o.stuckAfterMs ?? 60_000
    this.#maxReplacements = o.maxReplacements ?? 5
    this.#onReplacement = o.onReplacement
  }

  get treasury(): string {
    return this.signer.policy.treasury
  }

  get treasuryAddress(): string {
    return this.signer.policy.treasury
  }

  get relayerAddress(): string {
    return this.signer.relayerAddress
  }

  async relayerBalance(): Promise<bigint> {
    return fromHex(await this.#rpc.request('eth_getBalance', [this.signer.relayerAddress, 'latest']))
  }

  // ---- public API -------------------------------------------------------------

  async estimateSweep(userId: string, assetId: string, opts: { strategy?: SweepStrategy } = {}): Promise<SweepPlan> {
    return (await this.#prepare(userId, assetId, opts.strategy)).plan
  }

  /** Never throws for per-sweep problems: returns a discriminated outcome. */
  async sweep(userId: string, assetId: string, opts: SweepOptions = {}): Promise<SweepOutcome> {
    return this.#withUserLock(userId, async () => {
      try {
        const prepared = await this.#prepare(userId, assetId, opts.strategy)
        const { plan } = prepared
        if (plan.skip) return { status: 'skipped', userId, assetId, reason: plan.skip, plan }
        if (opts.dryRun) return { status: 'planned', userId, assetId, plan }
        if (opts.guard) {
          const reason = await opts.guard(plan) // spend caps, rate limits, economic gate: after planning, before signing
          if (reason) return { status: 'skipped', userId, assetId, reason, plan: plan }
        }
        return { status: 'swept', userId, assetId, result: await this.#execute(userId, prepared) }
      } catch (e) {
        const error = e instanceof WalletKitError ? e : new SweepExecutionError(e instanceof Error ? e.message : String(e))
        const retryable = 'retryable' in error ? Boolean((error as { retryable: boolean }).retryable) : false
        return { status: 'failed', userId, assetId, error, retryable }
      }
    })
  }

  /** Strategies available for an asset on this network, in resolver order. Cached for the process lifetime. */
  resolveStrategies(asset: Asset): Promise<ResolvedStrategy[]> {
    let p = this.#strategies.get(asset.id)
    if (!p) {
      p = this.#resolve(asset).catch((e) => {
        this.#strategies.delete(asset.id)
        throw e
      })
      this.#strategies.set(asset.id, p)
    }
    return p
  }

  /** Wait until the sweep's block is at or below the finality block and still canonical. */
  async waitForFinality(result: SweepResult, pollMs = this.#opts.receiptPollMs): Promise<SweepResult> {
    const hash = result.txHashes[result.txHashes.length - 1]!
    const deadline = Date.now() + this.#opts.receiptTimeoutMs * 10
    for (;;) {
      const fin = await this.reader.getFinalizedBlock()
      if (fin.number >= result.blockNumber) {
        const r = await this.#rpc.request<Receipt | null>('eth_getTransactionReceipt', [hash])
        if (!r || r.status !== '0x1') throw new SweepExecutionError(`sweep ${hash} is no longer canonical`, { txHash: hash })
        return { ...result, blockNumber: fromHex(r.blockNumber), finalized: true }
      }
      if (Date.now() > deadline) throw new SweepExecutionError(`timed out waiting for finality of ${hash}`, { txHash: hash })
      await sleep(pollMs)
    }
  }

  // ---- strategy resolution (static calls only; never "try and see") ---------------

  async #resolve(asset: Asset): Promise<ResolvedStrategy[]> {
    if (asset.kind === 'native') return [{ strategy: 'nativeSelfSend' }]
    if (asset.kind !== 'erc20') throw new ConfigError(`"${asset.id}" is not an EVM asset`)
    const token = asset.address!
    const out: ResolvedStrategy[] = []
    for (const s of asset.sweep.strategies) {
      if (s === 'eip3009') {
        const probe = await this.#tryCall(token, selector('authorizationState(address,bytes32)') + '00'.repeat(64))
        const domain = probe && probe.length === 66 ? await this.#findDomain(token) : undefined
        if (domain) out.push({ strategy: s, domain })
      } else if (s === 'eip2612') {
        const probe = await this.#tryCall(token, selector('nonces(address)') + '00'.repeat(32))
        const domain = probe && probe.length === 66 ? await this.#findDomain(token) : undefined
        if (domain && (await this.#hasCode(this.#sweeper))) out.push({ strategy: s, domain })
      } else if (s === 'eip7702') {
        if (this.network.evm?.eip7702 && (await this.#hasCode(this.#delegate))) out.push({ strategy: s })
      } else if (s === 'gasDrip') {
        out.push({ strategy: s })
      }
    }
    return out
  }

  /**
   * Read DOMAIN_SEPARATOR() and find the (name, version) that reproduces it
   * locally. USDC's version string differs between deployments; a mismatched
   * domain yields a signature that silently fails to validate.
   */
  async #findDomain(token: string): Promise<Eip712Domain | undefined> {
    const [sepRaw, nameRaw, versionRaw] = await Promise.all([
      this.#tryCall(token, selector('DOMAIN_SEPARATOR()')),
      this.#tryCall(token, selector('name()')),
      this.#tryCall(token, selector('version()')),
    ])
    if (!sepRaw || sepRaw.length !== 66 || !nameRaw) return undefined
    let name: string
    try {
      name = decodeString(nameRaw)
    } catch {
      return undefined
    }
    const versions = new Set<string>()
    if (versionRaw) {
      try {
        versions.add(decodeString(versionRaw))
      } catch { /* fall through to candidates */ }
    }
    for (const v of ['1', '2']) versions.add(v)
    for (const version of versions) {
      const d: Eip712Domain = { name, version, chainId: BigInt(this.network.chainId!), verifyingContract: token }
      if (eq(hex(domainSeparator(d)), sepRaw)) return d
    }
    return undefined
  }

  // ---- planning ---------------------------------------------------------------------

  async #prepare(userId: string, assetId: string, forced?: SweepStrategy): Promise<Prepared> {
    if (!this.#registry.hasAsset(assetId)) throw new ConfigError(`"${assetId}" is not a registry asset; only registry assets are swept`)
    const asset = this.#registry.getAsset(assetId)
    if (asset.networkId !== this.network.id) throw new ConfigError(`"${assetId}" is not on "${this.network.id}"`)
    if (!this.#registry.isEnabled(assetId)) throw new ConfigError(`"${assetId}" is disabled`)
    const user = this.signer.userAddress(userId)

    const available = await this.resolveStrategies(asset)
    const chosen = forced ? available.find((s) => s.strategy === forced) : available[0]
    if (!chosen) {
      throw new StrategyUnavailableError(
        forced ? `strategy "${forced}" is not available for ${assetId}` : `no sweep strategy available for ${assetId}`,
      )
    }

    // Amount: the lesser of the finalized and latest balance. Only finalized funds
    // are ever swept, so a reorged deposit can never be credited.
    const [fin] = await this.reader.getBalances([user], { assetIds: [assetId] })
    const latest = await this.#balanceLatest(asset, user)
    const balance = min(fin!.amount, latest)

    const base = {
      userId, networkId: this.network.id, assetId, strategy: chosen.strategy, from: user, to: this.treasury,
    }
    const skip = (reason: SkipReason, extra: Partial<SweepPlan> = {}): Prepared => ({
      plan: { ...base, amount: 0n, expectedArrival: 0n, txs: [], maxRelayerCostNative: 0n, maxUserFeeNative: 0n, skip: reason, ...extra },
      txs: [],
    })
    if (balance === 0n) return skip('zero-balance')
    if (balance < asset.sweep.minAmount) return skip('dust')

    const fees = await this.#fees()
    const head = await this.#rpc.request<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])
    const now = fromHex(head.timestamp)
    const deadline = now + BigInt(this.#opts.validitySeconds)

    const build = BUILDERS[chosen.strategy]
    if (!build) throw new StrategyUnavailableError(`strategy "${chosen.strategy}" is not an EVM strategy`)
    const r = await build.call(this, { userId, user, asset, amount: balance, fees, now, deadline, resolved: chosen })
    if ('skip' in r) return skip(r.skip, r.plan)
    const maxRelayerCostNative = r.txs
      .filter((t) => t.role === 'relayer')
      .reduce((s, t) => s + t.value + t.gasLimit * t.maxFeePerGas, 0n) + r.relayerL1
    const maxUserFeeNative = r.txs.filter((t) => t.role === 'user').reduce((s, t) => s + t.gasLimit * t.maxFeePerGas, 0n) + r.userL1
    return {
      plan: { ...base, amount: r.amount, expectedArrival: r.expectedArrival, txs: r.txs.map(publicTx), maxRelayerCostNative, maxUserFeeNative },
      txs: r.txs,
    }
  }

  // ---- strategy builders (one per strategy; bound to `this`) -------------------------

  async buildNativeSelfSend(c: BuildCtx): Promise<BuildResult> {
    const est = await this.#estimate({ from: c.user, to: this.treasury, value: 1n, data: '0x' })
    const gasLimit = est === 21_000n ? est : ceilMul(est, 110n, 100n)
    const draft = this.#tx('user', 'sweep', c.user, this.treasury, 0n, '0x', gasLimit, c.fees)
    const l1 = await this.#l1Fee(draft)
    const fee = gasLimit * c.fees.maxFeePerGas + l1
    const value = c.amount - fee
    if (value <= 0n || value < c.asset.sweep.minAmount) return { skip: 'dust' }
    if (value < fee * BigInt(this.#opts.minProfitMultiple)) return { skip: 'below-profit-threshold' }
    return { txs: [{ ...draft, value }], amount: value, expectedArrival: value, relayerL1: 0n, userL1: l1 }
  }

  async buildGasDrip(c: BuildCtx): Promise<BuildResult> {
    const token = c.asset.address!
    const data = encodeTransfer(this.treasury, c.amount)
    const userGas = ceilMul(await this.#estimate({ from: c.user, to: token, value: 0n, data }), 125n, 100n)
    const userTx = this.#tx('user', 'sweep', c.user, token, 0n, data, userGas, c.fees)
    const userL1 = await this.#l1Fee(userTx)
    const need = userGas * c.fees.maxFeePerGas + userL1
    const have = await this.#nativeLatest(c.user)
    const txs: PreparedTx[] = []
    let relayerL1 = 0n
    if (need > have) {
      const drip = need - have
      const est = await this.#estimate({ from: this.signer.relayerAddress, to: c.user, value: drip, data: '0x' })
      const dripTx = this.#tx('relayer', 'drip', this.signer.relayerAddress, c.user, drip, '0x', est === 21_000n ? est : ceilMul(est, 110n, 100n), c.fees)
      relayerL1 = await this.#l1Fee(dripTx)
      txs.push(dripTx)
    }
    txs.push(userTx)
    return { txs, amount: c.amount, expectedArrival: c.amount, relayerL1, userL1 }
  }

  async buildEip3009(c: BuildCtx): Promise<BuildResult> {
    const token = c.asset.address!
    const message = {
      from: c.user, to: this.treasury, value: c.amount,
      validAfter: c.now > 60n ? c.now - 60n : 0n, validBefore: c.deadline,
      nonce: '0x' + bytesToHex(randomBytes(32)), // consumed on-chain: replay protection needs no local state
    }
    const sig = await this.signer.signUser(c.userId, { kind: 'eip3009', domain: c.resolved.domain!, message })
    const data = encodeTransferWithAuthorization({ ...message, v: 27 + sig.yParity, r: sig.r, s: sig.s })
    return this.#relayerCall(c, token, data)
  }

  async buildEip2612(c: BuildCtx): Promise<BuildResult> {
    const token = c.asset.address!
    const nonceRaw = await this.#rpc.request<string>('eth_call', [{ to: token, data: selector('nonces(address)') + addressTopic(c.user).slice(2) }, 'latest'])
    const permit = await this.signer.signUser(c.userId, {
      kind: 'permit',
      domain: c.resolved.domain!,
      message: { owner: c.user, spender: this.#sweeper, value: c.amount, nonce: fromHex(nonceRaw.slice(0, 66)), deadline: c.deadline },
    })
    const auth = await this.signer.signUser(c.userId, {
      kind: 'sweeperAuthorization',
      message: { token, owner: c.user, treasury: this.treasury, amount: c.amount, deadline: c.deadline },
    })
    const data = encodePullWithPermit({
      token, owner: c.user, treasury: this.treasury, amount: c.amount, deadline: c.deadline,
      permitSig: signatureToRsv(permit), sweepSig: signatureToRsv(auth),
    })
    return this.#relayerCall(c, this.#sweeper, data)
  }

  async buildEip7702(c: BuildCtx): Promise<BuildResult> {
    const token = c.asset.address!
    const code = await this.#rpc.request<string>('eth_getCode', [c.user, 'latest'])
    const delegated = code.toLowerCase() === delegationCode(this.#delegate)
    if (code !== '0x' && !delegated) throw new StrategyUnavailableError(`${c.user} carries code that is not the SweepDelegate`)
    const sweepSig = await this.signer.signUser(c.userId, {
      kind: 'delegateSweep', message: { token, treasury: this.treasury, amount: c.amount, deadline: c.deadline },
    })
    const data = encodeDelegateSweep({ token, treasury: this.treasury, amount: c.amount, deadline: c.deadline, sig: signatureToRsv(sweepSig) })
    let authorizationList: SignedAuthorization[] | undefined
    if (!delegated) {
      // Under 7702 the relayer sends, so the user's own nonce is untouched: auth nonce = current nonce.
      const nonce = fromHex(await this.#rpc.request('eth_getTransactionCount', [c.user, 'latest']))
      const authorization = { chainId: BigInt(this.network.chainId!), address: this.#delegate, nonce }
      const s = await this.signer.signUser(c.userId, { kind: 'eip7702Authorization', authorization })
      authorizationList = [{ ...authorization, ...s }]
    }
    return this.#relayerCall(c, c.user, data, authorizationList)
  }

  async #relayerCall(c: BuildCtx, to: string, data: string, authorizationList?: SignedAuthorization[]): Promise<BuildResult> {
    const call: Record<string, unknown> = { from: this.signer.relayerAddress, to, value: 0n, data }
    if (authorizationList) {
      call.authorizationList = authorizationList.map((a) => ({
        chainId: toHex(a.chainId), address: a.address, nonce: toHex(a.nonce), yParity: toHex(a.yParity), r: toHex(a.r), s: toHex(a.s),
      }))
    }
    let est: bigint
    try {
      est = await this.#estimate(call)
    } catch (e) {
      // A revert here means the strategy would fail on-chain; surface it, don't broadcast.
      throw new StrategyUnavailableError(`${c.resolved.strategy} for ${c.asset.id} would revert: ${(e as Error).message}`)
    }
    const tx: PreparedTx = {
      ...this.#tx('relayer', 'sweep', this.signer.relayerAddress, to, 0n, data, ceilMul(est, 125n, 100n), c.fees),
      ...(authorizationList ? { type: 4 as const, authorizationList, installsDelegation: true } : {}),
    }
    const relayerL1 = await this.#l1Fee(tx)
    return { txs: [tx], amount: c.amount, expectedArrival: c.amount, relayerL1, userL1: 0n }
  }

  // ---- execution ----------------------------------------------------------------------

  async #execute(userId: string, prepared: Prepared): Promise<SweepResult> {
    const { plan } = prepared
    const receipts: Array<{ tx: PreparedTx; receipt: Receipt }> = []
    for (const tx of prepared.txs) {
      const receipt = tx.role === 'relayer'
        ? await this.#waitRelayer(userId, await this.#sendRelayer(userId, tx))
        : await this.#waitReceipt(await this.#sendUser(userId, tx))
      const hash = receipt.transactionHash
      if (receipt.status !== '0x1') throw new SweepExecutionError(`${tx.purpose} tx ${hash} reverted`, { txHash: hash, retryable: true })
      receipts.push({ tx, receipt })
    }
    const last = receipts[receipts.length - 1]!.receipt
    const cost = (r: Receipt) => fromHex(r.gasUsed) * fromHex(r.effectiveGasPrice) + (r.l1Fee ? fromHex(r.l1Fee) : 0n)
    const gasCostNative = receipts.filter((x) => x.tx.role === 'relayer').reduce((s, x) => s + cost(x.receipt) + x.tx.value, 0n)
    const feePaidByUser = receipts.filter((x) => x.tx.role === 'user').reduce((s, x) => s + cost(x.receipt), 0n)
    return {
      userId,
      assetId: plan.assetId,
      strategy: plan.strategy,
      amountSwept: plan.amount,
      amountArrived: this.#arrived(plan, receipts[receipts.length - 1]!),
      gasCostNative,
      feePaidByUser,
      txHashes: receipts.map((x) => x.receipt.transactionHash),
      sweepTxHash: last.transactionHash,
      blockNumber: fromHex(last.blockNumber),
      finalized: false,
    }
  }

  /** Measured from the receipt, never assumed from the plan. */
  #arrived(plan: SweepPlan, last: { tx: PreparedTx; receipt: Receipt }): bigint {
    const asset = this.#registry.getAsset(plan.assetId)
    if (asset.kind === 'native') return last.tx.value // a successful plain transfer moves exactly its value
    const from = addressTopic(plan.from).toLowerCase()
    const to = addressTopic(this.treasury).toLowerCase()
    return last.receipt.logs
      .filter((l) => eq(l.address, asset.address!) && l.topics.length === 3 && l.topics[0]!.toLowerCase() === TRANSFER_TOPIC
        && l.topics[1]!.toLowerCase() === from && l.topics[2]!.toLowerCase() === to)
      .reduce((s, l) => s + fromHex(l.data), 0n)
  }

  async #sendRelayer(userId: string, tx: PreparedTx): Promise<{ hash: string; envelope: EvmTx }> {
    const relayer = this.signer.relayerAddress
    return this.#nonces.withNonce(
      `${this.network.chainId}:${relayer.toLowerCase()}`,
      async () => fromHex(await this.#rpc.request('eth_getTransactionCount', [relayer, 'pending'])),
      async (nonce) => {
        const envelope = this.#envelope(tx, nonce)
        const raw = await this.signer.signRelayerTx(envelope, { userId })
        return { hash: await this.#rpc.request<string>('eth_sendRawTransaction', [raw]), envelope }
      },
    )
  }

  /**
   * Wait for a relayer tx. If it sits unmined past `stuckAfterMs`, re-sign the
   * SAME nonce and calldata with higher fees (≥ +12.5%, nodes require +10%) and
   * re-send — through the signing guard again. Never skip a nonce: one gap
   * stalls every later sweep on this network until it is filled.
   */
  async #waitRelayer(userId: string, sent: { hash: string; envelope: EvmTx }): Promise<Receipt> {
    const hashes = [sent.hash]
    let current = sent.envelope
    let bumpedAt = Date.now()
    const until = Date.now() + this.#opts.receiptTimeoutMs * (this.#maxReplacements + 1)
    for (;;) {
      for (const h of [...hashes].reverse()) {
        const r = await this.#rpc.request<Receipt | null>('eth_getTransactionReceipt', [h]).catch(() => null)
        if (r) return r
      }
      if (Date.now() - bumpedAt >= this.#stuckAfterMs) {
        if (hashes.length > this.#maxReplacements) {
          throw new NonceStalledError(`relayer nonce ${current.nonce} still unmined after ${this.#maxReplacements} fee bumps (${hashes.join(', ')})`)
        }
        const fees = await this.#fees()
        const bump = (v: bigint) => (v * 1125n) / 1000n + 1n
        const tip = bump(current.maxPriorityFeePerGas) > fees.maxPriorityFeePerGas ? bump(current.maxPriorityFeePerGas) : fees.maxPriorityFeePerGas
        const max = bump(current.maxFeePerGas) > fees.maxFeePerGas ? bump(current.maxFeePerGas) : fees.maxFeePerGas
        const next: EvmTx = { ...current, maxPriorityFeePerGas: tip, maxFeePerGas: max < tip ? tip : max }
        const raw = await this.signer.signRelayerTx(next, { userId })
        try {
          const h = await this.#rpc.request<string>('eth_sendRawTransaction', [raw])
          this.#onReplacement?.({ nonce: next.nonce, replaced: hashes[hashes.length - 1]!, replacement: h, maxFeePerGas: next.maxFeePerGas })
          hashes.push(h)
          current = next
        } catch (e) {
          // "nonce too low" means one of our versions was mined in the meantime: the receipt poll picks it up.
          if (!(e instanceof RpcError) || !/nonce too low|already known|replacement/i.test(e.message)) throw e
        }
        bumpedAt = Date.now()
      }
      if (Date.now() > until) throw new SweepExecutionError(`relayer tx ${hashes.join(', ')} not mined in time`, { txHash: hashes[hashes.length - 1]!, retryable: true })
      await sleep(this.#opts.receiptPollMs)
    }
  }

  async #sendUser(userId: string, tx: PreparedTx): Promise<string> {
    const nonce = fromHex(await this.#rpc.request('eth_getTransactionCount', [tx.from, 'pending']))
    const raw = await this.signer.signUserTx(userId, this.#envelope(tx, nonce))
    return this.#rpc.request<string>('eth_sendRawTransaction', [raw])
  }

  #envelope(tx: PreparedTx, nonce: bigint): EvmTx {
    return {
      type: tx.type, chainId: BigInt(this.network.chainId!), nonce,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas, maxFeePerGas: tx.maxFeePerGas, gasLimit: tx.gasLimit,
      to: tx.to, value: tx.value, data: tx.data,
      ...(tx.authorizationList ? { authorizationList: tx.authorizationList } : {}),
    }
  }

  async #withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#userLocks.get(userId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.catch(() => undefined)
    this.#userLocks.set(userId, tail)
    try {
      return await run
    } finally {
      if (this.#userLocks.get(userId) === tail) this.#userLocks.delete(userId)
    }
  }

  async #waitReceipt(hash: string): Promise<Receipt> {
    const until = Date.now() + this.#opts.receiptTimeoutMs
    let lastError: string | undefined
    for (;;) {
      // The tx is already broadcast: a flaky receipt read is "not yet", never "failed".
      try {
        const r = await this.#rpc.request<Receipt | null>('eth_getTransactionReceipt', [hash])
        if (r) return r
      } catch (e) {
        if (!(e instanceof RpcError)) throw e
        lastError = e.message
      }
      if (Date.now() > until) {
        throw new SweepExecutionError(`tx ${hash} not confirmed in time${lastError ? ` (last error: ${lastError})` : ''}`, { txHash: hash, retryable: true })
      }
      await sleep(this.#opts.receiptPollMs)
    }
  }

  // ---- chain helpers --------------------------------------------------------------------

  #tx(role: EvmPlannedTx['role'], purpose: EvmPlannedTx['purpose'], from: string, to: string, value: bigint, data: string, gasLimit: bigint, fees: FeeQuote): PreparedTx {
    return { family: 'evm', role, purpose, type: 2, from, to, value, data, gasLimit, ...fees }
  }

  async #fees(): Promise<FeeQuote> {
    const [block, tip] = await Promise.all([
      this.#rpc.request<{ baseFeePerGas?: string }>('eth_getBlockByNumber', ['latest', false]),
      this.#rpc.request<string>('eth_maxPriorityFeePerGas').then(fromHex).catch(() => 1_000_000_000n),
    ])
    const baseFee = block.baseFeePerGas ? fromHex(block.baseFeePerGas) : 0n
    return { maxPriorityFeePerGas: tip, maxFeePerGas: baseFee * 2n + tip }
  }

  /** OP-stack L1 data fee for a tx, padded for the signature and estimator drift. */
  async #l1Fee(tx: PreparedTx): Promise<bigint> {
    if (!this.network.evm?.opStackL1Fee) return 0n
    const unsigned = hex(serializeUnsigned(this.#envelope(tx, 0n)))
    const len = (unsigned.length - 2) / 2 + 68
    const payload = unsigned.slice(2).padEnd(len * 2, 'f')
    const lenWord = BigInt(len).toString(16).padStart(64, '0')
    const data = selector('getL1Fee(bytes)') + (32).toString(16).padStart(64, '0') + lenWord + payload.padEnd(Math.ceil(len / 32) * 64, '0')
    const raw = await this.#tryCall(GAS_PRICE_ORACLE, data)
    if (!raw || raw.length < 66) return 0n
    return ceilMul(fromHex(raw.slice(0, 66)), 150n, 100n)
  }

  async #estimate(call: Record<string, unknown>): Promise<bigint> {
    return fromHex(await this.#rpc.request('eth_estimateGas', [call, 'latest']))
  }

  async #tryCall(to: string, data: string): Promise<string | undefined> {
    try {
      const r = await this.#rpc.request<string>('eth_call', [{ to, data }, 'latest'])
      return r === '0x' ? undefined : r
    } catch (e) {
      if (e instanceof RpcError && e.retryable) throw e
      return undefined
    }
  }

  async #hasCode(address: string): Promise<boolean> {
    return (await this.#rpc.request<string>('eth_getCode', [address, 'latest'])) !== '0x'
  }

  async #nativeLatest(address: string): Promise<bigint> {
    return fromHex(await this.#rpc.request('eth_getBalance', [address, 'latest']))
  }

  async #balanceLatest(asset: Asset, owner: string): Promise<bigint> {
    if (asset.kind === 'native') return this.#nativeLatest(owner)
    const r = await this.#rpc.request<string>('eth_call', [{ to: asset.address!, data: SEL.balanceOf + addressTopic(owner).slice(2) }, 'latest'])
    return fromHex(r.slice(0, 66))
  }
}

interface BuildCtx {
  userId: string
  user: string
  asset: Asset
  amount: bigint
  fees: FeeQuote
  now: bigint
  deadline: bigint
  resolved: ResolvedStrategy
}

type BuildResult =
  | { txs: PreparedTx[]; amount: bigint; expectedArrival: bigint; relayerL1: bigint; userL1: bigint }
  | { skip: SkipReason; plan?: Partial<SweepPlan> }

/** Strategy → builder. Looked up from data, not branched on in the planner. */
const BUILDERS: Partial<Record<SweepStrategy, (this: EvmSweeper, c: BuildCtx) => Promise<BuildResult>>> = {
  nativeSelfSend: EvmSweeper.prototype.buildNativeSelfSend,
  gasDrip: EvmSweeper.prototype.buildGasDrip,
  eip3009: EvmSweeper.prototype.buildEip3009,
  eip2612: EvmSweeper.prototype.buildEip2612,
  eip7702: EvmSweeper.prototype.buildEip7702,
}

const publicTx = ({ authorizationList: _a, ...t }: PreparedTx): EvmPlannedTx => t
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export { ZERO as NATIVE_TOKEN_ADDRESS }
