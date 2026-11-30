import {
  ChainIdMismatchError,
  ConfigError,
  RpcError,
  getCodec,
  toChecksumAddress,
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
  type InboundTransfer,
  type ScanInboundParams,
  type VerifiedTransfer,
} from '@dex-wallet/core'
import { RpcTransport, fromHex, toHex, type RpcCall } from '@dex-wallet/jsonrpc'
import {
  SEL,
  TRANSFER_TOPIC,
  addressTopic,
  decodeString,
  decodeUint256,
  decodeUint8,
  encodeBalanceOf,
  topicToAddress,
} from './abi.js'

export interface EvmReaderOptions extends ChainReaderOptions {
  /** Supply a transport directly (tests, custom auth). Defaults to one built from `network.rpc`. */
  transport?: RpcTransport
  /** Initial eth_getLogs block span. Halved automatically when a provider refuses the range. */
  logBlockRange?: bigint
  /** Recipient addresses per eth_getLogs topic filter. */
  maxAddressesPerLogQuery?: number
  /** Upper bound on blocks fetched whole to find native-coin sweeps (they emit no logs). Default 10,000. */
  maxNativeScanBlocks?: bigint
}

interface RpcBlock {
  number: string
  hash: string
}

interface RpcLog {
  address: string
  topics: string[]
  data: string
  blockNumber: string
  blockHash: string
  transactionHash: string
  logIndex: string
  removed?: boolean
}

const CURSOR_PREFIX = 'evm1'
const RANGE_ERROR = /range|limit|too many|exceed|10000|query returned more|block range|response size/i

const evmCodec = () => getCodec('evm')

/**
 * RPC-only EVM read path. Everything is read at the network's finality block;
 * nothing is persisted; the only hosts contacted are `network.rpc`.
 */
export class EvmReader implements ChainReader {
  readonly family = 'evm' as const
  readonly network: Network
  readonly #registry: Registry
  readonly #rpc: RpcTransport
  readonly #initialRange: bigint
  readonly #addrChunk: number
  readonly #maxNativeBlocks: bigint
  /** Registry tokens on this network by lowercase contract address. Nothing else is ever read or reported. */
  readonly #tokens: ReadonlyMap<string, Asset>
  #chainCheck: Promise<void> | undefined

  constructor(network: Network, registry: Registry, opts: EvmReaderOptions = {}) {
    if (network.family !== 'evm') throw new ConfigError(`EvmReader given a ${network.family} network`)
    if (network.chainId === undefined) throw new ConfigError(`EVM network "${network.id}" has no chainId`)
    if (registry.getNetwork(network.id).chainId !== network.chainId) {
      throw new ConfigError(`Network "${network.id}" does not match the registry record`)
    }
    this.network = network
    this.#registry = registry
    this.#rpc =
      opts.transport ??
      new RpcTransport({
        urls: network.rpc,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      })
    this.#initialRange = opts.logBlockRange ?? 2_000n
    if (this.#initialRange < 1n) throw new ConfigError('logBlockRange must be ≥ 1')
    this.#addrChunk = opts.maxAddressesPerLogQuery ?? 100
    this.#maxNativeBlocks = opts.maxNativeScanBlocks ?? 10_000n
    const tokens = new Map<string, Asset>()
    for (const a of registry.assetsOf(network.id)) {
      if (a.kind === 'erc20') tokens.set(a.address!.toLowerCase(), a)
    }
    this.#tokens = tokens
  }

  /** Asserts eth_chainId once. A wrong RPC must fail before any read is trusted. */
  ready(): Promise<void> {
    this.#chainCheck ??= (async () => {
      const actual = Number(fromHex(await this.#rpc.request('eth_chainId')))
      if (actual !== this.network.chainId) throw new ChainIdMismatchError(this.network.id, this.network.chainId!, actual)
    })().catch((e) => {
      if (!(e instanceof ChainIdMismatchError)) this.#chainCheck = undefined // transient: allow retry
      throw e
    })
    return this.#chainCheck
  }

  // ---- finality ------------------------------------------------------------

  async getFinalizedBlock(): Promise<BlockRef> {
    await this.ready()
    const f = this.network.finality
    let tag: string
    if (f.mode === 'tag') {
      tag = f.tag
    } else if (f.mode === 'confirmations') {
      const head = fromHex(await this.#rpc.request('eth_blockNumber'))
      const target = head - BigInt(f.blocks)
      tag = toHex(target < 0n ? 0n : target)
    } else {
      throw new ConfigError(`Finality mode "${f.mode}" is not valid for EVM network "${this.network.id}"`)
    }
    const block = await this.#rpc.request<RpcBlock | null>('eth_getBlockByNumber', [tag, false])
    if (!block) throw new RpcError(`Node returned no "${tag}" block for ${this.network.id}; it may not support the tag`)
    return { number: fromHex(block.number), hash: block.hash }
  }

  // ---- balances --------------------------------------------------------------

  async getBalances(addresses: readonly string[], opts: { assetIds?: readonly string[] } = {}): Promise<Balance[]> {
    const owners = addresses.map(canonical)
    const assets = this.#resolveAssets(opts.assetIds)
    if (owners.length === 0 || assets.length === 0) return []
    const block = await this.getFinalizedBlock()
    const at = toHex(block.number)

    const plan: Array<{ owner: string; asset: Asset; call: RpcCall }> = []
    for (const owner of owners) {
      for (const asset of assets) {
        const call: RpcCall =
          asset.kind === 'native'
            ? { method: 'eth_getBalance', params: [owner, at] }
            : { method: 'eth_call', params: [{ to: asset.address!, data: encodeBalanceOf(owner) }, at] }
        plan.push({ owner, asset, call })
      }
    }
    const results = await this.#rpc.batch(plan.map((p) => p.call))
    return plan.map((p, i): Balance => {
      const r = results[i]
      // Incomplete balances would mislead the sweeper; fail the whole read.
      if (r instanceof RpcError) throw new RpcError(`balance of ${p.asset.id} for ${p.owner}: ${r.message}`, { retryable: r.retryable })
      const amount = p.asset.kind === 'native' ? fromHex(r) : decodeUint256(r as string)
      return { networkId: this.network.id, assetId: p.asset.id, address: p.owner, amount, decimals: p.asset.decimals, block }
    })
  }

  // ---- registry verification ---------------------------------------------------

  async readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata> {
    if (network.id !== this.network.id || asset.networkId !== this.network.id) {
      throw new ConfigError(`Reader for "${this.network.id}" asked about "${asset.id}"`)
    }
    if (asset.kind === 'native') return { decimals: asset.decimals }
    if (asset.kind !== 'erc20') throw new ConfigError(`"${asset.id}" has kind "${asset.kind}", not erc20`)
    await this.ready()
    const to = asset.address!
    const [code, dec, sym, supply] = await this.#rpc.batch([
      { method: 'eth_getCode', params: [to, 'latest'] },
      { method: 'eth_call', params: [{ to, data: SEL.decimals }, 'latest'] },
      { method: 'eth_call', params: [{ to, data: SEL.symbol }, 'latest'] },
      { method: 'eth_call', params: [{ to, data: SEL.totalSupply }, 'latest'] },
    ])
    if (code instanceof RpcError) throw code
    if (typeof code !== 'string' || code === '0x') throw new RpcError(`No contract deployed at ${to} on ${this.network.id}`)
    if (dec instanceof RpcError) throw dec
    const meta: OnChainAssetMetadata = { decimals: decodeUint8(dec as string) }
    if (!(sym instanceof RpcError)) {
      try {
        meta.symbol = decodeString(sym as string)
      } catch {
        /* non-standard symbol(): decimals and supply still verified */
      }
    }
    if (supply instanceof RpcError) throw supply
    meta.totalSupply = decodeUint256(supply as string)
    return meta
  }

  // ---- transfer scanning -----------------------------------------------------

  async scanTransfers(p: ScanTransfersParams): Promise<ScanTransfersResult> {
    const recipients = [...new Set(p.addresses.map(canonical))]
    const assets = this.#resolveAssets(p.assetIds)
    // RPC-only mode cannot see native transfers: contract-originated value moves emit no logs.
    const notCovered = assets.filter((a) => a.kind === 'native').map((a) => a.id)
    const tokens = assets.filter((a) => a.kind === 'erc20')

    let from: bigint
    if (p.sinceCursor !== undefined) from = this.#parseCursor(p.sinceCursor)
    else if (p.fromBlock !== undefined) from = p.fromBlock
    else throw new ConfigError('scanTransfers needs fromBlock or sinceCursor (refusing to scan from genesis implicitly)')
    if (from < 0n) throw new ConfigError('fromBlock must be ≥ 0')

    const final = await this.getFinalizedBlock()
    const to = p.toBlock !== undefined && p.toBlock < final.number ? p.toBlock : final.number
    const empty = (scannedTo: bigint): ScanTransfersResult => ({
      transfers: [], notCovered, scannedTo, reachedHead: true, nextCursor: this.#cursor(scannedTo + 1n),
    })
    if (from > to) return empty(from - 1n)
    if (tokens.length === 0 || recipients.length === 0) return empty(to)

    const tokenAddrs = tokens.map((t) => t.address!)
    const wanted = new Set(recipients.map((a) => a.toLowerCase()))
    const seen = new Set<string>()
    const transfers: RawTransfer[] = []
    let range = this.#initialRange
    let cursor = from
    let scannedTo = from - 1n

    while (cursor <= to) {
      const end = cursor + range - 1n < to ? cursor + range - 1n : to
      let logs: RpcLog[]
      try {
        logs = await this.#getLogs(cursor, end, tokenAddrs, recipients)
      } catch (e) {
        if (e instanceof RpcError && RANGE_ERROR.test(e.message) && range > 1n) {
          range = range / 2n
          continue
        }
        throw e
      }
      for (const log of logs) {
        const t = this.#decodeTransfer(log, wanted)
        if (!t) continue
        const key = `${t.txHash}:${t.eventIndex}`
        if (seen.has(key)) continue
        seen.add(key)
        transfers.push(t)
      }
      scannedTo = end
      cursor = end + 1n
      if (p.limit !== undefined && transfers.length >= p.limit) break
    }

    transfers.sort((a, b) => (a.blockNumber === b.blockNumber ? a.eventIndex - b.eventIndex : a.blockNumber < b.blockNumber ? -1 : 1))
    return { transfers, notCovered, scannedTo, reachedHead: scannedTo >= to, nextCursor: this.#cursor(scannedTo + 1n) }
  }

  /**
   * Transfers INTO the treasury from given senders, up to finality — what
   * reconcile uses to recover credits after a crash. Tokens come from Transfer
   * logs; native sweeps (plain value transfers, no logs) from a bounded scan of
   * whole blocks, with each candidate's receipt checked for success.
   */
  async scanInbound(p: ScanInboundParams): Promise<{ transfers: InboundTransfer[]; notCovered: string[]; scannedTo: bigint }> {
    const treasury = canonical(p.treasury)
    const senders = [...new Set(p.senders.map(canonical))]
    const assets = this.#resolveAssets(p.assetIds)
    const final = await this.getFinalizedBlock()
    const to = p.toBlock !== undefined && p.toBlock < final.number ? p.toBlock : final.number
    const out: InboundTransfer[] = []
    if (p.fromBlock > to || senders.length === 0) return { transfers: out, notCovered: [], scannedTo: to }
    const senderSet = new Set(senders.map((a) => a.toLowerCase()))

    const tokens = assets.filter((a) => a.kind === 'erc20')
    if (tokens.length) {
      const byAddr = new Map(tokens.map((t) => [t.address!.toLowerCase(), t]))
      for (let start = p.fromBlock; start <= to; start += this.#initialRange) {
        const end = start + this.#initialRange - 1n < to ? start + this.#initialRange - 1n : to
        for (let i = 0; i < senders.length; i += this.#addrChunk) {
          const logs = await this.#rpc.request<RpcLog[]>('eth_getLogs', [{
            fromBlock: toHex(start), toBlock: toHex(end), address: tokens.map((t) => t.address!),
            topics: [TRANSFER_TOPIC, senders.slice(i, i + this.#addrChunk).map(addressTopic), addressTopic(treasury)],
          }])
          for (const l of logs) {
            const asset = byAddr.get(l.address.toLowerCase())
            if (!asset || l.removed || l.topics.length !== 3 || l.data.length !== 66) continue
            out.push({ networkId: this.network.id, assetId: asset.id, from: topicToAddress(l.topics[1]!), amount: decodeUint256(l.data), txHash: l.transactionHash, blockNumber: fromHex(l.blockNumber) })
          }
        }
      }
    }

    const native = assets.find((a) => a.kind === 'native')
    const notCovered: string[] = []
    if (native) {
      if (to - p.fromBlock + 1n > this.#maxNativeBlocks) {
        notCovered.push(native.id) // too wide to fetch whole blocks; narrow the window or use an indexer
      } else {
        const candidates: Array<{ hash: string; from: string; value: bigint; block: bigint }> = []
        for (let b = p.fromBlock; b <= to; b += 50n) {
          const end = b + 49n < to ? b + 49n : to
          const calls = []
          for (let n = b; n <= end; n++) calls.push({ method: 'eth_getBlockByNumber', params: [toHex(n), true] })
          const blocks = await this.#rpc.batch(calls)
          for (const blk of blocks) {
            if (blk instanceof RpcError) throw blk
            const txs = (blk as { number: string; transactions: Array<{ hash: string; from: string; to: string | null; value: string }> }).transactions
            for (const t of txs) {
              if (t.to && t.to.toLowerCase() === treasury.toLowerCase() && senderSet.has(t.from.toLowerCase()) && fromHex(t.value) > 0n) {
                candidates.push({ hash: t.hash, from: toChecksumAddress(t.from.slice(2)), value: fromHex(t.value), block: fromHex((blk as { number: string }).number) })
              }
            }
          }
        }
        const receipts = await this.#rpc.batch(candidates.map((c) => ({ method: 'eth_getTransactionReceipt', params: [c.hash] })))
        candidates.forEach((c, i) => {
          const r = receipts[i] as { status?: string } | RpcError
          if (!(r instanceof RpcError) && r?.status === '0x1') {
            out.push({ networkId: this.network.id, assetId: native.id, from: c.from, amount: c.value, txHash: c.hash, blockNumber: c.block })
          }
        })
      }
    }
    out.sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))
    return { transfers: out, notCovered, scannedTo: to }
  }

  /**
   * Re-read one ERC-20 Transfer from its receipt. Only registry tokens count;
   * the amount, recipient and asset come from chain, whatever a webhook said.
   */
  async verifyTransfer(txHash: string, eventIndex: number): Promise<VerifiedTransfer | undefined> {
    await this.ready()
    const r = await this.#rpc.request<{ status: string; blockNumber: string; logs: RpcLog[] } | null>('eth_getTransactionReceipt', [txHash])
    if (!r || r.status !== '0x1') return undefined
    const log = r.logs.find((l) => Number(fromHex(l.logIndex)) === eventIndex)
    if (!log) return undefined
    const t = this.#decodeTransfer(log) // any recipient: the caller checks it is a deposit address
    if (!t) return undefined
    const final = await this.getFinalizedBlock()
    return { transfer: t, finalized: t.blockNumber <= final.number }
  }

  async #getLogs(fromBlock: bigint, toBlock: bigint, tokenAddrs: string[], recipients: string[]): Promise<RpcLog[]> {
    const calls: RpcCall[] = []
    for (let i = 0; i < recipients.length; i += this.#addrChunk) {
      const chunk = recipients.slice(i, i + this.#addrChunk).map(addressTopic)
      calls.push({
        method: 'eth_getLogs',
        params: [{ fromBlock: toHex(fromBlock), toBlock: toHex(toBlock), address: tokenAddrs, topics: [TRANSFER_TOPIC, null, chunk] }],
      })
    }
    const results = await this.#rpc.batch(calls)
    const out: RpcLog[] = []
    for (const r of results) {
      if (r instanceof RpcError) throw r
      if (!Array.isArray(r)) throw new RpcError('eth_getLogs returned a non-array')
      out.push(...(r as RpcLog[]))
    }
    return out
  }

  /** Strict: anything not a registry-token ERC-20 Transfer to a watched address is dropped. */
  #decodeTransfer(log: RpcLog, wanted?: ReadonlySet<string>): RawTransfer | undefined {
    if (log.removed) return undefined
    const asset = this.#tokens.get(log.address.toLowerCase())
    if (!asset) return undefined // poison / unlisted token: never acted on
    if (log.topics.length !== 3 || log.topics[0]!.toLowerCase() !== TRANSFER_TOPIC) return undefined // ERC-721 has 4 topics
    const to = topicToAddress(log.topics[2]!)
    if (wanted && !wanted.has(to.toLowerCase())) return undefined
    if (log.data.length !== 66) return undefined
    return {
      networkId: this.network.id,
      assetId: asset.id,
      from: topicToAddress(log.topics[1]!),
      to,
      amount: decodeUint256(log.data),
      txHash: log.transactionHash,
      eventIndex: Number(fromHex(log.logIndex)),
      blockNumber: fromHex(log.blockNumber),
      blockHash: log.blockHash,
    }
  }

  // ---- helpers ---------------------------------------------------------------

  /** Only registry assets on this network. Default: enabled ones. Explicit ids may name disabled assets (recovery). */
  #resolveAssets(assetIds: readonly string[] | undefined): Asset[] {
    if (assetIds === undefined) return this.#registry.assetsOf(this.network.id).filter((a) => this.#registry.isEnabled(a.id))
    return assetIds.map((id) => {
      if (!this.#registry.hasAsset(id)) throw new ConfigError(`"${id}" is not a registry asset; unlisted assets are never read`)
      const a = this.#registry.getAsset(id)
      if (a.networkId !== this.network.id) throw new ConfigError(`"${id}" is not on network "${this.network.id}"`)
      return a
    })
  }

  #cursor(nextBlock: bigint): string {
    return `${CURSOR_PREFIX}:${this.network.id}:${nextBlock}`
  }

  #parseCursor(c: string): bigint {
    const m = /^evm1:([a-z0-9-]+):(\d+)$/.exec(c)
    if (!m) throw new ConfigError('Malformed scan cursor')
    if (m[1] !== this.network.id) throw new ConfigError(`Cursor belongs to "${m[1]}", not "${this.network.id}"`)
    return BigInt(m[2]!)
  }
}

/** Validate at the boundary; return the EIP-55 form. */
function canonical(address: string): string {
  const r = evmCodec().validateAddress(address)
  if (!r.ok) throw new ConfigError(`Invalid EVM address: ${r.reason}`, 'ADDRESS_INVALID')
  return toChecksumAddress(r.address.slice(2))
}
