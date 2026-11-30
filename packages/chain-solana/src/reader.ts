import {
  ConfigError,
  RpcError,
  getCodec,
  type Asset,
  type Balance,
  type BlockRef,
  type ChainReader,
  type ChainReaderOptions,
  type Network,
  type OnChainAssetMetadata,
  type RawTransfer,
  type Registry,
  type ScanTransfersParams,
  type ScanTransfersResult,
  type VerifiedTransfer,
} from '@dex-wallet/core'
import { RpcTransport, type RpcCall } from '@dex-wallet/jsonrpc'
import { TOKEN_PROGRAMS, associatedTokenAddress } from './message.js'

export interface SolanaReaderOptions extends ChainReaderOptions {
  transport?: RpcTransport
  /** Max signatures fetched per address per getSignaturesForAddress call. */
  signaturePageSize?: number
}

export interface TokenAccount {
  pubkey: string
  amount: bigint
  program: string
}

interface Ctx<T> { context: { slot: number }; value: T }
interface ParsedTokenAccount {
  pubkey: string
  account: { owner: string; lamports: number; data: { parsed: { info: { mint: string; owner: string; tokenAmount: { amount: string } } } } }
}
interface SigInfo { signature: string; slot: number; err: unknown }
interface TokenBal { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }
interface ParsedTx {
  slot: number
  blockTime?: number | null
  meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[] } | null
  transaction: { message: { accountKeys: Array<{ pubkey: string } | string> } }
}

export const FINALIZED = { commitment: 'finalized' } as const
const CURSOR_PREFIX = 'sol1:'

/** Lamports arrive as JSON numbers; refuse silently-rounded values rather than return a wrong amount. */
export const lamports = (n: number): bigint => {
  if (!Number.isSafeInteger(n) || n < 0) throw new RpcError('lamport amount is not a safe integer')
  return BigInt(n)
}

const keyOf = (k: { pubkey: string } | string) => (typeof k === 'string' ? k : k.pubkey)

/**
 * RPC-only Solana read path. Reads at `finalized` commitment, persists
 * nothing, contacts only `network.rpc`.
 */
export class SolanaReader implements ChainReader {
  readonly family = 'solana' as const
  readonly network: Network
  readonly rpc: RpcTransport
  readonly #registry: Registry
  readonly #pageSize: number
  readonly #mintPrograms = new Map<string, Promise<string>>()
  #identity: Promise<void> | undefined

  constructor(network: Network, registry: Registry, opts: SolanaReaderOptions = {}) {
    if (network.family !== 'solana') throw new ConfigError(`SolanaReader given a ${network.family} network`)
    this.network = network
    this.#registry = registry
    this.rpc = opts.transport ?? new RpcTransport({ urls: network.rpc, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) })
    this.#pageSize = opts.signaturePageSize ?? 1000
  }

  /** Assert the genesis hash once: a devnet or wrong-cluster RPC must fail before any read is trusted. */
  ready(): Promise<void> {
    this.#identity ??= (async () => {
      const expected = this.network.chainIdentity
      if (!expected) throw new ConfigError(`Network "${this.network.id}" has no chainIdentity (genesis hash) to check against`)
      const actual = await this.rpc.request<string>('getGenesisHash')
      if (actual !== expected) {
        throw new ConfigError(`RPC for "${this.network.id}" has genesis ${actual}, registry expects ${expected}`, 'CHAIN_ID_MISMATCH')
      }
    })().catch((e) => {
      if (!(e instanceof ConfigError)) this.#identity = undefined
      throw e
    })
    return this.#identity
  }

  async getFinalizedBlock(): Promise<BlockRef> {
    await this.ready()
    const r = await this.rpc.request<Ctx<{ blockhash: string }>>('getLatestBlockhash', [FINALIZED])
    return { number: BigInt(r.context.slot), hash: r.value.blockhash }
  }

  /** The token program that owns a mint (Token or Token-2022). Read from chain, never assumed. */
  mintProgram(mint: string): Promise<string> {
    let p = this.#mintPrograms.get(mint)
    if (!p) {
      p = (async () => {
        await this.ready()
        const r = await this.rpc.request<Ctx<{ owner: string } | null>>('getAccountInfo', [mint, { encoding: 'base64', ...FINALIZED }])
        if (!r.value) throw new RpcError(`mint ${mint} does not exist on ${this.network.id}`)
        if (!TOKEN_PROGRAMS.has(r.value.owner)) throw new RpcError(`mint ${mint} is owned by ${r.value.owner}, not a token program`)
        return r.value.owner
      })().catch((e) => {
        this.#mintPrograms.delete(mint)
        throw e
      })
      this.#mintPrograms.set(mint, p)
    }
    return p
  }

  /** Every token account the owner holds for a mint (usually just the ATA), at a commitment. */
  async tokenAccounts(owner: string, mint: string, commitment: 'finalized' | 'confirmed' = 'finalized'): Promise<TokenAccount[]> {
    await this.ready()
    const r = await this.rpc.request<Ctx<ParsedTokenAccount[]>>('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment }])
    return r.value
      .filter((t) => t.account.data.parsed.info.mint === mint && t.account.data.parsed.info.owner === owner)
      .map((t) => ({ pubkey: t.pubkey, amount: BigInt(t.account.data.parsed.info.tokenAmount.amount), program: t.account.owner }))
  }

  async getBalances(addresses: readonly string[], opts: { assetIds?: readonly string[] } = {}): Promise<Balance[]> {
    const owners = addresses.map(canonical)
    const assets = this.#resolveAssets(opts.assetIds)
    if (owners.length === 0 || assets.length === 0) return []
    const block = await this.getFinalizedBlock()
    const plan: Array<{ owner: string; asset: Asset; call: RpcCall }> = []
    for (const owner of owners) {
      for (const asset of assets) {
        plan.push({
          owner, asset,
          call: asset.kind === 'native'
            ? { method: 'getBalance', params: [owner, FINALIZED] }
            : { method: 'getTokenAccountsByOwner', params: [owner, { mint: asset.address! }, { encoding: 'jsonParsed', ...FINALIZED }] },
        })
      }
    }
    const results = await this.rpc.batch(plan.map((p) => p.call))
    return plan.map((p, i): Balance => {
      const r = results[i]
      if (r instanceof RpcError) throw new RpcError(`balance of ${p.asset.id} for ${p.owner}: ${r.message}`, { retryable: r.retryable })
      const amount = p.asset.kind === 'native'
        ? lamports((r as Ctx<number>).value)
        : (r as Ctx<ParsedTokenAccount[]>).value
            .filter((t) => t.account.data.parsed.info.owner === p.owner)
            .reduce((s, t) => s + BigInt(t.account.data.parsed.info.tokenAmount.amount), 0n)
      return { networkId: this.network.id, assetId: p.asset.id, address: p.owner, amount, decimals: p.asset.decimals, block }
    })
  }

  async readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata> {
    if (network.id !== this.network.id || asset.networkId !== this.network.id) throw new ConfigError(`Reader for "${this.network.id}" asked about "${asset.id}"`)
    if (asset.kind === 'native') return { decimals: asset.decimals }
    if (asset.kind !== 'spl') throw new ConfigError(`"${asset.id}" is not an SPL asset`)
    await this.ready()
    const r = await this.rpc.request<Ctx<{ owner: string; data: { parsed: { type: string; info: { decimals: number; supply: string } } } } | null>>(
      'getAccountInfo', [asset.address!, { encoding: 'jsonParsed', ...FINALIZED }],
    )
    if (!r.value) throw new RpcError(`mint ${asset.address} does not exist on ${this.network.id}`)
    if (!TOKEN_PROGRAMS.has(r.value.owner)) throw new RpcError(`${asset.address} is not owned by a token program`)
    if (r.value.data.parsed.type !== 'mint') throw new RpcError(`${asset.address} is not a mint account`)
    return { decimals: r.value.data.parsed.info.decimals, totalSupply: BigInt(r.value.data.parsed.info.supply), ownerProgram: r.value.owner }
  }

  /**
   * Per-transfer detection from finalized transaction metadata. Unlike EVM in
   * RPC-only mode, native SOL is covered: pre/post balances record every
   * lamport delta. Only positive deltas at watched owners are reported.
   */
  async scanTransfers(p: ScanTransfersParams): Promise<ScanTransfersResult> {
    const owners = [...new Set(p.addresses.map(canonical))]
    const assets = this.#resolveAssets(p.assetIds)
    const cursor = p.sinceCursor !== undefined ? decodeCursor(p.sinceCursor, this.network.id) : {}
    if (p.sinceCursor === undefined && p.fromBlock === undefined) {
      throw new ConfigError('scanTransfers needs fromBlock or sinceCursor (refusing to scan full history implicitly)')
    }
    const final = await this.getFinalizedBlock()

    // Watched accounts: each owner's wallet (native) and its ATA per enabled mint.
    const watched: Array<{ account: string; owner: string }> = []
    const native = assets.find((a) => a.kind === 'native')
    for (const owner of owners) {
      if (native) watched.push({ account: owner, owner })
      for (const a of assets.filter((x) => x.kind === 'spl')) {
        watched.push({ account: associatedTokenAddress(owner, a.address!, await this.mintProgram(a.address!)), owner })
      }
    }

    // Collect finalized signatures newer than the cursor (or at/after fromBlock), oldest first.
    const sigs = new Map<string, SigInfo>()
    const newest: Record<string, string> = { ...cursor }
    for (const w of watched) {
      let before: string | undefined
      for (;;) {
        const page = await this.rpc.request<SigInfo[]>('getSignaturesForAddress', [w.account, {
          limit: this.#pageSize, ...FINALIZED, ...(before ? { before } : {}), ...(cursor[w.account] ? { until: cursor[w.account] } : {}),
        }])
        if (page.length && !before) newest[w.account] = page[0]!.signature
        let stop = page.length < this.#pageSize
        for (const s of page) {
          if (p.fromBlock !== undefined && BigInt(s.slot) < p.fromBlock) { stop = true; break }
          if (p.toBlock !== undefined && BigInt(s.slot) > p.toBlock) continue
          if (!s.err) sigs.set(s.signature, s)
        }
        if (stop || page.length === 0) break
        before = page[page.length - 1]!.signature
      }
    }

    const ownerSet = new Set(owners)
    const enabledMints = new Map(assets.filter((a) => a.kind === 'spl').map((a) => [a.address!, a]))
    const ordered = [...sigs.values()].sort((a, b) => a.slot - b.slot || (a.signature < b.signature ? -1 : 1))
    const transfers: RawTransfer[] = []
    for (const s of ordered) {
      const tx = await this.rpc.request<ParsedTx | null>('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, ...FINALIZED }])
      if (!tx?.meta || tx.meta.err) continue
      const keys = tx.transaction.message.accountKeys.map(keyOf)
      const base = { networkId: this.network.id, txHash: s.signature, blockNumber: BigInt(tx.slot), ...(tx.blockTime ? { timestamp: tx.blockTime } : {}) }

      if (native) {
        for (const [i, k] of keys.entries()) {
          if (!ownerSet.has(k)) continue
          const delta = BigInt(tx.meta.postBalances[i]!) - BigInt(tx.meta.preBalances[i]!)
          if (delta <= 0n) continue
          // The sender is the largest outflow — not the fee payer, whose only debit is the fee.
          let fromIdx = -1
          let worst = 0n
          tx.meta.preBalances.forEach((pre, j) => {
            const d = BigInt(tx.meta!.postBalances[j]!) - BigInt(pre)
            if (j !== i && d < worst) { worst = d; fromIdx = j }
          })
          transfers.push({ ...base, assetId: native.id, from: keys[fromIdx] ?? 'unknown', to: k, amount: delta, eventIndex: i })
        }
      }
      const pre = new Map((tx.meta.preTokenBalances ?? []).map((b) => [b.accountIndex, b]))
      for (const post of tx.meta.postTokenBalances ?? []) {
        const asset = enabledMints.get(post.mint)
        if (!asset || !post.owner || !ownerSet.has(post.owner)) continue // unlisted mints are never reported
        const delta = BigInt(post.uiTokenAmount.amount) - BigInt(pre.get(post.accountIndex)?.uiTokenAmount.amount ?? '0')
        if (delta <= 0n) continue
        const src = (tx.meta.preTokenBalances ?? []).find((b) => b.mint === post.mint && b.accountIndex !== post.accountIndex
          && BigInt(b.uiTokenAmount.amount) > BigInt((tx.meta!.postTokenBalances ?? []).find((x) => x.accountIndex === b.accountIndex)?.uiTokenAmount.amount ?? '0'))
        transfers.push({ ...base, assetId: asset.id, from: src?.owner ?? 'unknown', to: post.owner, amount: delta, eventIndex: post.accountIndex })
      }
      if (p.limit !== undefined && transfers.length >= p.limit) break
    }
    return {
      transfers,
      notCovered: [],
      scannedTo: final.number,
      reachedHead: true,
      nextCursor: encodeCursor(this.network.id, newest),
    }
  }

  /**
   * Re-read one inbound transfer (webhook hints are never trusted). With
   * eventIndex ≥ 0 it is the credited account's index; with a hint, the transfer
   * is located by recipient owner and asset. Amount and sender come from chain.
   */
  async verifyTransfer(signature: string, eventIndex: number, hint?: { to: string; assetId: string }): Promise<VerifiedTransfer | undefined> {
    await this.ready()
    const tx = await this.rpc.request<ParsedTx | null>('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }])
    if (!tx?.meta || tx.meta.err) return undefined
    const keys = tx.transaction.message.accountKeys.map(keyOf)
    const assetId = hint?.assetId
    const asset = assetId && this.#registry.hasAsset(assetId) ? this.#registry.getAsset(assetId) : undefined
    if (assetId && (!asset || asset.networkId !== this.network.id)) return undefined // never introduce assets
    let found: RawTransfer | undefined
    const base = { networkId: this.network.id, txHash: signature, blockNumber: BigInt(tx.slot), ...(tx.blockTime ? { timestamp: tx.blockTime } : {}) }
    if (!asset || asset.kind === 'native') {
      const native = this.#registry.getAsset(this.network.nativeAssetId)
      const i = eventIndex >= 0 ? eventIndex : hint ? keys.indexOf(hint.to) : -1
      if (i >= 0 && i < keys.length) {
        const delta = BigInt(tx.meta.postBalances[i]!) - BigInt(tx.meta.preBalances[i]!)
        if (delta > 0n && (!asset || asset.id === native.id)) {
          let fromIdx = -1, worst = 0n
          tx.meta.preBalances.forEach((pre, j) => { const d = BigInt(tx.meta!.postBalances[j]!) - BigInt(pre); if (j !== i && d < worst) { worst = d; fromIdx = j } })
          found = { ...base, assetId: native.id, from: keys[fromIdx] ?? 'unknown', to: keys[i]!, amount: delta, eventIndex: i }
        }
      }
    }
    if (!found && asset && asset.kind === 'spl') {
      const pre = new Map((tx.meta.preTokenBalances ?? []).map((b) => [b.accountIndex, b]))
      const post = (tx.meta.postTokenBalances ?? []).find((b) => b.mint === asset.address && (eventIndex >= 0 ? b.accountIndex === eventIndex : b.owner === hint?.to))
      if (post?.owner) {
        const delta = BigInt(post.uiTokenAmount.amount) - BigInt(pre.get(post.accountIndex)?.uiTokenAmount.amount ?? '0')
        const src = (tx.meta.preTokenBalances ?? []).find((b) => b.mint === asset.address && b.accountIndex !== post.accountIndex)
        if (delta > 0n) found = { ...base, assetId: asset.id, from: src?.owner ?? 'unknown', to: post.owner, amount: delta, eventIndex: post.accountIndex }
      }
    }
    if (!found) return undefined
    const st = await this.rpc.request<{ value: Array<{ confirmationStatus?: string } | null> }>('getSignatureStatuses', [[signature], { searchTransactionHistory: true }])
    return { transfer: found, finalized: st.value[0]?.confirmationStatus === 'finalized' }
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
  const r = getCodec('solana').validateAddress(address, { allowOffCurve: true })
  if (!r.ok) throw new ConfigError(`Invalid Solana address: ${r.reason}`, 'ADDRESS_INVALID')
  return r.address
}

const encodeCursor = (networkId: string, m: Record<string, string>) =>
  CURSOR_PREFIX + Buffer.from(JSON.stringify({ n: networkId, s: m })).toString('base64url')

function decodeCursor(c: string, networkId: string): Record<string, string> {
  if (!c.startsWith(CURSOR_PREFIX)) throw new ConfigError('Malformed scan cursor')
  let j: { n?: unknown; s?: unknown }
  try {
    j = JSON.parse(Buffer.from(c.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'))
  } catch {
    throw new ConfigError('Malformed scan cursor')
  }
  if (j.n !== networkId) throw new ConfigError(`Cursor belongs to "${String(j.n)}", not "${networkId}"`)
  if (!j.s || typeof j.s !== 'object') throw new ConfigError('Malformed scan cursor')
  return j.s as Record<string, string>
}
