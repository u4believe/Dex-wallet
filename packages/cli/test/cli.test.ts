import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Contract, Wallet, parseEther } from 'ethers'
import { Dwp1Keyring, Registry } from '@dex-wallet/core'
import { run, type CliIO } from '../src/index.js'
import { installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' // NEVER FUND
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const TREASURY = Wallet.createRandom().address
let a: Anvil
let usdc: Contract
let cfg: string
const io = (): CliIO & { lines: string[]; errs: string[] } => {
  const lines: string[] = [], errs: string[] = []
  return { env: { DEX_WALLET_SECRET: MNEMONIC }, out: (l) => lines.push(l), err: (l) => errs.push(l), lines, errs }
}

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, Registry.builtin().getAsset('base:USDC').address!, 'USDC', 6)
  await (await usdc.getFunction('mint')(kr.deriveAddress('cli-user', 'evm'), 4_000_000n)).wait()
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('2'))
  await a.finalize()
  cfg = join(mkdtempSync(join(tmpdir(), 'dwk-cli-')), 'config.json')
  writeFileSync(cfg, JSON.stringify({ treasury: { evm: TREASURY }, networks: { base: { rpc: [a.url] } }, expectedFingerprint: kr.fingerprint(), sweeperOptions: { base: { receiptPollMs: 50 } } }))
}, 120_000)
afterAll(async () => { await a?.stop() })

describe('dex-wallet CLI', () => {
  test('refuses a secret on the command line', async () => {
    const x = io()
    expect(await run(['fingerprint', '--config', MNEMONIC], x)).toBe(2)
    expect(await run(['derive', '0x' + '11'.repeat(32)], x)).toBe(2)
    expect(x.errs.join()).toMatch(/visible in ps/)
  })
  test('fingerprint and derive (pure, no network)', async () => {
    const x = io()
    expect(await run(['fingerprint'], x)).toBe(0)
    expect(x.lines[0]).toBe(kr.fingerprint())
    expect(await run(['derive', 'u1', 'u2', '--family', 'evm'], x)).toBe(0)
    expect(JSON.parse(x.lines[1]!)).toEqual({ userId: 'u1', schemeId: 'DWP-1', addresses: { evm: kr.deriveAddress('u1', 'evm') } })
    expect(await run(['derive', 'u1'], x)).toBe(0)
    expect(Object.keys(JSON.parse(x.lines[3]!).addresses)).toEqual(['evm', 'tron', 'solana', 'sui', 'aptos'])
  })
  test('verify-registry and relayer-health against chain', async () => {
    const x = io()
    expect(await run(['verify-registry', '--config', cfg], x)).toBe(0)
    expect(JSON.parse(x.lines[0]!)).toMatchObject({ ok: true, checked: ['base:USDC'] })
    expect(await run(['relayer-health', '--config', cfg], x)).toBe(0)
    expect(JSON.parse(x.lines[1]!)).toMatchObject({ networkId: 'base', status: 'ok', address: kr.relayerAddress('evm') })
  })
  test('sweep is a dry run unless --execute', async () => {
    const x = io()
    expect(await run(['sweep', 'cli-user', '--asset', 'base:USDC', '--config', cfg], x)).toBe(0)
    expect(JSON.parse(x.lines[0]!)).toMatchObject({ status: 'planned', plan: { to: TREASURY, amount: '4000000' } })
    expect(await usdc.getFunction('balanceOf')(TREASURY)).toBe(0n) // nothing broadcast
    expect(await run(['sweep', 'cli-user', '--asset', 'base:USDC', '--config', cfg, '--execute'], x)).toBe(0)
    expect(JSON.parse(x.lines[1]!)).toMatchObject({ status: 'swept' })
    expect(await usdc.getFunction('balanceOf')(TREASURY)).toBe(4_000_000n)
  })
  test('a config file carrying a secret is refused; a wrong secret fails the fingerprint check', async () => {
    const bad = join(mkdtempSync(join(tmpdir(), 'dwk-cli-')), 'bad.json')
    writeFileSync(bad, JSON.stringify({ masterSecret: 'x', treasury: {}, networks: {} }))
    const x = io()
    expect(await run(['relayer-health', '--config', bad], x)).toBe(1)
    expect(x.errs[0]).toMatch(/must not contain masterSecret/)
    const y = { ...io(), env: { DEX_WALLET_SECRET: '0x' + '22'.repeat(32) } }
    expect(await run(['relayer-health', '--config', cfg], y)).toBe(1)
    expect(y.errs[0]).toMatch(/fingerprint/)
  })

  test('relayers: every family\'s relayer address, offline, derived from the secret', async () => {
    const x = io()
    expect(await run(['relayers'], x)).toBe(0)
    const rows = x.lines.map((l) => JSON.parse(l))
    expect(rows.map((r) => r.family)).toEqual(['evm', 'tron', 'solana', 'sui', 'aptos'])
    for (const r of rows) expect(r).toMatchObject({ address: kr.relayerAddress(r.family), source: 'derived' })
    const y = io()
    expect(await run(['relayers', '--family', 'tron'], y)).toBe(0)
    expect(y.lines.length).toBe(1)
  })

  test('own relayer key from DEX_WALLET_RELAYER_EVM: shown by relayers and relayer-health, and it pays for the sweep', async () => {
    const own = Wallet.createRandom()
    const x = { ...io(), env: { DEX_WALLET_SECRET: MNEMONIC, DEX_WALLET_RELAYER_EVM: own.privateKey } }
    expect(await run(['relayers', '--family', 'evm'], x)).toBe(0)
    expect(JSON.parse(x.lines[0]!)).toEqual({ family: 'evm', address: own.address, source: 'own-key' })
    expect(await run(['relayer-health', '--config', cfg], x)).toBe(0)
    expect(JSON.parse(x.lines[1]!)).toMatchObject({ networkId: 'base', address: own.address })

    await a.setBalanceFor(own.address, parseEther('1'))
    await (await usdc.getFunction('mint')(kr.deriveAddress('cli-own', 'evm'), 2_000_000n)).wait()
    await a.finalize()
    const derivedBefore = await a.provider.getBalance(kr.relayerAddress('evm'))
    const ownBefore = await a.provider.getBalance(own.address)
    expect(await run(['sweep', 'cli-own', '--asset', 'base:USDC', '--config', cfg, '--execute'], x)).toBe(0)
    expect(JSON.parse(x.lines[2]!)).toMatchObject({ status: 'swept' })
    expect(await a.provider.getBalance(own.address)).toBeLessThan(ownBefore)
    expect(await a.provider.getBalance(kr.relayerAddress('evm'))).toBe(derivedBefore)
  })

  test('relayer keys are refused in the config file and on the command line', async () => {
    const bad = join(mkdtempSync(join(tmpdir(), 'dwk-cli-')), 'bad-relayer.json')
    writeFileSync(bad, JSON.stringify({ treasury: {}, networks: {}, relayer: { evm: { key: 'x' } } }))
    const x = io()
    expect(await run(['relayer-health', '--config', bad], x)).toBe(1)
    expect(x.errs[0]).toMatch(/must not contain relayer keys/)
    expect(await run(['relayers', '--family', '0x' + '33'.repeat(32)], x)).toBe(2)
    // a 0.1.0-style config with relayer 'master' still works
    const ok = join(mkdtempSync(join(tmpdir(), 'dwk-cli-')), 'master.json')
    writeFileSync(ok, JSON.stringify({ treasury: { evm: TREASURY }, networks: { base: { rpc: [a.url] } }, relayer: { evm: 'master' } }))
    const y = io()
    expect(await run(['relayer-health', '--config', ok], y)).toBe(0)
    expect(JSON.parse(y.lines[0]!)).toMatchObject({ address: kr.relayerAddress('evm') })
  })
})
