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
  type RawTransfer,
  type SweepOutcome,
  type SweepPlan,
  type SweepResult,
  type SweepOptions,
  type SweeperAdapter,
} from '@dex-wallet/core'
import { RestTransport } from '@dex-wallet/jsonrpc'
import { SuiSweepSigner, keyringSuiRelayer, type SuiDigestSigner } from './signer.js'
import { GasCoinPool, type PoolCoin } from './pool.js'
import {
  addr, encodeTransactionData, longAddr, normalizeCoinType, parseStructTag, toBase64, transactionDigest, u64,
  type Argument, type CallArg, type Command, type ObjectRef,
} from './tx.js'

// ---------------------------------------------------------------------------
// GraphQL (public Sui fullnodes no longer serve JSON-RPC)
// ---------------------------------------------------------------------------

export class SuiGraphQL {
  constructor(readonly rest: RestTransport) {}
  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await this.rest.post<{ data?: T; errors?: Array<{ message: string }> }>('', { query, variables })
    if (r.errors?.length) throw new RpcError(`graphql: ${r.errors.map((e) => e.message).join('; ').slice(0, 400)}`)
    if (!r.data) throw new RpcError('graphql: empty response')
    return r.data
  }
}

interface CoinNode { address: string; version: number; digest: string; contents: { json: { balance: string } } }
interface Effects {
  digest: string
  status: 'SUCCESS' | 'FAILURE'
  executionError?: { message?: string } | null
  checkpoint?: { sequenceNumber: number } | null
  gasEffects: { gasObject: { address: string; version: number; digest: string }; gasSummary: { computationCost: number; storageCost: number; storageRebate: number; nonRefundableStorageFee: number } }
  balanceChanges?: { nodes: Array<{ owner: { address: string } | null; coinType: { repr: string }; amount: string }> }
}

const EFFECTS = `digest status executionError { message } checkpoint { sequenceNumber }
  gasEffects { gasObject { address version digest } gasSummary { computationCost storageCost storageRebate nonRefundableStorageFee } }
  balanceChanges(first: 50) { nodes { owner { address } coinType { repr } amount } }`

const coinObjectType = (t: string) => `0x2::coin::Coin<${t}>`

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

/**
 * Sui read path over GraphQL. Everything the indexer serves is checkpointed,
 * and checkpoints are final (no reorgs), so reads are final reads.
 * A balance is coin objects PLUS the address balance; sweeps take both.
 */
export class SuiReader implements ChainReader {
  readonly family = 'sui' as const
  readonly network: Network
  readonly gql: SuiGraphQL
  readonly #registry: Registry
  #identity: Promise<void> | undefined

  constructor(network: Network, registry: Registry, opts: ChainReaderOptions & { rest?: RestTransport } = {}) {
    if (network.family !== 'sui') throw new ConfigError(`SuiReader given a ${network.family} network`)
    this.network = network
    this.#registry = registry
    this.gql = new SuiGraphQL(opts.rest ?? new RestTransport({ urls: network.rpc, ...(opts.fetch ? { fetch: opts.fetch } : {}) }))
  }

  ready(): Promise<void> {
    this.#identity ??= (async () => {
      const expected = this.network.chainIdentity
      if (!expected) throw new ConfigError(`Network "${this.network.id}" has no chainIdentity`)
      const { chainIdentifier } = await this.gql.query<{ chainIdentifier: string }>('{ chainIdentifier }')
      if (chainIdentifier !== expected) throw new ConfigError(`API for "${this.network.id}" has chain ${chainIdentifier}, registry expects ${expected}`, 'CHAIN_ID_MISMATCH')
    })().catch((e) => { if (!(e instanceof ConfigError)) this.#identity = undefined; throw e })
    return this.#identity
  }

  async getFinalizedBlock(): Promise<BlockRef> {
    await this.ready()
    const { checkpoint } = await this.gql.query<{ checkpoint: { sequenceNumber: number; digest: string } }>('{ checkpoint { sequenceNumber digest } }')
    return { number: BigInt(checkpoint.sequenceNumber), hash: checkpoint.digest }
  }

  coinType(asset: Asset): string {
    if (!asset.address) throw new ConfigError(`"${asset.id}" has no coin type`)
    return normalizeCoinType(asset.address)
  }

  async balanceOf(owner: string, coinType: string): Promise<{ total: bigint; coin: bigint; address: bigint }> {
    await this.ready()
    const r = await this.gql.query<{ address: { balance: { totalBalance: string; coinBalance: string; addressBalance: string } | null } | null }>(
      'query($a: SuiAddress!, $t: String!) { address(address: $a) { balance(coinType: $t) { totalBalance coinBalance addressBalance } } }', { a: owner, t: coinType },
    )
    const b = r.address?.balance
    return { total: BigInt(b?.totalBalance ?? 0), coin: BigInt(b?.coinBalance ?? 0), address: BigInt(b?.addressBalance ?? 0) }
  }

  /** All Coin<T> objects the owner holds (paginated), up to `limit`. */
  async coins(owner: string, coinType: string, limit = 1_000): Promise<PoolCoin[]> {
    await this.ready()
    const out: PoolCoin[] = []
    let after: string | null = null
    for (;;) {
      const r: { address: { objects: { nodes: CoinNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null } = await this.gql.query(
        `query($a: SuiAddress!, $t: String!, $after: String) { address(address: $a) { objects(filter: { type: $t }, first: 50, after: $after) {
          nodes { address version digest contents { json } } pageInfo { hasNextPage endCursor } } } }`,
        { a: owner, t: coinObjectType(coinType), after },
      )
      const page = r.address?.objects
      for (const n of page?.nodes ?? []) {
        out.push({ ref: { objectId: longAddr(n.address), version: BigInt(n.version), digest: n.digest }, balance: BigInt(n.contents.json.balance) })
        if (out.length >= limit) return out
      }
      if (!page?.pageInfo.hasNextPage) return out
      after = page.pageInfo.endCursor
    }
  }

  async getBalances(addresses: readonly string[], opts: { assetIds?: readonly string[] } = {}): Promise<Balance[]> {
    const owners = addresses.map(canonical)
    const assets = this.#resolveAssets(opts.assetIds)
    const block = await this.getFinalizedBlock()
    const rows = owners.flatMap((owner) => assets.map((asset) => ({ owner, asset })))
    return Promise.all(rows.map(async ({ owner, asset }): Promise<Balance> => ({
      networkId: this.network.id, assetId: asset.id, address: owner, decimals: asset.decimals, block,
      amount: (await this.balanceOf(owner, this.coinType(asset))).total,
    })))
  }

  async readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata> {
    if (network.id !== this.network.id || asset.networkId !== this.network.id) throw new ConfigError(`Reader for "${this.network.id}" asked about "${asset.id}"`)
    await this.ready()
    const r = await this.gql.query<{ coinMetadata: { decimals: number; symbol: string; supply: string | null } | null }>(
      'query($t: String!) { coinMetadata(coinType: $t) { decimals symbol supply } }', { t: this.coinType(asset) },
    )
    if (!r.coinMetadata) throw new RpcError(`no coin metadata for ${asset.id}`)
    const m = r.coinMetadata
    return { decimals: m.decimals, symbol: m.symbol, ...(m.supply != null && asset.kind !== 'native' ? { totalSupply: BigInt(m.supply) } : {}) }
  }

  /**
   * Per-transfer detection from GraphQL: transactions affecting each watched
   * address since the cursor's checkpoint, with their balance changes. Every
   * checkpointed transaction is final. Positive changes at a watched owner for a
   * registry coin type are deposits; the sender is the transaction's sender.
   */
  async scanTransfers(p: ScanTransfersParams): Promise<ScanTransfersResult> {
    const assets = this.#resolveAssets(p.assetIds)
    const byType = new Map(assets.map((a) => [this.coinType(a), a]))
    const owners = new Set(p.addresses.map((a) => longAddr(canonical(a))))
    const final = await this.getFinalizedBlock()
    let from: bigint
    if (p.sinceCursor !== undefined) {
      const m = /^sui1:([a-z0-9-]+):(\d+)$/.exec(p.sinceCursor)
      if (!m || m[1] !== this.network.id) throw new ConfigError('Malformed or foreign scan cursor')
      from = BigInt(m[2]!)
    } else if (p.fromBlock !== undefined) from = p.fromBlock
    else throw new ConfigError('scanTransfers needs fromBlock or sinceCursor')
    const to = p.toBlock !== undefined && p.toBlock < final.number ? p.toBlock : final.number
    const transfers: RawTransfer[] = []
    const seen = new Set<string>()
    for (const owner of owners) {
      let after: string | null = null
      for (;;) {
        const r: { transactions: { nodes: Array<{ digest: string; sender: { address: string } | null; effects: { checkpoint: { sequenceNumber: number } | null; timestamp: string | null; balanceChanges: { nodes: Array<{ owner: { address: string } | null; coinType: { repr: string }; amount: string }> } } }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.gql.query(
          `query($a: SuiAddress!, $from: UInt53, $to: UInt53, $after: String) {
            transactions(first: 50, after: $after, filter: { affectedAddress: $a, afterCheckpoint: $from, beforeCheckpoint: $to }) {
              nodes { digest sender { address } effects { checkpoint { sequenceNumber } timestamp balanceChanges(first: 50) { nodes { owner { address } coinType { repr } amount } } } }
              pageInfo { hasNextPage endCursor } } }`,
          { a: owner, from: Number(from > 0n ? from - 1n : 0n), to: Number(to + 1n), after },
        )
        for (const tx of r.transactions.nodes) {
          const cp = tx.effects.checkpoint
          if (!cp) continue
          tx.effects.balanceChanges.nodes.forEach((bc, i) => {
            if (!bc.owner || longAddr(bc.owner.address) !== owner) return
            const asset = byType.get(normalizeCoinType(bc.coinType.repr))
            const amount = BigInt(bc.amount)
            if (!asset || amount <= 0n) return // registry assets only; inbound only
            const key = `${tx.digest}:${i}`
            if (seen.has(key)) return
            seen.add(key)
            transfers.push({
              networkId: this.network.id, assetId: asset.id, from: tx.sender ? longAddr(tx.sender.address) : 'unknown', to: owner,
              amount, txHash: tx.digest, eventIndex: i, blockNumber: BigInt(cp.sequenceNumber),
              ...(tx.effects.timestamp ? { timestamp: Math.floor(Date.parse(tx.effects.timestamp) / 1000) } : {}),
            })
          })
        }
        if (!r.transactions.pageInfo.hasNextPage) break
        after = r.transactions.pageInfo.endCursor
      }
    }
    transfers.sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.eventIndex - b.eventIndex))
    return { transfers, notCovered: [], scannedTo: to, reachedHead: true, nextCursor: `sui1:${this.network.id}:${to + 1n}` }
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
  const r = getCodec('sui').validateAddress(address)
  if (!r.ok) throw new ConfigError(`Invalid Sui address: ${r.reason}`, 'ADDRESS_INVALID')
  return r.address
}

// ---------------------------------------------------------------------------
// Sweeper
// ---------------------------------------------------------------------------

export interface SuiSweeperOptions {
  network: Network
  registry: Registry
  keyring: Dwp1Keyring
  treasury: string
  relayer?: SuiDigestSigner
  rest?: RestTransport
  fetch?: typeof fetch
  /** Gas coins kept in the pool = max concurrent sweeps. Default 8. */
  poolSize?: number
  /** MIST per pool coin when splitting. Default 0.5 SUI. */
  poolCoinBalance?: bigint
  /** Coin objects merged per sweep; the rest go next run. Default 1000. */
  maxCoinsPerSweep?: number
}

const MERGE_CHUNK = 500 // matches the Sui SDK's own batching

interface Prepared {
  plan: SweepPlan
  build?: { user: string; inputs: CallArg[]; commands: Command[]; price: bigint }
}

/**
 * Sui sweeps. The relayer supplies GasData (its own coin, itself as owner), the
 * user signs as sender, the relayer signs the same bytes as sponsor. Because
 * the sponsor pays, the user's full SUI balance is transferable. Concurrent
 * sweeps lease distinct gas coins from a pool so the relayer never equivocates.
 */
export class SuiSweeper implements SweeperAdapter {
  readonly network: Network
  readonly reader: SuiReader
  readonly signer: SuiSweepSigner
  readonly #registry: Registry
  readonly #poolSize: number
  readonly #poolCoin: bigint
  readonly #maxCoins: number
  #pool: Promise<GasCoinPool> | undefined
  readonly #locks = new Map<string, Promise<unknown>>()

  constructor(o: SuiSweeperOptions) {
    if (o.network.family !== 'sui') throw new ConfigError('SuiSweeper needs a Sui network')
    this.network = o.network
    this.#registry = o.registry
    this.reader = new SuiReader(o.network, o.registry, { ...(o.rest ? { rest: o.rest } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) })
    const coinTypes = o.registry.assetsOf(o.network.id).filter((a) => a.address).map((a) => normalizeCoinType(a.address!))
    this.signer = new SuiSweepSigner(o.keyring, o.relayer ?? keyringSuiRelayer(o.keyring), { treasury: o.treasury, coinTypes })
    this.#poolSize = o.poolSize ?? 8
    this.#poolCoin = o.poolCoinBalance ?? 500_000_000n
    this.#maxCoins = o.maxCoinsPerSweep ?? 1_000
  }

  /** Load the relayer's SUI coins into the pool, splitting one if there are too few. */
  pool(): Promise<GasCoinPool> {
    this.#pool ??= (async () => {
      const relayer = this.signer.relayerAddress
      const SUI = normalizeCoinType('0x2::sui::SUI')
      let coins = (await this.reader.coins(relayer, SUI, 200)).filter((c) => c.balance >= this.#poolCoin / 2n)
      if (coins.length < this.#poolSize) {
        const biggest = [...coins].sort((a, b) => (a.balance > b.balance ? -1 : 1))[0]
        const need = BigInt(this.#poolSize - coins.length)
        if (!biggest || biggest.balance < need * this.#poolCoin + 50_000_000n) {
          throw new StrategyUnavailableError(`relayer ${relayer} needs ~${(need * this.#poolCoin) / 1_000_000_000n + 1n} SUI to fill a ${this.#poolSize}-coin gas pool`)
        }
        // Take the split coin's new version and the created coins from the split's own effects.
        // Re-listing owned objects right after a transaction can return stale versions.
        const produced = await this.#splitForPool(biggest, Number(need))
        coins = [...coins.filter((c) => c.ref.objectId !== biggest.ref.objectId), ...produced]
      }
      return new GasCoinPool(coins.slice(0, Math.max(this.#poolSize, coins.length)))
    })().catch((e) => { this.#pool = undefined; throw e })
    return this.#pool
  }

  get relayerAddress(): string {
    return this.signer.relayerAddress
  }

  get treasuryAddress(): string {
    return this.signer.treasury
  }

  async relayerBalance(): Promise<bigint> {
    return (await this.reader.balanceOf(this.signer.relayerAddress, normalizeCoinType('0x2::sui::SUI'))).total
  }

  /** Checkpointed = final on Sui (no reorgs). */
  async waitForFinality(result: SweepResult): Promise<SweepResult> {
    if (result.finalized) return result
    await this.#waitIndexed(result.txHashes[result.txHashes.length - 1]!)
    return { ...result, finalized: true }
  }

  async estimateSweep(userId: string, assetId: string): Promise<SweepPlan> {
    const p = await this.#prepare(userId, assetId)
    return p.plan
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

  // ---- planning ------------------------------------------------------------------

  async #prepare(userId: string, assetId: string): Promise<Prepared> {
    if (!this.#registry.hasAsset(assetId)) throw new ConfigError(`"${assetId}" is not a registry asset; only registry assets are swept`)
    const asset = this.#registry.getAsset(assetId)
    if (asset.networkId !== this.network.id) throw new ConfigError(`"${assetId}" is not on "${this.network.id}"`)
    if (!this.#registry.isEnabled(assetId)) throw new ConfigError(`"${assetId}" is disabled`)
    if (!asset.sweep.strategies.includes('suiSponsored')) throw new StrategyUnavailableError(`"${assetId}" has no suiSponsored strategy`)
    const user = this.signer.userAddress(userId)
    const coinType = this.reader.coinType(asset)
    const base = { userId, networkId: this.network.id, assetId, strategy: 'suiSponsored' as const, from: user, to: this.signer.treasury }
    const empty = { amount: 0n, expectedArrival: 0n, txs: [], maxRelayerCostNative: 0n, maxUserFeeNative: 0n }

    const [coins, bal] = await Promise.all([this.reader.coins(user, coinType, this.#maxCoins), this.reader.balanceOf(user, coinType)])
    const coinTotal = coins.reduce((s, c) => s + c.balance, 0n)
    const fromAddressBalance = bal.address
    const amount = coinTotal + fromAddressBalance
    if (amount === 0n) return { plan: { ...base, ...empty, skip: 'zero-balance' } }
    if (amount < asset.sweep.minAmount) return { plan: { ...base, ...empty, skip: 'dust' } }

    // inputs: [...coins, (withdrawal), treasury]
    const inputs: CallArg[] = coins.map((c) => ({ ImmOrOwned: c.ref }))
    const commands: Command[] = []
    const sources: Argument[] = coins.map((_, i) => ({ Input: i }))
    if (fromAddressBalance > 0n) {
      inputs.push({ FundsWithdrawal: { max: fromAddressBalance, coinType: parseStructTag(coinType) } })
      commands.push({ MoveCall: { package: '0x2', module: 'coin', function: 'redeem_funds', typeArguments: [parseStructTag(coinType)], arguments: [{ Input: inputs.length - 1 }] } })
      sources.push({ Result: 0 })
    }
    inputs.push({ Pure: addr(this.signer.treasury) })
    const treasuryArg: Argument = { Input: inputs.length - 1 }
    const [head, ...rest] = sources
    for (let i = 0; i < rest.length; i += MERGE_CHUNK) commands.push({ MergeCoins: { destination: head!, sources: rest.slice(i, i + MERGE_CHUNK) } })
    commands.push({ TransferObjects: { objects: [head!], address: treasuryArg } })

    const { epoch } = await this.reader.gql.query<{ epoch: { referenceGasPrice: string } }>('{ epoch { referenceGasPrice } }')
    const price = BigInt(epoch.referenceGasPrice)
    const description = { inputCoins: coins.length, commands: commands.map((c) => Object.keys(c)[0]!) }
    return {
      plan: {
        ...base, amount, expectedArrival: amount,
        txs: [{ family: 'sui' as const, sender: user, gasOwner: this.signer.relayerAddress, commands: description.commands, inputCoins: description.inputCoins, gasBudget: 0n, gasPrice: price }],
        maxRelayerCostNative: 0n, maxUserFeeNative: 0n,
      },
      build: { user, inputs, commands, price },
    }
  }

  // ---- execution -----------------------------------------------------------------

  async #execute(userId: string, p: Prepared): Promise<SweepResult> {
    const { user, inputs, commands, price } = p.build!
    const pool = await this.pool()
    const lease = await pool.lease(50_000_000n)
    let settled = false
    try {
      const tx = (budget: bigint) => encodeTransactionData({
        sender: user, inputs, commands, gas: { payment: [lease.ref], owner: this.signer.relayerAddress, price, budget },
      })
      // Size the budget from a simulation, then sign exactly what will execute.
      const sim = await this.reader.gql.query<{ simulateTransaction: { effects: Effects | null } }>(
        `query($tx: JSON!) { simulateTransaction(transaction: $tx) { effects { ${EFFECTS} } } }`, { tx: { bcs: { value: toBase64(tx(lease.balance < 200_000_000n ? lease.balance : 200_000_000n)) } } },
      )
      const se = sim.simulateTransaction.effects
      if (!se || se.status !== 'SUCCESS') throw new StrategyUnavailableError(`sweep would fail (gas coin ${lease.ref.objectId}@${lease.ref.version}): ${se?.executionError?.message ?? 'simulation failed'}`)
      const g = se.gasEffects.gasSummary
      const budget = ((BigInt(g.computationCost) + BigInt(g.storageCost)) * 13n) / 10n + 2_000_000n
      const bytes = tx(budget)
      const [userSig, sponsorSig] = await this.signer.signSweep(userId, bytes, [lease.ref])

      let effects: Effects | undefined
      for (let attempt = 0; attempt < 3 && !effects; attempt++) {
        try {
          // Re-submitting the SAME signed bytes is safe; signing different bytes over this coin would equivocate.
          const r = await this.reader.gql.query<{ executeTransaction: { effects: Effects | null } }>(
            `mutation($tx: Base64!, $sigs: [Base64!]!) { executeTransaction(transactionDataBcs: $tx, signatures: $sigs) { effects { ${EFFECTS} } } }`,
            { tx: toBase64(bytes), sigs: [userSig, sponsorSig] },
          )
          effects = r.executeTransaction.effects ?? undefined
        } catch (e) {
          if (!(e instanceof RpcError) || attempt === 2) { pool.quarantine(lease.ref.objectId); throw e }
        }
      }
      if (!effects) { pool.quarantine(lease.ref.objectId); throw new SweepExecutionError('sweep returned no effects', { txHash: transactionDigest(bytes), retryable: true }) }

      // The gas coin's new version — whether the sweep succeeded or failed, the coin moved on.
      // Release it only once the transaction is checkpointed: before that, the node a waiting sweep
      // simulates against may not know the new version yet ("object not found at version N").
      await this.#waitIndexed(effects.digest)
      const ge = effects.gasEffects
      const spent = BigInt(ge.gasSummary.computationCost) + BigInt(ge.gasSummary.storageCost) - BigInt(ge.gasSummary.storageRebate)
      pool.release(lease.ref.objectId, { ref: { objectId: longAddr(ge.gasObject.address), version: BigInt(ge.gasObject.version), digest: ge.gasObject.digest }, balance: lease.balance - spent })
      settled = true
      if (effects.status !== 'SUCCESS') throw new SweepExecutionError(`sweep ${effects.digest} failed: ${effects.executionError?.message ?? ''}`, { txHash: effects.digest })

      const coinType = this.reader.coinType(this.#registry.getAsset(p.plan.assetId))
      const arrived = (effects.balanceChanges?.nodes ?? [])
        .filter((b) => b.owner && longAddr(b.owner.address) === this.signer.treasury && normalizeCoinType(b.coinType.repr) === coinType)
        .reduce((s, b) => s + BigInt(b.amount), 0n)
      return {
        userId, assetId: p.plan.assetId, strategy: 'suiSponsored',
        amountSwept: p.plan.amount, amountArrived: arrived,
        gasCostNative: spent, // may be negative: merging deletes coins and their storage rebate goes to the sponsor
        feePaidByUser: 0n,
        txHashes: [effects.digest],
        sweepTxHash: effects.digest,
        blockNumber: BigInt(effects.checkpoint?.sequenceNumber ?? 0),
        finalized: effects.checkpoint != null,
      }
    } finally {
      if (!settled && !pool.isQuarantined(lease.ref.objectId)) pool.release(lease.ref.objectId, lease) // nothing was submitted
    }
  }

  async #splitForPool(coin: PoolCoin, n: number): Promise<PoolCoin[]> {
    const r = this.signer.relayerAddress
    const amounts: CallArg[] = Array.from({ length: n }, () => ({ Pure: u64(this.#poolCoin) }))
    const inputs: CallArg[] = [...amounts, { Pure: addr(r) }]
    const commands: Command[] = [
      { SplitCoins: { coin: { GasCoin: true }, amounts: amounts.map((_, i) => ({ Input: i })) } },
      { TransferObjects: { objects: amounts.map((_, i) => ({ NestedResult: [0, i] as [number, number] })), address: { Input: n } } },
    ]
    const { epoch } = await this.reader.gql.query<{ epoch: { referenceGasPrice: string } }>('{ epoch { referenceGasPrice } }')
    const bytes = encodeTransactionData({ sender: r, inputs, commands, gas: { payment: [coin.ref], owner: r, price: BigInt(epoch.referenceGasPrice), budget: 50_000_000n } })
    const sig = await this.signer.signPoolSplit(bytes)
    const res = await this.reader.gql.query<{ executeTransaction: { effects: Effects | null } }>(
      `mutation($tx: Base64!, $sigs: [Base64!]!) { executeTransaction(transactionDataBcs: $tx, signatures: $sigs) { effects { ${EFFECTS} } } }`,
      { tx: toBase64(bytes), sigs: [sig] },
    )
    const fx = res.executeTransaction.effects
    if (fx?.status !== 'SUCCESS') throw new SweepExecutionError(`gas pool split failed: ${fx?.executionError?.message ?? ''}`)
    await this.#waitIndexed(fx.digest)
    const gas = fx.gasEffects
    const spent = BigInt(gas.gasSummary.computationCost) + BigInt(gas.gasSummary.storageCost) - BigInt(gas.gasSummary.storageRebate)
    const out: PoolCoin[] = [{
      ref: { objectId: longAddr(gas.gasObject.address), version: BigInt(gas.gasObject.version), digest: gas.gasObject.digest },
      balance: coin.balance - spent - BigInt(n) * this.#poolCoin,
    }]
    const created = await this.reader.gql.query<{ transactionEffects: { objectChanges: { nodes: Array<{ idCreated: boolean; outputState: { address: string; version: number; digest: string; asMoveObject: { contents: { json: { balance?: string } } } | null } | null }> } } }>(
      'query($d: String!) { transactionEffects(digest: $d) { objectChanges(first: 50) { nodes { idCreated outputState { address version digest asMoveObject { contents { json } } } } } } }', { d: fx.digest },
    )
    for (const n of created.transactionEffects.objectChanges.nodes) {
      const o = n.outputState
      if (!n.idCreated || !o) continue
      out.push({ ref: { objectId: longAddr(o.address), version: BigInt(o.version), digest: o.digest }, balance: BigInt(o.asMoveObject?.contents.json.balance ?? this.#poolCoin) })
    }
    if (out.length !== n + 1) throw new SweepExecutionError(`gas pool split produced ${out.length - 1} coins, expected ${n}`)
    return out
  }

  /** GraphQL reads lag execution by the indexer; wait until it has the transaction. */
  async #waitIndexed(digest: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
      const r = await this.reader.gql.query<{ transactionEffects: { checkpoint: { sequenceNumber: number } | null } | null }>(
        'query($d: String!) { transactionEffects(digest: $d) { checkpoint { sequenceNumber } } }', { d: digest },
      ).catch(() => ({ transactionEffects: null }))
      if (r.transactionEffects?.checkpoint) return
      await new Promise((res) => setTimeout(res, 500))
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

export type { ObjectRef }
