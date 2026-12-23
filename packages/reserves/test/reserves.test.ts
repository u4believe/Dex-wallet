import { describe, expect, test } from 'vitest'
import { ConfigError, Registry, type Balance } from '@dex-wallet/core'
import type { WalletKit } from '@dex-wallet/sdk'
import { ReserveProofModule, isPrimusAvailable, type PrimusRuntime, type ReserveProofConfig, type TreasuryReader } from '../src/index.js'

// Published Hardhat/anvil test key. NEVER FUND.
const ATTEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const TOKEN = 'internal-liabilities-token-123'
const registry = Registry.builtin()
const bal = (assetId: string, amount: bigint): Balance => ({
  networkId: assetId.split(':')[0]!, assetId, address: 'T', amount, decimals: registry.getAsset(assetId).decimals, block: { number: 1n, hash: '0x' },
})

/** A reader that only exposes what the module may touch: any other property access fails the test. */
function reader(balances: Balance[]): TreasuryReader & { calls: number } {
  const state = { calls: 0 }
  return new Proxy({} as TreasuryReader & { calls: number }, {
    get(_t, p) {
      if (p === 'getTreasuryBalances') return async () => { state.calls++; return balances }
      if (p === 'registry') return registry
      if (p === 'calls') return state.calls
      if (p === 'then') return undefined
      throw new Error(`the module touched reader.${String(p)}`)
    },
  })
}

interface Seen { init: Array<[string, number]>; submit: unknown[]; attest: Array<Record<string, any>> }

/** Stands in for Primus: records every call and plays the attestor against `owed`. */
function fakePrimus(owed: string, opts: { fail?: Error; data?: (v: string) => string; delayMs?: number } = {}): { runtime: () => Promise<PrimusRuntime>; seen: Seen } {
  const seen: Seen = { init: [], submit: [], attest: [] }
  class Wallet { address = '0xA77E57000000000000000000000000000000dead'; constructor(public key: string, public provider: unknown) {} }
  class JsonRpcProvider { constructor(public url: string, public network: number) {} }
  class PrimusNetwork {
    async init(signer: any, chainId: number) { seen.init.push([signer.key, chainId]) }
    async submitTask(p: unknown) { seen.submit.push(p); return { taskId: 'task-1', taskTxHash: '0xtask', taskAttestors: ['0xatt'] } }
    async attest(p: Record<string, any>) {
      seen.attest.push(p)
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs))
      if (opts.fail) throw opts.fail
      const rr = p.responseResolves[0][0]
      const v = rr.op === '<=' ? String(BigInt(owed) <= BigInt(rr.value)) : rr.op === 'SHA256' ? 'ab'.repeat(32) : owed
      return [{ taskId: 'task-1', attestor: '0xatt', reportTxHash: '0xreport', attestation: { data: opts.data ? opts.data(v) : JSON.stringify({ liabilities: v }), timestamp: 1_800_000_000_000 } }]
    }
  }
  return { seen, runtime: async () => ({ PrimusNetwork, ethers: { Wallet, providers: { JsonRpcProvider } } }) as unknown as PrimusRuntime }
}

const cfg = (over: Partial<ReserveProofConfig> = {}): ReserveProofConfig => ({
  assets: ['base:USDC', 'tron:USDT'],
  liabilities: { url: 'https://api.example.com/internal/liabilities', headers: { authorization: `Bearer ${TOKEN}` }, parsePath: '$.totalOwedBaseUnits', decimals: 6 },
  attestation: { privateKey: ATTEST_KEY, chainId: 8453, rpcUrl: 'https://mainnet.base.org' },
  ...over,
})
const treasury = [bal('base:USDC', 5_000_000n), bal('tron:USDT', 2_500_000n), bal('base:ETH', 10n ** 18n)]

describe('configuration (fails at construction, never at prove time)', () => {
  test('only stablecoins count as assets', () => {
    expect(() => new ReserveProofModule(reader(treasury), cfg({ assets: ['base:ETH'] }))).toThrow(/not a USD stablecoin/)
    expect(() => new ReserveProofModule(reader(treasury), cfg({ assets: ['tron:TRX'] }))).toThrow(ConfigError)
    expect(() => new ReserveProofModule(reader(treasury), cfg({ attestation: { privateKey: ATTEST_KEY, chainId: 1, rpcUrl: 'https://eth.example' } }))).toThrow(/no Primus task contract/)
    expect(() => new ReserveProofModule(reader(treasury), cfg({ assets: ['base:NOPE'], stablecoins: ['NOPE'] }))).toThrow(/not a registry asset/)
  })
  test('endpoint, path, decimals and attestation settings are checked', () => {
    expect(() => new ReserveProofModule(reader(treasury), cfg({ liabilities: { ...cfg().liabilities, url: 'http://api.example.com/x' } }))).toThrow(/https/)
    expect(() => new ReserveProofModule(reader(treasury), cfg({ liabilities: { ...cfg().liabilities, parsePath: 'totalOwed' } }))).toThrow(/JSON path/)
    expect(() => new ReserveProofModule(reader(treasury), cfg({ liabilities: { ...cfg().liabilities, decimals: 19 } }))).toThrow(/decimals/)
    expect(() => new ReserveProofModule(reader(treasury), cfg({ attestation: { privateKey: ATTEST_KEY, chainId: 8453, rpcUrl: '' } }))).toThrow(/rpcUrl/)
  })
  test('a WalletKit is accepted as the treasury reader (type level)', () => {
    const asReader = (k: WalletKit): TreasuryReader => k
    expect(typeof asReader).toBe('function')
  })
})

describe('prove()', () => {
  test('condition: the attestor gets liabilities ≤ the stablecoin total, and nothing else is disclosed', async () => {
    const p = fakePrimus('7400000')
    const r = reader(treasury)
    const proof = await new ReserveProofModule(r, cfg({ loadPrimus: p.runtime })).prove()
    expect(proof.error).toBeUndefined()
    expect(proof.solvent).toBe(true)
    expect(proof.assetsTotal).toBe(7_500_000n * 10n ** 12n) // ETH ignored: not configured, not a stablecoin
    expect(proof.target).toBe(7_500_000n)
    expect(proof.liabilitiesTotal).toBeUndefined()
    expect(proof).toMatchObject({ taskId: 'task-1', taskTxHash: '0xtask', reportTxHash: '0xreport', attestor: '0xatt', timestamp: 1_800_000_000_000, expiresAt: 1_800_003_600_000 })
    const sent = p.seen.attest[0]!
    expect(sent.requests).toEqual([{ url: 'https://api.example.com/internal/liabilities', method: 'GET', header: { authorization: `Bearer ${TOKEN}` }, body: '' }])
    expect(sent.responseResolves).toEqual([[{ keyName: 'liabilities', parseType: 'json', parsePath: '$.totalOwedBaseUnits', op: '<=', value: '7500000' }]])
    expect(sent.taskId).toBe('task-1')
    expect(p.seen.init).toEqual([[ATTEST_KEY, 8453]])
  })

  test('condition: more owed than held → solvent false', async () => {
    const p = fakePrimus('7500001')
    expect((await new ReserveProofModule(reader(treasury), cfg({ loadPrimus: p.runtime })).prove()).solvent).toBe(false)
  })

  test('mixed decimals (18-decimal BNB-chain USDT) and a coarser endpoint: target rounds down, never in the developer’s favour', async () => {
    const p = fakePrimus('0')
    const m = new ReserveProofModule(reader([bal('base:USDC', 1_999_999n), bal('bsc:USDT', 10n ** 18n + 5n)]), cfg({
      assets: ['base:USDC', 'bsc:USDT'], liabilities: { ...cfg().liabilities, decimals: 2 }, loadPrimus: p.runtime,
    }))
    const proof = await m.prove()
    expect(proof.assetsTotal).toBe(1_999_999n * 10n ** 12n + 10n ** 18n + 5n)
    expect(proof.target).toBe(299n) // 2.999999… USD → 299 cents, not 300
  })

  test('reveal and hash disclosures', async () => {
    const reveal = await new ReserveProofModule(reader(treasury), cfg({ disclosure: 'reveal', loadPrimus: fakePrimus('7000000').runtime })).prove()
    expect(reveal).toMatchObject({ solvent: true, liabilitiesTotal: 7_000_000n })
    const p = fakePrimus('7000000')
    const hash = await new ReserveProofModule(reader(treasury), cfg({ disclosure: 'hash', loadPrimus: p.runtime })).prove()
    expect(hash).toMatchObject({ solvent: null, liabilitiesHash: 'ab'.repeat(32) })
    expect(p.seen.attest[0]!.responseResolves[0][0]).toEqual({ keyName: 'liabilities', parseType: 'json', parsePath: '$.totalOwedBaseUnits', op: 'SHA256' })
    const decimal = await new ReserveProofModule(reader(treasury), cfg({ disclosure: 'reveal', loadPrimus: fakePrimus('4210.995').runtime })).prove()
    expect(decimal.error).toMatch(/integer string in base units/)
  })
})

describe('failures never throw and never leak', () => {
  test('a missing treasury is an error result, not an exception', async () => {
    const proof = await new ReserveProofModule(reader([bal('base:USDC', 1n)]), cfg({ loadPrimus: fakePrimus('0').runtime })).prove()
    expect(proof).toMatchObject({ solvent: null, attestation: null })
    expect(proof.error).toMatch(/no treasury balance for "tron:USDT"/)
  })

  test('Primus not installed: an error result naming the install command; isPrimusAvailable is false', async () => {
    expect(await isPrimusAvailable()).toBe(false)
    const proof = await new ReserveProofModule(reader(treasury), cfg()).prove()
    expect(proof.solvent).toBeNull()
    expect(proof.error).toMatch(/npm install @primuslabs\/network-core-sdk/)
    expect(proof.error).toMatch(/does not use it/)
    expect(proof.assetsTotal).toBe(7_500_000n * 10n ** 12n) // the asset side was still read
  })

  test('an attestor error carrying the token or the key is redacted', async () => {
    const p = fakePrimus('0', { fail: new Error(`attest failed: header Bearer ${TOKEN}, key ${ATTEST_KEY}`) })
    const proof = await new ReserveProofModule(reader(treasury), cfg({ loadPrimus: p.runtime })).prove()
    expect(proof.error).toMatch(/attest failed/)
    expect(proof.error).not.toContain(TOKEN)
    expect(proof.error).not.toContain(ATTEST_KEY.slice(2))
    expect(proof.error).toContain('[redacted]')
  })

  test('unrecognised attestation data is reported, not guessed', async () => {
    const proof = await new ReserveProofModule(reader(treasury), cfg({ loadPrimus: fakePrimus('0', { data: () => 'not json' }).runtime })).prove()
    expect(proof.solvent).toBeNull()
    expect(proof.error).toMatch(/unrecognised attestation data/)
    expect(proof.attestation).toEqual({ data: 'not json', timestamp: 1_800_000_000_000 })
  })

  test('concurrent calls share one run (one task, one fee)', async () => {
    const p = fakePrimus('1', { delayMs: 50 })
    const m = new ReserveProofModule(reader(treasury), cfg({ loadPrimus: p.runtime }))
    const [a, b] = await Promise.all([m.prove(), m.prove()])
    expect(a).toBe(b)
    expect(p.seen.submit.length).toBe(1)
    await m.prove()
    expect(p.seen.submit.length).toBe(2)
  })

  test('the signing key never appears in a proof', async () => {
    const proof = await new ReserveProofModule(reader(treasury), cfg({ loadPrimus: fakePrimus('1').runtime })).prove()
    const s = JSON.stringify(proof, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
    expect(s).not.toContain(ATTEST_KEY.slice(2))
  })
})
