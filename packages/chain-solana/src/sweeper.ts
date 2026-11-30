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
  type SolanaPlannedTx,
  type SweepOutcome,
  type SweepPlan,
  type SweepResult,
  type SweepOptions,
  type SweeperAdapter,
} from '@dex-wallet/core'
import { RpcTransport } from '@dex-wallet/jsonrpc'
import { FINALIZED, SolanaReader, lamports, type TokenAccount } from './reader.js'
import { SolanaSweepSigner, keyringSolanaRelayer, type Ed25519MessageSigner } from './signer.js'
import {
  PROGRAM, associatedTokenAddress, compileV0, decodeV0, describeInstruction, ix, serializeTransaction, type Instruction,
} from './message.js'

export interface SolanaSweeperOptions {
  network: Network
  registry: Registry
  keyring: Dwp1Keyring
  /** Base58. May be off-curve (a Squads vault PDA). Required: no fallback treasury. */
  treasury: string
  relayer?: Ed25519MessageSigner
  transport?: RpcTransport
  fetch?: typeof fetch
  /** Floor and cap for the priority fee, micro-lamports per compute unit. */
  minComputeUnitPriceMicroLamports?: bigint
  maxComputeUnitPriceMicroLamports?: bigint
  pollMs?: number
  confirmTimeoutMs?: number
}

const BASE_FEE_PER_SIGNATURE = 5_000n
const ZERO_SIG = new Uint8Array(64)
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64')

interface SigStatus { slot: number; confirmationStatus?: 'processed' | 'confirmed' | 'finalized'; err: unknown }
interface TxMeta {
  slot: number
  meta: {
    err: unknown; fee: number; preBalances: number[]; postBalances: number[]
    preTokenBalances?: Array<{ accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }>
    postTokenBalances?: Array<{ accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }>
  } | null
  transaction: { message: { accountKeys: Array<{ pubkey: string } | string> } }
}

interface Prepared {
  plan: SweepPlan
  instructions?: Instruction[]
  /** Close the user's token accounts only if the whole balance is moving (no unfinalized remainder). */
}

/**
 * Solana sweeps: the relayer is the fee payer, the user co-signs. One
 * transaction, full sponsorship, so the user's whole SOL balance can go to
 * zero. Token sweeps create the treasury ATA idempotently, transfer, and close
 * the user's token account with the rent going back to the relayer.
 * Recent blockhashes need no nonce state, so sweeps parallelise freely.
 */
export class SolanaSweeper implements SweeperAdapter {
  readonly network: Network
  readonly reader: SolanaReader
  readonly #registry: Registry
  readonly #keyring: Dwp1Keyring
  readonly #relayer: Ed25519MessageSigner
  readonly #treasury: string
  readonly #minPrice: bigint
  readonly #maxPrice: bigint
  readonly #pollMs: number
  readonly #timeoutMs: number
  #signer: Promise<SolanaSweepSigner> | undefined
  readonly #locks = new Map<string, Promise<unknown>>()

  constructor(o: SolanaSweeperOptions) {
    if (o.network.family !== 'solana') throw new ConfigError('SolanaSweeper needs a Solana network')
    this.network = o.network
    this.#registry = o.registry
    this.#keyring = o.keyring
    this.#relayer = o.relayer ?? keyringSolanaRelayer(o.keyring)
    this.#treasury = o.treasury
    const rpc = o.transport ?? new RpcTransport({ urls: o.network.rpc, ...(o.fetch ? { fetch: o.fetch } : {}) })
    this.reader = new SolanaReader(o.network, o.registry, { transport: rpc })
    this.#minPrice = o.minComputeUnitPriceMicroLamports ?? 1_000n
    this.#maxPrice = o.maxComputeUnitPriceMicroLamports ?? 500_000n
    this.#pollMs = o.pollMs ?? 1_000
    this.#timeoutMs = o.confirmTimeoutMs ?? 90_000
  }

  get relayerAddress(): string {
    return this.#relayer.address
  }

  get treasuryAddress(): string {
    return this.#treasury
  }

  async relayerBalance(): Promise<bigint> {
    return this.#lamports(this.#relayer.address, 'confirmed')
  }

  /** Built lazily: mint → token program must be read from chain first. */
  signer(): Promise<SolanaSweepSigner> {
    this.#signer ??= (async () => {
      const mints = new Map<string, string>()
      for (const a of this.#registry.assetsOf(this.network.id)) {
        if (a.kind === 'spl' && this.#registry.isEnabled(a.id)) mints.set(a.address!, await this.reader.mintProgram(a.address!))
      }
      return new SolanaSweepSigner(this.#keyring, this.#relayer, {
        treasury: this.#treasury, mints, maxComputeUnitPriceMicroLamports: this.#maxPrice,
      })
    })().catch((e) => {
      this.#signer = undefined
      throw e
    })
    return this.#signer
  }

  async estimateSweep(userId: string, assetId: string): Promise<SweepPlan> {
    return (await this.#prepare(userId, assetId)).plan
  }

  async sweep(userId: string, assetId: string, opts: SweepOptions = {}): Promise<SweepOutcome> {
    return this.#lock(userId, async () => {
      try {
        const prepared = await this.#prepare(userId, assetId)
        if (prepared.plan.skip) return { status: 'skipped', userId, assetId, reason: prepared.plan.skip, plan: prepared.plan }
        if (opts.dryRun) return { status: 'planned', userId, assetId, plan: prepared.plan }
        if (opts.guard) {
          const reason = await opts.guard(prepared.plan) // spend caps, rate limits, economic gate: after planning, before signing
          if (reason) return { status: 'skipped', userId, assetId, reason, plan: prepared.plan }
        }
        return { status: 'swept', userId, assetId, result: await this.#execute(userId, prepared) }
      } catch (e) {
        const error = e instanceof WalletKitError ? e : new SweepExecutionError(e instanceof Error ? e.message : String(e))
        const retryable = 'retryable' in error ? Boolean((error as { retryable: boolean }).retryable) : false
        return { status: 'failed', userId, assetId, error, retryable }
      }
    })
  }

  /** Poll until the sweep's slot is finalized and the transaction still succeeded. */
  async waitForFinality(result: SweepResult): Promise<SweepResult> {
    const sig = result.txHashes[0]!
    const until = Date.now() + this.#timeoutMs * 10
    for (;;) {
      const s = await this.#status(sig)
      if (s?.err) throw new SweepExecutionError(`sweep ${sig} failed`, { txHash: sig })
      if (s?.confirmationStatus === 'finalized') return { ...result, finalized: true }
      if (Date.now() > until) throw new SweepExecutionError(`timed out waiting for finality of ${sig}`, { txHash: sig })
      await sleep(this.#pollMs)
    }
  }

  // ---- planning ----------------------------------------------------------------

  async #prepare(userId: string, assetId: string): Promise<Prepared> {
    if (!this.#registry.hasAsset(assetId)) throw new ConfigError(`"${assetId}" is not a registry asset; only registry assets are swept`)
    const asset = this.#registry.getAsset(assetId)
    if (asset.networkId !== this.network.id) throw new ConfigError(`"${assetId}" is not on "${this.network.id}"`)
    if (!this.#registry.isEnabled(assetId)) throw new ConfigError(`"${assetId}" is disabled`)
    if (!asset.sweep.strategies.includes('solanaFeePayer')) throw new StrategyUnavailableError(`"${assetId}" has no solanaFeePayer strategy`)
    const signer = await this.signer()
    const user = signer.userAddress(userId)
    const relayer = this.#relayer.address

    const base = { userId, networkId: this.network.id, assetId, strategy: 'solanaFeePayer' as const, from: user, to: signer.treasury }
    const skip = (reason: SkipReason): Prepared => ({
      plan: { ...base, amount: 0n, expectedArrival: 0n, txs: [], maxRelayerCostNative: 0n, maxUserFeeNative: 0n, skip: reason },
    })

    const instructions: Instruction[] = []
    let amount: bigint
    let rentPaid = 0n
    if (asset.kind === 'native') {
      const [fin, conf] = await Promise.all([this.#lamports(user, 'finalized'), this.#lamports(user, 'confirmed')])
      amount = fin < conf ? fin : conf
      if (amount === 0n) return skip('zero-balance')
      if (amount < asset.sweep.minAmount) return skip('dust')
      // Leaving a non-zero balance below the rent-exempt minimum is rejected by the runtime.
      if (conf > amount && conf - amount < (await this.#rentExemptMin(0))) return skip('awaiting-finality')
      instructions.push(ix.systemTransfer(user, signer.treasury, amount))
    } else {
      const mint = asset.address!
      const program = await this.reader.mintProgram(mint)
      const [finAccts, confAccts] = await Promise.all([
        this.reader.tokenAccounts(user, mint, 'finalized'),
        this.reader.tokenAccounts(user, mint, 'confirmed'),
      ])
      const confBy = new Map(confAccts.map((a) => [a.pubkey, a]))
      const moves: Array<{ acct: TokenAccount; amount: bigint; close: boolean }> = []
      for (const f of finAccts) {
        const c = confBy.get(f.pubkey)
        // Missing at `confirmed` means already swept and closed: the lesser view is zero.
        const amt = !c ? 0n : c.amount < f.amount ? c.amount : f.amount
        if (amt > 0n) moves.push({ acct: f, amount: amt, close: f.program === PROGRAM.token && c?.amount === amt })
      }
      amount = moves.reduce((s, m) => s + m.amount, 0n)
      if (amount === 0n) return skip('zero-balance')
      if (amount < asset.sweep.minAmount) return skip('dust')
      const treasuryAta = associatedTokenAddress(signer.treasury, mint, program)
      if (!(await this.#exists(treasuryAta))) rentPaid = await this.#rentExemptMin(program === PROGRAM.token ? 165 : 170)
      instructions.push(ix.createAtaIdempotent(relayer, signer.treasury, mint, program))
      for (const m of moves) instructions.push(ix.transferChecked(program, m.acct.pubkey, mint, treasuryAta, user, m.amount, asset.decimals))
      for (const m of moves) if (m.close) instructions.push(ix.closeAccount(program, m.acct.pubkey, relayer, user))
    }

    // Compute budget from simulation; priority fee from recent fees on the touched accounts.
    const price = await this.#priorityFee([user, signer.treasury])
    const { blockhash } = await this.#blockhash()
    const units = await this.#simulateUnits(relayer, instructions, blockhash)
    const full = [ix.setComputeUnitLimit(units), ix.setComputeUnitPrice(price), ...instructions]
    const message = compileV0(relayer, full, blockhash)
    signer.check(decodeV0(message), user) // fail at plan time too, not only at signing
    const priorityLamports = (BigInt(units) * price + 999_999n) / 1_000_000n
    const maxFeeLamports = BASE_FEE_PER_SIGNATURE * 2n + priorityLamports
    const tx: SolanaPlannedTx = {
      family: 'solana', feePayer: relayer, signers: [relayer, user],
      instructions: decodeV0(message).instructions.map(describeInstruction),
      computeUnitLimit: units, computeUnitPriceMicroLamports: price, maxFeeLamports,
    }
    return {
      plan: { ...base, amount, expectedArrival: amount, txs: [tx], maxRelayerCostNative: maxFeeLamports + rentPaid, maxUserFeeNative: 0n },
      instructions: full,
    }
  }

  // ---- execution ---------------------------------------------------------------

  async #execute(userId: string, prepared: Prepared): Promise<SweepResult> {
    const signer = await this.signer()
    const { plan } = prepared
    const relayer = this.#relayer.address
    const { blockhash, lastValidBlockHeight } = await this.#blockhash()
    const message = compileV0(relayer, prepared.instructions!, blockhash) // fresh blockhash, same instructions
    const sigs = await signer.sign(userId, message)
    const raw = serializeTransaction(sigs, message)
    const signature = await this.reader.rpc.request<string>('sendTransaction', [b64(raw), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }])

    const until = Date.now() + this.#timeoutMs
    for (;;) {
      const s = await this.#status(signature).catch((e) => { if (e instanceof RpcError) return undefined; throw e })
      if (s?.err) throw new SweepExecutionError(`sweep ${signature} failed: ${JSON.stringify(s.err)}`, { txHash: signature })
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) break
      if (!s) {
        // Blockhash expired without landing: the transaction can never land now, so a rebuild is safe.
        const height = await this.reader.rpc.request<number>('getBlockHeight', [{ commitment: 'confirmed' }]).catch(() => 0)
        if (height > lastValidBlockHeight) throw new SweepExecutionError(`sweep ${signature} expired before landing`, { txHash: signature, retryable: true })
      }
      if (Date.now() > until) throw new SweepExecutionError(`sweep ${signature} not confirmed in time`, { txHash: signature, retryable: true })
      await sleep(this.#pollMs)
    }
    return this.#result(plan, signature, relayer, signer.treasury)
  }

  /** Measured from the transaction's own balance deltas. */
  async #result(plan: SweepPlan, signature: string, relayer: string, treasury: string): Promise<SweepResult> {
    let tx: TxMeta | null = null
    for (let i = 0; i < 30 && !tx; i++) {
      tx = await this.reader.rpc.request<TxMeta | null>('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }])
      if (!tx) await sleep(this.#pollMs)
    }
    if (!tx?.meta) throw new SweepExecutionError(`sweep ${signature} landed but its metadata is unavailable`, { txHash: signature })
    const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey))
    const delta = (addr: string) => {
      const i = keys.indexOf(addr)
      return i < 0 ? 0n : BigInt(tx!.meta!.postBalances[i]!) - BigInt(tx!.meta!.preBalances[i]!)
    }
    const asset = this.#registry.getAsset(plan.assetId)
    let arrived: bigint
    if (asset.kind === 'native') {
      arrived = delta(treasury)
    } else {
      const pre = new Map((tx.meta.preTokenBalances ?? []).map((b) => [b.accountIndex, b]))
      arrived = (tx.meta.postTokenBalances ?? [])
        .filter((b) => b.mint === asset.address && b.owner === treasury)
        .reduce((s, b) => s + BigInt(b.uiTokenAmount.amount) - BigInt(pre.get(b.accountIndex)?.uiTokenAmount.amount ?? '0'), 0n)
    }
    const fee = BigInt(tx.meta.fee)
    const pre = (i: number) => BigInt(tx!.meta!.preBalances[i]!)
    const post = (i: number) => BigInt(tx!.meta!.postBalances[i]!)
    // Rent paid: the treasury ATA, if this transaction created it.
    let rentPaid = 0n
    if (asset.kind !== 'native') {
      const tAta = associatedTokenAddress(treasury, asset.address!, await this.reader.mintProgram(asset.address!))
      const i = keys.indexOf(tAta)
      if (i >= 0 && pre(i) === 0n) rentPaid = post(i)
    }
    // Rent reclaimed: lamports of the accounts this transaction closed (the guard
    // only permits closing the user's token accounts, with rent to the relayer).
    let reclaimed = 0n
    for (const [i, k] of keys.entries()) {
      if (k !== relayer && k !== treasury && k !== plan.from && pre(i) > 0n && post(i) === 0n) reclaimed += pre(i)
    }
    return {
      userId: plan.userId,
      assetId: plan.assetId,
      strategy: 'solanaFeePayer',
      amountSwept: plan.amount,
      amountArrived: arrived,
      gasCostNative: fee + rentPaid,
      feePaidByUser: 0n,
      rentReclaimedNative: reclaimed,
      txHashes: [signature],
      sweepTxHash: signature,
      blockNumber: BigInt(tx.slot),
      finalized: false,
    }
  }

  // ---- chain helpers -----------------------------------------------------------

  async #simulateUnits(feePayer: string, instructions: Instruction[], blockhash: string): Promise<number> {
    const msg = compileV0(feePayer, [ix.setComputeUnitLimit(1_400_000), ix.setComputeUnitPrice(0n), ...instructions], blockhash)
    const raw = serializeTransaction([ZERO_SIG, ZERO_SIG], msg)
    const r = await this.reader.rpc.request<{ value: { err: unknown; logs?: string[]; unitsConsumed?: number } }>('simulateTransaction', [
      b64(raw), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
    ])
    if (r.value.err) {
      throw new StrategyUnavailableError(`sweep would fail: ${JSON.stringify(r.value.err)} ${(r.value.logs ?? []).slice(-3).join(' | ')}`)
    }
    const used = r.value.unitsConsumed ?? 200_000
    return Math.min(Math.ceil(used * 1.2) + 1_000, 400_000)
  }

  async #priorityFee(accounts: string[]): Promise<bigint> {
    const fees = await this.reader.rpc.request<Array<{ prioritizationFee: number }>>('getRecentPrioritizationFees', [accounts]).catch(() => [])
    const nonzero = fees.map((f) => BigInt(f.prioritizationFee)).filter((f) => f > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const p75 = nonzero.length ? nonzero[Math.floor(nonzero.length * 0.75)]! : 0n
    // Without a priority fee, sweeps may never land during congestion.
    return p75 < this.#minPrice ? this.#minPrice : p75 > this.#maxPrice ? this.#maxPrice : p75
  }

  async #blockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    await this.reader.ready()
    const r = await this.reader.rpc.request<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [FINALIZED])
    return r.value
  }

  async #status(sig: string): Promise<SigStatus | null> {
    const r = await this.reader.rpc.request<{ value: Array<SigStatus | null> }>('getSignatureStatuses', [[sig], { searchTransactionHistory: true }])
    return r.value[0] ?? null
  }

  async #lamports(addr: string, commitment: 'finalized' | 'confirmed'): Promise<bigint> {
    await this.reader.ready()
    return lamports((await this.reader.rpc.request<{ value: number }>('getBalance', [addr, { commitment }])).value)
  }

  async #exists(addr: string): Promise<boolean> {
    const r = await this.reader.rpc.request<{ value: unknown }>('getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }])
    return r.value !== null
  }

  async #rentExemptMin(size: number): Promise<bigint> {
    return BigInt(await this.reader.rpc.request<number>('getMinimumBalanceForRentExemption', [size]))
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export type { Asset }
