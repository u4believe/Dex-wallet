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
} from '@dex-wallet/core'
import { RestTransport, RpcTransport } from '@dex-wallet/jsonrpc'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { evmWordAddr, fromAddr21, hexAddr } from './tx.js'

export interface TronReaderOptions extends ChainReaderOptions {
  rest?: RestTransport
  /** Tron's eth-compatible JSON-RPC (`<base>/jsonrpc`), used only for log scanning. */
  jsonRpc?: RpcTransport
  /** TronGrid API key header, if used. Never logged. */
  apiKey?: string
  logBlockRange?: bigint
}

interface NodeBlock { blockID: string; block_header: { raw_data: { number?: number; timestamp?: number } } }
interface ConstantResult { constant_result?: string[]; result?: { result?: boolean; message?: string }; energy_used?: number; energy_penalty?: number }

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const SEL = { balanceOf: '70a08231', decimals: '313ce567', symbol: '95d89b41', totalSupply: '18160ddd' }

export const decodeUint = (hex: string | undefined): bigint => {
  if (!hex || hex.length < 64) throw new RpcError('TRC-20 call returned no data (not a contract, or it reverted)')
  return BigInt('0x' + hex.slice(0, 64))
}
function decodeString(hex: string): string {
  if (hex.length === 64) return new TextDecoder().decode(hexToBytes(hex)).replace(/\0+$/, '')
  const off = Number(BigInt('0x' + hex.slice(0, 64))) * 2
  const len = Number(BigInt('0x' + hex.slice(off, off + 64)))
  return new TextDecoder().decode(hexToBytes(hex.slice(off + 64, off + 64 + len * 2)))
}

/**
 * RPC-only Tron read path. "Finalized" is the solidity node's view: blocks
 * confirmed irreversible by 2/3+ of super representatives (19 blocks).
 */
export class TronReader implements ChainReader {
  readonly family = 'tron' as const
  readonly network: Network
  readonly rest: RestTransport
  readonly #registry: Registry
  readonly #jsonRpc: RpcTransport | undefined
  readonly #range: bigint
  #identity: Promise<void> | undefined

  constructor(network: Network, registry: Registry, opts: TronReaderOptions = {}) {
    if (network.family !== 'tron') throw new ConfigError(`TronReader given a ${network.family} network`)
    this.network = network
    this.#registry = registry
    const headers = opts.apiKey ? { 'TRON-PRO-API-KEY': opts.apiKey } : undefined
    this.rest = opts.rest ?? new RestTransport({ urls: network.rpc, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(headers ? { headers } : {}) })
    this.#jsonRpc = opts.jsonRpc
    this.#range = opts.logBlockRange ?? 2_000n
  }

  ready(): Promise<void> {
    this.#identity ??= (async () => {
      const expected = this.network.chainIdentity
      if (!expected) throw new ConfigError(`Network "${this.network.id}" has no chainIdentity (genesis block id)`)
      const g = await this.rest.post<NodeBlock>('/wallet/getblockbynum', { num: 0 })
      if (g.blockID !== expected) throw new ConfigError(`API for "${this.network.id}" has genesis ${g.blockID}, registry expects ${expected}`, 'CHAIN_ID_MISMATCH')
    })().catch((e) => {
      if (!(e instanceof ConfigError)) this.#identity = undefined
      throw e
    })
    return this.#identity
  }

  async getFinalizedBlock(): Promise<BlockRef> {
    await this.ready()
    const b = await this.rest.post<NodeBlock>('/walletsolidity/getnowblock')
    return { number: BigInt(b.block_header.raw_data.number ?? 0), hash: b.blockID }
  }

  async getHead(): Promise<{ number: bigint; blockId: string; timestamp: bigint }> {
    await this.ready()
    const b = await this.rest.post<NodeBlock>('/wallet/getnowblock')
    return { number: BigInt(b.block_header.raw_data.number ?? 0), blockId: b.blockID, timestamp: BigInt(b.block_header.raw_data.timestamp ?? 0) }
  }

  /** TRX balance (sun). `solid` = irreversible. Returns undefined when the account has never been activated. */
  async trxBalance(address: string, solid: boolean): Promise<{ balance: bigint; exists: boolean }> {
    await this.ready()
    const a = await this.rest.post<{ address?: string; balance?: number }>(solid ? '/walletsolidity/getaccount' : '/wallet/getaccount', { address, visible: true })
    return { balance: BigInt(a.balance ?? 0), exists: a.address !== undefined }
  }

  async trc20Balance(token: string, owner: string, solid: boolean): Promise<bigint> {
    const r = await this.#constant(token, owner, SEL.balanceOf + evmWordAddr(owner), solid)
    return decodeUint(r.constant_result?.[0])
  }

  async #constant(contract: string, owner: string, data: string, solid: boolean): Promise<ConstantResult> {
    await this.ready()
    const r = await this.rest.post<ConstantResult>(solid ? '/walletsolidity/triggerconstantcontract' : '/wallet/triggerconstantcontract', {
      owner_address: owner, contract_address: contract, data, visible: true,
    })
    if (r.result && r.result.result === false) throw new RpcError(`constant call to ${contract} failed`)
    return r
  }

  /** Energy a TRC-20 transfer from `owner` would consume right now (including the dynamic-energy penalty). */
  async estimateEnergy(token: string, owner: string, data: string): Promise<bigint> {
    const r = await this.#constant(token, owner, data.replace(/^0x/, ''), false)
    if (r.energy_used === undefined) throw new RpcError('node did not return energy_used')
    return BigInt(r.energy_used + (r.energy_penalty ?? 0))
  }

  async getBalances(addresses: readonly string[], opts: { assetIds?: readonly string[] } = {}): Promise<Balance[]> {
    const owners = addresses.map(canonical)
    const assets = this.#resolveAssets(opts.assetIds)
    if (!owners.length || !assets.length) return []
    const block = await this.getFinalizedBlock()
    const rows = owners.flatMap((owner) => assets.map((asset) => ({ owner, asset })))
    return Promise.all(rows.map(async ({ owner, asset }): Promise<Balance> => ({
      networkId: this.network.id, assetId: asset.id, address: owner, decimals: asset.decimals, block,
      amount: asset.kind === 'native' ? (await this.trxBalance(owner, true)).balance : await this.trc20Balance(asset.address!, owner, true),
    })))
  }

  async readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata> {
    if (network.id !== this.network.id || asset.networkId !== this.network.id) throw new ConfigError(`Reader for "${this.network.id}" asked about "${asset.id}"`)
    if (asset.kind === 'native') return { decimals: asset.decimals }
    if (asset.kind !== 'trc20') throw new ConfigError(`"${asset.id}" is not a TRC-20 asset`)
    const t = asset.address!
    const [dec, sym, sup] = await Promise.all([
      this.#constant(t, t, SEL.decimals, true), this.#constant(t, t, SEL.symbol, true), this.#constant(t, t, SEL.totalSupply, true),
    ])
    const meta: OnChainAssetMetadata = { decimals: Number(decodeUint(dec.constant_result?.[0])), totalSupply: decodeUint(sup.constant_result?.[0]) }
    const s = sym.constant_result?.[0]
    if (s) { try { meta.symbol = decodeString(s) } catch { /* non-standard symbol() */ } }
    return meta
  }

  /**
   * TRC-20 Transfer logs to watched addresses, up to the solidified block, via
   * Tron's eth-compatible eth_getLogs. Native TRX transfers emit no logs and
   * are reported in `notCovered`, as on EVM.
   */
  async scanTransfers(p: ScanTransfersParams): Promise<ScanTransfersResult> {
    const owners = [...new Set(p.addresses.map(canonical))]
    const assets = this.#resolveAssets(p.assetIds)
    const notCovered = assets.filter((a) => a.kind === 'native').map((a) => a.id)
    const tokens = assets.filter((a) => a.kind === 'trc20')
    let from: bigint
    if (p.sinceCursor !== undefined) {
      const m = /^tron1:([a-z0-9-]+):(\d+)$/.exec(p.sinceCursor)
      if (!m) throw new ConfigError('Malformed scan cursor')
      if (m[1] !== this.network.id) throw new ConfigError(`Cursor belongs to "${m[1]}", not "${this.network.id}"`)
      from = BigInt(m[2]!)
    } else if (p.fromBlock !== undefined) from = p.fromBlock
    else throw new ConfigError('scanTransfers needs fromBlock or sinceCursor')
    const final = (await this.getFinalizedBlock()).number
    const to = p.toBlock !== undefined && p.toBlock < final ? p.toBlock : final
    const cursor = (n: bigint) => `tron1:${this.network.id}:${n}`
    if (from > to || !tokens.length || !owners.length) {
      return { transfers: [], notCovered, scannedTo: from > to ? from - 1n : to, reachedHead: true, nextCursor: cursor(from > to ? from : to + 1n) }
    }
    const rpc = this.#jsonRpc ?? new RpcTransport({ urls: this.rest.baseUrls().map((u) => `${u}/jsonrpc`) })
    const byHex = new Map(tokens.map((t) => ['0x' + hexAddr(t.address!).slice(2), t]))
    const wanted = new Map(owners.map((o) => ['0x' + evmWordAddr(o), o]))
    const transfers: RawTransfer[] = []
    let start = from
    while (start <= to) {
      const end = start + this.#range - 1n < to ? start + this.#range - 1n : to
      const logs = await rpc.request<Array<{ address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; removed?: boolean }>>('eth_getLogs', [{
        fromBlock: '0x' + start.toString(16), toBlock: '0x' + end.toString(16),
        address: [...byHex.keys()], topics: [TRANSFER_TOPIC, null, [...wanted.keys()]],
      }])
      for (const l of logs) {
        const asset = byHex.get(l.address.toLowerCase())
        const owner = l.topics[2] ? wanted.get(l.topics[2].toLowerCase()) : undefined
        if (!asset || !owner || l.removed || l.topics.length !== 3) continue
        transfers.push({
          networkId: this.network.id, assetId: asset.id, to: owner,
          from: fromAddr21(hexToBytes('41' + l.topics[1]!.slice(-40))),
          amount: BigInt(l.data), txHash: l.transactionHash.replace(/^0x/, ''),
          eventIndex: Number(BigInt(l.logIndex)), blockNumber: BigInt(l.blockNumber),
        })
      }
      start = end + 1n
    }
    return { transfers, notCovered, scannedTo: to, reachedHead: true, nextCursor: cursor(to + 1n) }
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
  const r = getCodec('tron').validateAddress(address)
  if (!r.ok) throw new ConfigError(`Invalid Tron address: ${r.reason}`, 'ADDRESS_INVALID')
  return r.address
}
export { bytesToHex }
