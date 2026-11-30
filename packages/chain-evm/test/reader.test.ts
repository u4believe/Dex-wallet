import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, getAddress, parseEther, parseUnits } from 'ethers'
import {
  ChainIdMismatchError,
  ConfigError,
  Dwp1Keyring,
  Registry,
  RegistryVerificationError,
  RpcError,
  verifyRegistry,
  type Asset,
} from '@dex-wallet/core'
import { EvmReader, RpcTransport, evmAdapter } from '../src/index.js'
import { deploy, installCode, installToken, startAnvil, type Anvil } from './anvil.js'

// NEVER FUND: public test mnemonic.
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const alice = kr.deriveAddress('user-alice', 'evm')
const bob = kr.deriveAddress('user-bob', 'evm')

const builtin = Registry.builtin()
const BASE_USDC = builtin.getAsset('base:USDC').address!
const BSC_USDT = builtin.getAsset('bsc:USDT').address!
const ETH_USDT = builtin.getAsset('ethereum:USDT').address!

let base: Anvil, bsc: Anvil, eth: Anvil
let usdc: Contract, usdt: Contract
let registry: Registry
let extraAssets: { nft: string; mkr: string; poison: string }
const reader = (networkId: string, opts: ConstructorParameters<typeof EvmReader>[2] = {}) =>
  new EvmReader(registry.getNetwork(networkId), registry, opts)

beforeAll(async () => {
  ;[base, bsc, eth] = await Promise.all([startAnvil(8453), startAnvil(56), startAnvil(1)])
  usdc = await installToken(base, BASE_USDC, 'USDC', 6)
  usdt = await installToken(bsc, BSC_USDT, 'USDT', 18)
  // ethereum:USDT deliberately installed with the WRONG decimals (registry says 6).
  const ethUsdt = await installToken(eth, ETH_USDT, 'USDT', 18)
  await (await ethUsdt.getFunction('mint')(bob, 1n)).wait()
  const nft = await deploy(base, 'NftLike')
  const mkr = await deploy(base, 'Bytes32Symbol')
  const poison = await deploy(base, 'PoisonToken')
  extraAssets = { nft: getAddress(await nft.getAddress()), mkr: getAddress(await mkr.getAddress()), poison: getAddress(await poison.getAddress()) }

  const testAsset = (symbol: string, address: string, decimals: number): Asset => ({
    id: `base:${symbol}`, symbol, networkId: 'base', kind: 'erc20', address, decimals, issuance: 'native',
    sweep: { strategies: ['gasDrip'], minAmount: 1n }, enabled: true, source: { kind: 'explorer' },
  })
  registry = builtin
    .extend({ assets: [testAsset('NFT', extraAssets.nft, 0), testAsset('MKR', extraAssets.mkr, 18)] })
    .configure({
      networks: { base: { rpc: [base.url] }, bsc: { rpc: [bsc.url] }, ethereum: { rpc: [eth.url] } },
      // test-only contracts without balanceOf; enabled explicitly where a test needs them.
      // bsc:USDT is Binance-Peg (bridged), so it is opted in explicitly.
      assets: { 'base:NFT': { enabled: false }, 'base:MKR': { enabled: false }, 'bsc:USDT': { enabled: true } },
      allowBridged: true,
    })
  await Promise.all([base, bsc, eth].map((a) => a.finalize()))
}, 120_000)

afterAll(async () => {
  await Promise.all([base, bsc, eth].filter(Boolean).map((a) => a.stop()))
})

describe('chain id', () => {
  test('a reader pointed at the wrong chain refuses to read', async () => {
    const wrong = new EvmReader(registry.getNetwork('ethereum'), registry, { transport: new RpcTransport({ urls: [base.url] }) })
    await expect(wrong.getFinalizedBlock()).rejects.toThrow(ChainIdMismatchError)
    await expect(wrong.getBalances([alice])).rejects.toThrow(ChainIdMismatchError)
  })
})

describe('finality gate and balances', () => {
  test('balances are invisible until finalized, then exact', async () => {
    const r = reader('base')
    await (await usdc.getFunction('mint')(alice, parseUnits('123.456789', 6))).wait()
    await (await base.signer.sendTransaction({ to: alice, value: parseEther('0.5') })).wait()

    const before = await r.getBalances([alice])
    expect(before.find((b) => b.assetId === 'base:USDC')!.amount).toBe(0n)

    await base.finalize()
    const fin = await r.getFinalizedBlock()
    expect(fin.number).toBe(BigInt(await base.provider.getBlockNumber()) - 64n)

    const after = await r.getBalances([alice, bob], { assetIds: ['base:USDC', 'base:ETH'] })
    const get = (addr: string, id: string) => after.find((b) => b.address === addr && b.assetId === id)!
    expect(get(alice, 'base:USDC').amount).toBe(123_456_789n)
    expect(get(alice, 'base:USDC').decimals).toBe(6)
    expect(get(alice, 'base:ETH').amount).toBe(parseEther('0.5'))
    expect(get(bob, 'base:USDC').amount).toBe(0n)
    expect(after.every((b) => b.block.number === fin.number && b.block.hash === fin.hash)).toBe(true)

    // independent cross-check with ethers at the same block
    const viaEthers = await usdc.getFunction('balanceOf')(alice, { blockTag: Number(fin.number) })
    expect(viaEthers).toBe(get(alice, 'base:USDC').amount)
  })

  test('18-decimal BSC USDT reads exactly (no 6-decimal assumption)', async () => {
    const amount = parseUnits('7.000000000000000001', 18)
    await (await usdt.getFunction('mint')(alice, amount)).wait()
    await bsc.finalize()
    const [b] = await reader('bsc').getBalances([alice], { assetIds: ['bsc:USDT'] })
    expect(b!.amount).toBe(amount)
    expect(b!.decimals).toBe(18)
  })

  test('confirmations-mode finality uses head minus N', async () => {
    const r = new EvmReader({ ...registry.getNetwork('base'), finality: { mode: 'confirmations', blocks: 5 } }, registry)
    const head = BigInt(await base.provider.getBlockNumber())
    expect((await r.getFinalizedBlock()).number).toBe(head - 5n)
  })

  test('addresses are validated at the boundary', async () => {
    const r = reader('base')
    await expect(r.getBalances(['0x123'])).rejects.toThrow(/Invalid EVM address/)
    await expect(r.getBalances([alice.slice(0, -1) + (alice.endsWith('a') ? 'A' : 'a')])).rejects.toThrow(/checksum|Invalid/)
    const [b] = await r.getBalances([alice.toLowerCase()], { assetIds: ['base:USDC'] })
    expect(b!.address).toBe(alice)
  })

  test('only registry assets can be read', async () => {
    await expect(reader('base').getBalances([alice], { assetIds: ['base:POISON'] })).rejects.toThrow(ConfigError)
    await expect(reader('base').getBalances([alice], { assetIds: ['bsc:USDT'] })).rejects.toThrow(/not on network/)
  })
})

describe('verifyRegistry against chain', () => {
  test('matching chain passes; bytes32 symbols decode', async () => {
    const only = registry.configure({ networks: { base: { rpc: [base.url] } }, assets: { 'base:MKR': { enabled: true } }, allowBridged: true })
    const reportBase = await verifyRegistry(only, [new EvmReader(only.getNetwork('base'), only)])
    expect(reportBase.ok).toBe(true)
    expect(reportBase.checked).toEqual(['base:MKR', 'base:USDC'])
    const bscOnly = registry.configure({ networks: { bsc: { rpc: [bsc.url] } }, allowBridged: true })
    const bscReport = await verifyRegistry(bscOnly, [new EvmReader(bscOnly.getNetwork('bsc'), bscOnly)])
    expect(bscReport.checked).toEqual(['bsc:USDT'])
  })

  test('registry decimals disagreeing with chain throws in strict mode', async () => {
    const r = registry.configure({ networks: { ethereum: { rpc: [eth.url] } }, allowBridged: true })
    const err = await verifyRegistry(r, [new EvmReader(r.getNetwork('ethereum'), r)]).catch((e) => e)
    expect(err).toBeInstanceOf(RegistryVerificationError)
    expect((err as RegistryVerificationError).mismatches).toEqual([
      { assetId: 'ethereum:USDT', field: 'decimals', expected: '6', actual: '18' },
    ])
  })

  test('an address with no contract is an error, not a pass', async () => {
    const r = registry.configure({ networks: { base: { rpc: [bsc.url] } }, allowBridged: true }) // chainId will mismatch first
    await expect(verifyRegistry(r, [new EvmReader(r.getNetwork('base'), r)], { mode: 'warn' })).resolves.toMatchObject({ ok: false })
    const noCode = new EvmReader(registry.getNetwork('bsc'), registry)
    await expect(noCode.readAssetMetadata(registry.getNetwork('bsc'), { ...registry.getAsset('bsc:USDT'), address: '0x000000000000000000000000000000000000dEaD' }))
      .rejects.toThrow(/No contract/)
  })
})

describe('scanTransfers', () => {
  let startBlock: bigint
  beforeAll(async () => {
    startBlock = BigInt(await base.provider.getBlockNumber()) + 1n
    const mint = usdc.getFunction('mint')
    await (await mint(alice, 1_000_000n)).wait()
    await (await mint(bob, 2_000_000n)).wait()
    await (await mint(alice, 3_000_000n)).wait()
    await base.mine(3)
    await (await mint(bob, 4_000_000n)).wait()
    // noise that must never appear:
    await (await mint('0x000000000000000000000000000000000000bEEF', 5n)).wait() // not watched
    await (await new Contract(extraAssets.poison, ['function airdrop(address,uint256)'], base.signer).getFunction('airdrop')(alice, 10n ** 24n)).wait()
    await (await new Contract(extraAssets.nft, ['function emitNft(address,uint256)'], base.signer).getFunction('emitNft')(alice, 7n)).wait()
    const fwd = await deploy(base, 'NativeForwarder')
    await (await fwd.getFunction('forward')(alice, { value: parseEther('1') })).wait()
    await base.finalize()
  })

  const amounts = (ts: { amount: bigint }[]) => ts.map((t) => t.amount)

  test('finds exactly the registry-token transfers to watched addresses', async () => {
    const res = await reader('base').scanTransfers({ addresses: [alice, bob], fromBlock: startBlock })
    expect(amounts(res.transfers)).toEqual([1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n])
    expect(res.transfers.every((t) => t.assetId === 'base:USDC' && t.from === '0x0000000000000000000000000000000000000000')).toBe(true)
    expect(res.transfers.map((t) => t.to)).toEqual([alice, bob, alice, bob])
    expect(res.reachedHead).toBe(true)
    // natives are reported as not covered rather than silently missing
    expect(res.notCovered).toEqual(['base:ETH'])
    // and the 1 ETH forwarded by a contract really is at alice's address
    const [eb] = await reader('base').getBalances([alice], { assetIds: ['base:ETH'] })
    expect(eb!.amount).toBe(parseEther('1.5'))
  })

  test('a registry address emitting the ERC-721 Transfer shape (4 topics) is ignored', async () => {
    const res = await reader('base').scanTransfers({ addresses: [alice, bob], fromBlock: startBlock, assetIds: ['base:USDC', 'base:NFT'] })
    expect(amounts(res.transfers)).toEqual([1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n])
    expect(res.notCovered).toEqual([])
  })

  test('small log ranges give the same result as one big range', async () => {
    const res = await reader('base', { logBlockRange: 2n, maxAddressesPerLogQuery: 1 }).scanTransfers({ addresses: [alice, bob], fromBlock: startBlock })
    expect(amounts(res.transfers)).toEqual([1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n])
  })

  test('cursor pagination resumes without gaps or duplicates', async () => {
    const r = reader('base', { logBlockRange: 1n })
    const seen: bigint[] = []
    let page = await r.scanTransfers({ addresses: [alice, bob], fromBlock: startBlock, limit: 1 })
    seen.push(...amounts(page.transfers))
    let guard = 0
    while (!page.reachedHead && guard++ < 500) {
      page = await r.scanTransfers({ addresses: [alice, bob], sinceCursor: page.nextCursor, limit: 1 })
      seen.push(...amounts(page.transfers))
    }
    expect(seen).toEqual([1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n])
    // polling again at head returns nothing new and a stable cursor
    const again = await r.scanTransfers({ addresses: [alice, bob], sinceCursor: page.nextCursor })
    expect(again.transfers).toEqual([])
    expect(again.nextCursor).toBe(page.nextCursor)
  })

  test('unfinalized transfers are never returned, even with toBlock beyond finality', async () => {
    const pending = BigInt(await base.provider.getBlockNumber()) + 1n
    await (await usdc.getFunction('mint')(alice, 999n)).wait()
    const res = await reader('base').scanTransfers({ addresses: [alice], fromBlock: pending, toBlock: pending + 1000n })
    expect(res.transfers).toEqual([])
    expect(res.scannedTo).toBeLessThan(pending)
  })

  test('provider range limits trigger automatic halving', async () => {
    let refusals = 0
    const picky: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init!.body))
      const calls = Array.isArray(body) ? body : [body]
      for (const c of calls) {
        if (c.method === 'eth_getLogs') {
          const span = BigInt(c.params[0].toBlock) - BigInt(c.params[0].fromBlock)
          if (span > 3n) {
            refusals++
            const err = { jsonrpc: '2.0', id: c.id, error: { code: -32602, message: 'block range too large' } }
            return new Response(JSON.stringify(Array.isArray(body) ? [err] : err))
          }
        }
      }
      return fetch(url, init)
    }
    const res = await reader('base', { fetch: picky, logBlockRange: 64n }).scanTransfers({ addresses: [alice, bob], fromBlock: startBlock })
    expect(refusals).toBeGreaterThan(0)
    expect(amounts(res.transfers)).toEqual([1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n])
  })

  test('argument errors', async () => {
    const r = reader('base')
    await expect(r.scanTransfers({ addresses: [alice] })).rejects.toThrow(/fromBlock or sinceCursor/)
    await expect(r.scanTransfers({ addresses: [alice], sinceCursor: 'evm1:bsc:5' })).rejects.toThrow(/belongs to "bsc"/)
    await expect(r.scanTransfers({ addresses: [alice], sinceCursor: 'garbage' })).rejects.toThrow(/Malformed/)
    await expect(r.scanTransfers({ addresses: [alice], fromBlock: 0n, assetIds: ['base:FAKE'] })).rejects.toThrow(/not a registry asset/)
  })
})

describe('transport', () => {
  test('only configured hosts are contacted (trust invariant 1)', async () => {
    const hosts = new Set<string>()
    const spy: typeof fetch = (url, init) => {
      hosts.add(new URL(String(url)).host)
      return fetch(url, init)
    }
    const r = reader('base', { fetch: spy })
    await r.getBalances([alice, bob])
    await r.scanTransfers({ addresses: [alice], fromBlock: 0n })
    await r.readAssetMetadata(registry.getNetwork('base'), registry.getAsset('base:USDC'))
    expect([...hosts]).toEqual([new URL(base.url).host])
  })

  test('fails over past a dead endpoint', async () => {
    const r = new EvmReader({ ...registry.getNetwork('base'), rpc: ['http://127.0.0.1:1/', base.url] }, registry)
    const [b] = await r.getBalances([alice], { assetIds: ['base:USDC'] })
    expect(b!.amount).toBeGreaterThan(0n)
  })

  test('errors never contain the RPC URL (API keys live in paths)', async () => {
    const t = new RpcTransport({ urls: ['http://127.0.0.1:1/v2/SECRET-API-KEY'], timeoutMs: 2000, maxRounds: 1 })
    const err = (await t.request('eth_chainId').catch((e: unknown) => e)) as RpcError
    expect(err).toBeInstanceOf(RpcError)
    expect(JSON.stringify(err) + String(err) + err.stack).not.toContain('SECRET-API-KEY')
    expect(err.message).toContain('rpc[0]')
  })

  test('falls back to single calls when the provider rejects batches', async () => {
    let batchesRefused = 0
    const noBatch: typeof fetch = async (url, init) => {
      if (String(init!.body).startsWith('[')) {
        batchesRefused++
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch requests not supported' } }))
      }
      return fetch(url, init)
    }
    const balances = await reader('base', { fetch: noBatch }).getBalances([alice, bob])
    expect(batchesRefused).toBe(1)
    expect(balances).toHaveLength(2 * registry.enabledAssets().filter((a) => a.networkId === 'base').length)
  })

  test('evmAdapter factory builds a reader', () => {
    expect(evmAdapter.createReader(registry.getNetwork('base'), registry)).toBeInstanceOf(EvmReader)
  })
})
