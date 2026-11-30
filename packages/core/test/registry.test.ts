import { describe, expect, test } from 'vitest'
import {
  ConfigError,
  Dwp1Keyring,
  FAMILIES,
  Registry,
  RegistryError,
  RegistryVerificationError,
  defineAsset,
  verifyRegistry,
  type Asset,
  type Network,
  type RegistryReader,
} from '../src/index.js'
import { TEST_MNEMONIC_NEVER_FUND } from './fixtures.js'

const rpc = (id: string) => ({ rpc: [`https://rpc.example.invalid/${id}`] })
const builtin = Registry.builtin()

describe('built-in registry', () => {
  test('loads and validates every record', () => {
    expect(builtin.networks()).toHaveLength(12)
    expect(builtin.getAsset('bsc:USDT').decimals).toBe(18)
    expect(builtin.getAsset('arc:USDC').kind).toBe('native')
    expect(builtin.getNetwork('bsc').nativeAssetId).toBe('bsc:BNB')
  })
  test('aptos:USDT is Tether\'s native fungible asset, issuer-checked', () => {
    const a = builtin.getAsset('aptos:USDT')
    expect(a).toMatchObject({ kind: 'aptos-fa', decimals: 6, onChainSymbol: 'USDt', enabled: true, address: '0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b' })
    expect(a.source).toEqual({ kind: 'issuer-docs', reference: 'https://tether.to/en/supported-protocols', checkedAt: '2026-11-30' })
  })

  test('ships no RPC endpoints', () => {
    for (const n of builtin.networks()) expect(n.rpc).toEqual([])
  })
  test('issuer cross-check: unlisted assets are bridged and ship disabled; listed ones carry a check date', () => {
    expect(builtin.hasAsset('base:USDT')).toBe(false) // Tether publishes no Base address
    expect(builtin.getAsset('monad:USDC')).toMatchObject({ address: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', enabled: true })
    for (const a of builtin.assets().filter((x) => x.source.kind === 'unconfirmed')) {
      expect(a.enabled).toBe(false)
      expect(a.issuance).toBe('bridged')
    }
    expect(builtin.getAsset('bsc:USDT')).toMatchObject({ issuance: 'bridged', enabled: false, decimals: 18 })
    expect(builtin.getAsset('solana:USDT').enabled).toBe(true)
    for (const a of builtin.assets().filter((x) => x.source.kind === 'issuer-docs')) expect(a.source.checkedAt).toBe('2026-11-30')
  })

  test('bsc:USDT needs both an explicit enable and allowBridged', () => {
    const net = { bsc: { rpc: ['https://rpc.example.invalid/bsc'] } }
    expect(builtin.configure({ networks: net }).isEnabled('bsc:USDT')).toBe(false)
    expect(() => builtin.configure({ networks: net, assets: { 'bsc:USDT': { enabled: true } } })).toThrow(/allowBridged/)
    expect(builtin.configure({ networks: net, assets: { 'bsc:USDT': { enabled: true } }, allowBridged: true }).isEnabled('bsc:USDT')).toBe(true)
  })
  test('records are frozen', () => {
    const a = builtin.getAsset('base:USDC')
    expect(() => { (a as { decimals: number }).decimals = 18 }).toThrow()
  })
})

describe('enable / disable', () => {
  test('absent networks are disabled; families resolve from networks', () => {
    const r = builtin.configure({ networks: { base: rpc('base'), solana: rpc('sol') } })
    expect(r.enabledNetworks().map((n) => n.id).sort()).toEqual(['base', 'solana'])
    expect(r.enabledFamilies()).toEqual(['evm', 'solana'])
    expect(r.isEnabled('base:USDC')).toBe(true)
    expect(r.isEnabled('ethereum:USDT')).toBe(false)
  })

  test('EVM-only config yields exactly one family', () => {
    const r = builtin.configure({ networks: { base: rpc('b'), ethereum: rpc('e') } })
    expect(r.enabledFamilies()).toEqual(['evm'])
  })

  test('disabling a network hides its assets, re-enabling restores per-asset state', () => {
    const on = builtin.configure({ networks: { polygon: rpc('p') }, assets: { 'polygon:USDT': { enabled: true } }, allowBridged: true })
    expect(on.isEnabled('polygon:USDT')).toBe(true)
    const off = on.configure({ networks: {}, allowBridged: true })
    expect(off.isEnabled('polygon:USDT')).toBe(false)
    expect(off.getAsset('polygon:USDT').enabled).toBe(true) // stored state untouched
    const back = off.configure({ networks: { polygon: rpc('p') }, allowBridged: true })
    expect(back.isEnabled('polygon:USDT')).toBe(true)
  })

  test('derivation is independent of the registry', () => {
    const kr = Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND)
    const before = kr.deriveAddresses('u', FAMILIES)
    builtin.configure({ networks: {} })
    expect(kr.deriveAddresses('u', FAMILIES)).toEqual(before)
  })

  test('configure rejects unknown ids and missing RPC', () => {
    expect(() => builtin.configure({ networks: { nope: rpc('x') } })).toThrow(ConfigError)
    expect(() => builtin.configure({ networks: {}, assets: { 'base:DOGE': { enabled: true } } })).toThrow(ConfigError)
    expect(() => builtin.configure({ networks: { base: { rpc: [] } } })).toThrow(/RPC/)
    expect(() => builtin.configure({ networks: { base: { rpc: ['ftp://x'] } } })).toThrow(/RPC/)
  })

  test('finality override (e.g. safe on Arbitrum) is explicit per network', () => {
    const r = builtin.configure({ networks: { arbitrum: { ...rpc('a'), finality: { mode: 'tag', tag: 'safe' } } } })
    expect(r.getNetwork('arbitrum').finality).toEqual({ mode: 'tag', tag: 'safe' })
    expect(r.getNetwork('ethereum').finality).toEqual({ mode: 'tag', tag: 'finalized' })
  })
})

describe('extend', () => {
  const avalanche: Network = {
    id: 'avalanche', family: 'evm', chainId: 43114, nativeAssetId: 'avalanche:AVAX', rpc: [],
    finality: { mode: 'tag', tag: 'finalized' }, enabled: true,
  }
  const avax: Asset = {
    id: 'avalanche:AVAX', symbol: 'AVAX', networkId: 'avalanche', kind: 'native', decimals: 18,
    issuance: 'native', sweep: { strategies: ['nativeSelfSend'], minAmount: 10n ** 16n }, enabled: true, source: { kind: 'protocol' },
  }
  const bridged: Asset = {
    id: 'avalanche:USDC.e', symbol: 'USDC.e', networkId: 'avalanche', kind: 'erc20', decimals: 6,
    address: '0xA7D7079b0FEaD91F3e65f86E8915Cb59c1a4C664', issuance: 'bridged',
    sweep: { strategies: ['gasDrip'], minAmount: 10n ** 6n }, enabled: true, source: { kind: 'explorer' },
  }

  test('adds a network as data; the base registry is untouched', () => {
    const r = builtin.extend({ networks: [avalanche], assets: [avax] })
    expect(r.getNetwork('avalanche').chainId).toBe(43114)
    expect(() => builtin.getNetwork('avalanche')).toThrow()
  })

  test('ids cannot be redefined', () => {
    expect(() => builtin.extend({ assets: [{ ...builtin.getAsset('base:USDC'), decimals: 18 }] })).toThrow(/Duplicate/)
  })

  test('bridged assets refuse to enable without allowBridged', () => {
    const r = builtin.extend({ networks: [avalanche], assets: [avax, bridged] })
    expect(() => r.configure({ networks: { avalanche: rpc('a') } })).toThrow(/allowBridged/)
    expect(r.configure({ networks: { avalanche: rpc('a') }, allowBridged: true }).isEnabled('avalanche:USDC.e')).toBe(true)
    expect(r.configure({ networks: { avalanche: rpc('a') }, assets: { 'avalanche:USDC.e': { enabled: false } } }).isEnabled('avalanche:USDC.e')).toBe(false)
  })

  test('record validation', () => {
    const base = builtin.getAsset('base:USDC')
    expect(() => defineAsset({ ...base, id: 'base:usdc' })).toThrow(RegistryError)
    expect(() => defineAsset({ ...base, address: base.address!.toLowerCase() })).toThrow(/checksum/)
    expect(() => defineAsset({ ...base, sweep: { strategies: [], minAmount: 1n } })).toThrow(/strategy/)
    expect(() => defineAsset({ ...base, sweep: { strategies: ['gasDrip'], minAmount: 1 as unknown as bigint } })).toThrow(/bigint/)
    expect(() => builtin.extend({ networks: [{ ...avalanche, chainId: undefined }], assets: [avax] })).toThrow(/chainId/)
    expect(() => builtin.extend({ networks: [avalanche] })).toThrow(/native asset/)
  })
})

describe('verifyRegistry', () => {
  // bsc:USDT (18 decimals) is the best decimals trap; it is bridged, so it is opted in explicitly.
  const configured = builtin.configure({ networks: { base: rpc('b'), bsc: rpc('bsc'), solana: rpc('s') }, assets: { 'bsc:USDT': { enabled: true } }, allowBridged: true })
  const truth = (overrides: Record<string, number> = {}): RegistryReader[] =>
    (['evm', 'solana'] as const).map((family) => ({
      family,
      readAssetMetadata: async (_n: Network, a: Asset) => ({
        symbol: a.symbol, decimals: overrides[a.id] ?? a.decimals, totalSupply: 1n,
      }),
    }))

  test('matching chain passes; natives are skipped', async () => {
    const r = await verifyRegistry(configured, truth())
    expect(r.ok).toBe(true)
    expect(r.checked).toEqual(['base:USDC', 'bsc:USDT', 'solana:USDC', 'solana:USDT'])
    expect(r.skipped).toContain('bsc:BNB')
  })

  test('wrong decimals throws in strict mode (default)', async () => {
    await expect(verifyRegistry(configured, truth({ 'bsc:USDT': 6 }))).rejects.toThrow(RegistryVerificationError)
  })

  test('warn mode reports instead of throwing', async () => {
    const r = await verifyRegistry(configured, truth({ 'bsc:USDT': 6 }), { mode: 'warn' })
    expect(r.ok).toBe(false)
    expect(r.mismatches).toEqual([{ assetId: 'bsc:USDT', field: 'decimals', expected: '18', actual: '6' }])
  })

  test('zero totalSupply and read errors fail strict', async () => {
    const readers: RegistryReader[] = [
      { family: 'evm', readAssetMetadata: async (_n, a) => ({ decimals: a.decimals, totalSupply: 0n }) },
      { family: 'solana', readAssetMetadata: async () => { throw new Error('rpc down') } },
    ]
    const r = await verifyRegistry(configured, readers, { mode: 'warn' })
    expect(r.mismatches.map((m) => m.field)).toContain('totalSupply')
    expect(r.errors).toEqual([{ assetId: 'solana:USDC', message: 'rpc down' }, { assetId: 'solana:USDT', message: 'rpc down' }])
  })

  test('missing reader for an enabled family is a config error', async () => {
    await expect(verifyRegistry(configured, truth().slice(0, 1))).rejects.toThrow(/reader/)
  })
})
