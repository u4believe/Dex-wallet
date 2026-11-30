import {
  ConfigError,
  RpcError,
  StrategyUnavailableError,
  SweepExecutionError,
  WalletKitError,
  getCodec,
  type Asset,
  type Balance,
  type BlockRef,
  type ChainReader,
  type ChainReaderOptions,
  type Dwp1Keyring,
  type Network,
  type OnChainAssetMetadata,
  type Registry,
  type ScanTransfersParams,
  type ScanTransfersResult,
  type SweepOutcome,
  type SweepPlan,
  type SweepResult,
  type SweepOptions,
  type SweeperAdapter,
} from '@dex-wallet/core'
import { RestTransport } from '@dex-wallet/jsonrpc'
import { AptosSweepSigner, keyringAptosRelayer, type AptosMessageSigner } from './signer.js'
import { APT_METADATA, encodeRawTransaction, longAddr, primaryStoreAddress, signedFeePayerTx, type SweepPayload } from './tx.js'

const BCS_SIGNED = 'application/x.aptos.signed_transaction+bcs'
const FA_METADATA_TYPE = '0x1::fungible_asset::Metadata'

interface LedgerInfo { chain_id: number; ledger_version: string; block_height: string }
interface UserTxn {
  type: string; hash: string; success?: boolean; vm_status?: string; version?: string
  gas_used?: string; gas_unit_price?: string
  events?: Array<{ type: string; data: Record<string, string> }>
}

/**
 * Aptos read path (REST). Aptos is BFT with no reorgs: a committed ledger
 * version is final, so "finalized" reads are pinned to the current version.
 */
export class AptosReader implements ChainReader {
  readonly family = 'aptos' as const
  readonly network: Network
  readonly rest: RestTransport
  readonly #registry: Registry
  #identity: Promise<void> | undefined

  constructor(network: Network, registry: Registry, opts: ChainReaderOptions & { rest?: RestTransport; apiKey?: string } = {}) {
    if (network.family !== 'aptos') throw new ConfigError(`AptosReader given a ${network.family} network`)
    this.network = network
    this.#registry = registry
    this.rest = opts.rest ?? new RestTransport({
      urls: network.rpc, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.apiKey ? { headers: { authorization: `Bearer ${opts.apiKey}` } } : {}),
    })
  }

  ready(): Promise<void> {
    this.#identity ??= (async () => {
      const expected = this.network.chainIdentity
      if (!expected) throw new ConfigError(`Network "${this.network.id}" has no chainIdentity (chain_id)`)
      const info = await this.rest.get<LedgerInfo>('')
      if (String(info.chain_id) !== expected) throw new ConfigError(`API for "${this.network.id}" reports chain_id ${info.chain_id}, registry expects ${expected}`, 'CHAIN_ID_MISMATCH')
    })().catch((e) => {
      if (!(e instanceof ConfigError)) this.#identity = undefined
      throw e
    })
    return this.#identity
  }

  async chainId(): Promise<number> {
    await this.ready()
    return Number(this.network.chainIdentity)
  }

  async getFinalizedBlock(): Promise<BlockRef> {
    await this.ready()
    const info = await this.rest.get<LedgerInfo>('')
    const block = await this.rest.get<{ block_hash: string }>(`/blocks/by_height/${info.block_height}`)
    return { number: BigInt(info.ledger_version), hash: block.block_hash }
  }

  /** Balance at a ledger version (committed = final). */
  async balance(asset: Asset, owner: string, ledgerVersion?: bigint): Promise<bigint> {
    await this.ready()
    const q = ledgerVersion !== undefined ? `?ledger_version=${ledgerVersion}` : ''
    const body = asset.kind === 'native'
      ? { function: '0x1::coin::balance', type_arguments: ['0x1::aptos_coin::AptosCoin'], arguments: [owner] }
      : { function: '0x1::primary_fungible_store::balance', type_arguments: [FA_METADATA_TYPE], arguments: [owner, asset.address!] }
    const r = await this.rest.post<string[]>(`/view${q}`, body)
    return BigInt(r[0] ?? '0')
  }

  async getBalances(addresses: readonly string[], opts: { assetIds?: readonly string[] } = {}): Promise<Balance[]> {
    const owners = addresses.map(canonical)
    const assets = this.#resolveAssets(opts.assetIds)
    const block = await this.getFinalizedBlock()
    const rows = owners.flatMap((owner) => assets.map((asset) => ({ owner, asset })))
    return Promise.all(rows.map(async ({ owner, asset }): Promise<Balance> => ({
      networkId: this.network.id, assetId: asset.id, address: owner, decimals: asset.decimals, block,
      amount: await this.balance(asset, owner, block.number),
    })))
  }

  async readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata> {
    if (network.id !== this.network.id || asset.networkId !== this.network.id) throw new ConfigError(`Reader for "${this.network.id}" asked about "${asset.id}"`)
    if (asset.kind === 'native') return { decimals: asset.decimals }
    if (asset.kind !== 'aptos-fa') throw new ConfigError(`"${asset.id}" is not an Aptos fungible asset`)
    await this.ready()
    const view = (fn: string) => this.rest.post<Array<string | { vec: string[] }>>('/view', { function: `0x1::fungible_asset::${fn}`, type_arguments: [FA_METADATA_TYPE], arguments: [asset.address!] })
    const [dec, sym, sup] = await Promise.all([view('decimals'), view('symbol'), view('supply')])
    const supply = sup[0] && typeof sup[0] === 'object' ? sup[0].vec[0] : undefined
    return { decimals: Number(dec[0]), symbol: String(sym[0]), ...(supply !== undefined ? { totalSupply: BigInt(supply) } : {}) }
  }

  /**
   * Per-transfer scanning needs the indexer (GraphQL) API, which is a separate,
   * optional package per the spec. RPC-only mode states that rather than
   * returning an incomplete list.
   */
  async scanTransfers(p: ScanTransfersParams): Promise<ScanTransfersResult> {
    const assets = this.#resolveAssets(p.assetIds)
    const head = (await this.getFinalizedBlock()).number
    return { transfers: [], notCovered: assets.map((a) => a.id), scannedTo: head, reachedHead: true, nextCursor: `aptos1:${this.network.id}:${head + 1n}` }
  }

  #resolveAssets(assetIds: readonly string[] | undefined): Asset[] {
    if (assetIds === undefined) return this.#registry.assetsOf(this.network.id).filter((a) => this.#registry.isEnabled(a.id))
    return assetIds.map((id) => {
      if (!this.#registry.hasAsset(id)) throw new ConfigError(`"${id}" is not a registry asset; unlisted assets are never read`)
      const a = this.#registry.getAsset(id)
      if (a.networkId !== this.network.id) throw new ConfigError(`"${id}" is not on network "${this.network.id}"`)
      return a
    })
  }
}

function canonical(address: string): string {
  const r = getCodec('aptos').validateAddress(address)
  if (!r.ok) throw new ConfigError(`Invalid Aptos address: ${r.reason}`, 'ADDRESS_INVALID')
  return r.address
}

export interface AptosSweeperOptions {
  network: Network
  registry: Registry
  keyring: Dwp1Keyring
  treasury: string
  relayer?: AptosMessageSigner
  rest?: RestTransport
  apiKey?: string
  fetch?: typeof fetch
  pollMs?: number
  confirmTimeoutMs?: number
}

/**
 * Aptos sweeps: the user is the sender, the relayer is the fee payer, both sign.
 * A sponsored transaction consumes the SENDER's sequence number, not the fee
 * payer's, so there is no relayer nonce contention and sweeps parallelise freely.
 * Because the relayer pays, the user's whole APT balance is sweepable.
 */
export class AptosSweeper implements SweeperAdapter {
  readonly network: Network
  readonly reader: AptosReader
  readonly #registry: Registry
  readonly #keyring: Dwp1Keyring
  readonly #relayer: AptosMessageSigner
  readonly #treasury: string
  readonly #pollMs: number
  readonly #timeoutMs: number
  #signer: Promise<AptosSweepSigner> | undefined
  readonly #locks = new Map<string, Promise<unknown>>()

  constructor(o: AptosSweeperOptions) {
    if (o.network.family !== 'aptos') throw new ConfigError('AptosSweeper needs an Aptos network')
    this.network = o.network
    this.#registry = o.registry
    this.#keyring = o.keyring
    this.#relayer = o.relayer ?? keyringAptosRelayer(o.keyring)
    this.#treasury = o.treasury
    this.reader = new AptosReader(o.network, o.registry, { ...(o.rest ? { rest: o.rest } : {}), ...(o.apiKey ? { apiKey: o.apiKey } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) })
    this.#pollMs = o.pollMs ?? 1_000
    this.#timeoutMs = o.confirmTimeoutMs ?? 60_000
  }

  get relayerAddress(): string {
    return longAddr(this.#relayer.address)
  }

  get treasuryAddress(): string {
    return longAddr(this.#treasury)
  }

  async relayerBalance(): Promise<bigint> {
    return this.reader.balance(this.#registry.getAsset(this.network.nativeAssetId), this.relayerAddress)
  }

  /** Aptos is BFT: a committed transaction is final. */
  async waitForFinality(result: SweepResult): Promise<SweepResult> {
    return { ...result, finalized: true }
  }

  signer(): Promise<AptosSweepSigner> {
    this.#signer ??= (async () => new AptosSweepSigner(this.#keyring, this.#relayer, {
      treasury: this.#treasury,
      chainId: await this.reader.chainId(),
      metadata: this.#registry.assetsOf(this.network.id).filter((a) => a.kind === 'aptos-fa').map((a) => a.address!),
    }))().catch((e) => { this.#signer = undefined; throw e })
    return this.#signer
  }

  async estimateSweep(userId: string, assetId: string): Promise<SweepPlan> {
    return (await this.#prepare(userId, assetId)).plan
  }

  async sweep(userId: string, assetId: string, opts: SweepOptions = {}): Promise<SweepOutcome> {
    return this.#lock(userId, async () => {
      try {
        const p = await this.#prepare(userId, assetId)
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

  async #prepare(userId: string, assetId: string): Promise<{ plan: SweepPlan; payload?: SweepPayload; gas?: { max: bigint; price: bigint } }> {
    if (!this.#registry.hasAsset(assetId)) throw new ConfigError(`"${assetId}" is not a registry asset; only registry assets are swept`)
    const asset = this.#registry.getAsset(assetId)
    if (asset.networkId !== this.network.id) throw new ConfigError(`"${assetId}" is not on "${this.network.id}"`)
    if (!this.#registry.isEnabled(assetId)) throw new ConfigError(`"${assetId}" is disabled`)
    if (!asset.sweep.strategies.includes('aptosFeePayer')) throw new StrategyUnavailableError(`"${assetId}" has no aptosFeePayer strategy`)
    const signer = await this.signer()
    const user = signer.userAddress(userId)
    const base = { userId, networkId: this.network.id, assetId, strategy: 'aptosFeePayer' as const, from: user, to: signer.treasury }
    const empty = { amount: 0n, expectedArrival: 0n, txs: [], maxRelayerCostNative: 0n, maxUserFeeNative: 0n }

    const amount = await this.reader.balance(asset, user) // committed = final
    if (amount === 0n) return { plan: { ...base, ...empty, skip: 'zero-balance' } }
    if (amount < asset.sweep.minAmount) return { plan: { ...base, ...empty, skip: 'dust' } }

    const payload: SweepPayload = asset.kind === 'native'
      ? { kind: 'aptTransfer', to: signer.treasury, amount }
      : { kind: 'faTransfer', metadata: asset.address!, to: signer.treasury, amount }
    const price = BigInt((await this.reader.rest.get<{ gas_estimate: number }>('/estimate_gas_price')).gas_estimate)
    const used = await this.#simulate(userId, user, payload, price, signer)
    const max = (used * 15n) / 10n + 100n
    return {
      plan: {
        ...base, amount, expectedArrival: amount,
        txs: [{ family: 'aptos', sender: user, feePayer: this.relayerAddress, function: payload.kind === 'faTransfer' ? '0x1::primary_fungible_store::transfer' : '0x1::aptos_account::transfer', maxGasAmount: max, gasUnitPrice: price }],
        maxRelayerCostNative: max * price, maxUserFeeNative: 0n,
      },
      payload, gas: { max, price },
    }
  }

  async #execute(userId: string, p: { plan: SweepPlan; payload?: SweepPayload; gas?: { max: bigint; price: bigint } }): Promise<SweepResult> {
    const signer = await this.signer()
    const user = p.plan.from
    const raw = encodeRawTransaction({
      sender: user, sequenceNumber: await this.#sequence(user), payload: p.payload!,
      maxGasAmount: p.gas!.max, gasUnitPrice: p.gas!.price,
      expirationTimestampSecs: BigInt(Math.floor(Date.now() / 1000) + 120), chainId: await this.reader.chainId(),
    })
    const signed = await signer.sign(userId, raw)
    const { hash } = await this.reader.rest.postBytes<{ hash: string }>('/transactions', signed, BCS_SIGNED)
    const tx = await this.#wait(hash)
    if (!tx.success) throw new SweepExecutionError(`sweep ${hash} failed: ${tx.vm_status}`, { txHash: hash, retryable: true })

    // Arrival from the transaction's own Deposit events into the treasury's primary store.
    const asset = this.#registry.getAsset(p.plan.assetId)
    const metadata = asset.kind === 'native' ? APT_METADATA : longAddr(asset.address!)
    const store = primaryStoreAddress(signer.treasury, metadata)
    let arrived = 0n
    for (const e of tx.events ?? []) {
      if (e.type === '0x1::fungible_asset::Deposit' && longAddr(e.data.store!) === store) arrived += BigInt(e.data.amount!)
      if (e.type.startsWith('0x1::coin::CoinDeposit') && asset.kind === 'native' && longAddr(e.data.account ?? '0x0') === signer.treasury) arrived += BigInt(e.data.amount!)
    }
    return {
      userId, assetId: p.plan.assetId, strategy: 'aptosFeePayer',
      amountSwept: p.plan.amount, amountArrived: arrived,
      gasCostNative: BigInt(tx.gas_used ?? '0') * BigInt(tx.gas_unit_price ?? '0'),
      feePaidByUser: 0n,
      txHashes: [hash],
      sweepTxHash: hash,
      blockNumber: BigInt(tx.version ?? '0'),
      finalized: true, // BFT: committed is final
    }
  }

  /** Simulation needs the real public keys with invalid (all-zero) signatures. */
  async #simulate(userId: string, user: string, payload: SweepPayload, price: bigint, signer: AptosSweepSigner): Promise<bigint> {
    const t = {
      sender: user, sequenceNumber: await this.#sequence(user), payload, maxGasAmount: 20_000n, gasUnitPrice: price,
      expirationTimestampSecs: BigInt(Math.floor(Date.now() / 1000) + 120), chainId: await this.reader.chainId(),
    }
    signer.check(t, user) // refuse at plan time too, not only at signing
    const raw = encodeRawTransaction(t)
    const userPub = this.#keyring.withUserKey(userId, 'aptos', (k) => Uint8Array.from(k.publicKey))
    const zero = new Uint8Array(64)
    const sim = signedFeePayerTx(raw, { pub: userPub, sig: zero }, this.relayerAddress, { pub: this.#relayer.publicKey, sig: zero })
    const r = await this.reader.rest.postBytes<Array<{ success: boolean; vm_status: string; gas_used: string }>>('/transactions/simulate', sim, BCS_SIGNED)
    const s = r[0]
    if (!s?.success) throw new StrategyUnavailableError(`sweep would fail: ${s?.vm_status ?? 'no simulation result'}`)
    return BigInt(s.gas_used)
  }

  async #sequence(addr: string): Promise<bigint> {
    const a = await this.reader.rest.getOrNull<{ sequence_number: string }>(`/accounts/${addr}`)
    return BigInt(a?.sequence_number ?? '0') // never-used accounts start at 0; the fee payer can create them
  }

  async #wait(hash: string): Promise<UserTxn> {
    const until = Date.now() + this.#timeoutMs
    for (;;) {
      try {
        const t = await this.reader.rest.getOrNull<UserTxn>(`/transactions/by_hash/${hash}`)
        if (t && t.type !== 'pending_transaction') return t
      } catch (e) {
        if (!(e instanceof RpcError)) throw e
      }
      if (Date.now() > until) throw new SweepExecutionError(`sweep ${hash} not committed in time`, { txHash: hash, retryable: true })
      await new Promise((r) => setTimeout(r, this.#pollMs))
    }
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
