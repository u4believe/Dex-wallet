/**
 * P5 gate on Nile testnet (`pnpm test:network`):
 *   a USDT sweep completes with the user address holding zero TRX throughout.
 * Keys: `node scripts/nile-keys.mjs` creates .env.nile and prints the addresses to fund.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { TronWeb, providers } from 'tronweb'
import { Dwp1Keyring, Registry, verifyRegistry, type Asset, type Network, type SweepOutcome } from '@dex-wallet/core'
import { TronReader, TronSweeper } from '../src/index.js'

const ENABLED = process.env.TRON_NETWORK_TEST === '1'
const API = process.env.TRON_API ?? 'https://nile.trongrid.io'
const GENESIS = process.env.TRON_GENESIS ?? '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc' // Nile
const USDT = process.env.TRON_USDT ?? 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf' // Nile test USDT, 6 decimals
const SUN = 1_000_000n

const envFile = new URL('../.env.nile', import.meta.url)
const env: Record<string, string> = existsSync(envFile)
  ? Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => l.split('=') as [string, string]))
  : {}
const SECRET = process.env.TRON_TEST_SECRET ?? env.TRON_TEST_SECRET
const FUNDER_KEY = process.env.TRON_FUNDER_KEY ?? env.TRON_FUNDER_KEY

/** The built-in registry with Tron pointed at the test network (same ids, test contract address). */
function testRegistry(): Registry {
  const b = Registry.builtin()
  const networks: Network[] = b.networks().map((n) => (n.id === 'tron' ? { ...n, chainIdentity: GENESIS } : n))
  const assets: Asset[] = b.assets().map((a) => (a.id === 'tron:USDT' ? { ...a, address: USDT } : a))
  return new Registry(networks, assets).configure({ networks: { tron: { rpc: [API] } } })
}

const swept = (o: SweepOutcome) => {
  if (o.status !== 'swept') throw new Error(`expected swept, got ${o.status}${o.status === 'failed' ? `: ${o.error.message}` : ''}`)
  return o.result
}

describe.skipIf(!ENABLED || !SECRET || !FUNDER_KEY)('P5 gate — Tron testnet', () => {
  const kr = Dwp1Keyring.fromMasterSecret(SECRET!)
  const registry = testRegistry()
  const treasury = kr.deriveAddress('nile-treasury', 'tron')
  const sweeper = new TronSweeper({ network: registry.getNetwork('tron'), registry, keyring: kr, treasury, pollMs: 2_000, confirmTimeoutMs: 120_000 })
  const reader = sweeper.reader
  const http = () => new providers.HttpProvider(API, 120_000) // public Nile is slow; TronWeb's default is 30s
  const funder = new TronWeb({ fullNode: http(), solidityNode: http(), eventServer: http(), privateKey: FUNDER_KEY! })
  const relayer = sweeper.signer.relayerAddress
  const run = Date.now().toString(36)

  const solidUsdt = (a: string) => reader.trc20Balance(USDT, a, true)
  const until = async (check: () => Promise<boolean>, ms = 240_000) => {
    const end = Date.now() + ms
    while (!(await check())) {
      if (Date.now() > end) throw new Error('timed out waiting for solidification')
      await new Promise((r) => setTimeout(r, 3_000))
    }
  }
  const sendUsdt = async (to: string, amount: bigint) => {
    const c = await funder.contract().at(USDT)
    await c.transfer(to, amount.toString()).send({ feeLimit: 50_000_000 })
  }

  beforeAll(async () => {
    const bal = (await reader.trxBalance(relayer, false)).balance
    const canDelegate = async (type: 0 | 1) =>
      BigInt((await reader.rest.post<{ max_size?: number }>('/wallet/getcandelegatedmaxsize', { owner_address: relayer, type, visible: true })).max_size ?? 0)
    // One-off staking: energy for USDT transfers, bandwidth for the user's tx. Only the first run needs the 700 TRX.
    const needEnergyStake = (await canDelegate(1)) < 300n * SUN
    const needNetStake = (await canDelegate(0)) < 20n * SUN && !(await reader.rest.post<{ frozenV2?: Array<{ type?: string; amount?: number }> }>('/wallet/getaccount', { address: relayer, visible: true })).frozenV2?.some((f) => f.type === undefined && (f.amount ?? 0) > 0)
    const need = (needEnergyStake ? 500n : 0n) + (needNetStake ? 100n : 0n) + 50n
    if (bal < need * SUN) throw new Error(`fund the relayer ${relayer} with Nile TRX (has ${bal / SUN} TRX, needs ~${need}+)`)
    if (needEnergyStake) await sweeper.stakeForResources(500n * SUN, 'ENERGY')
    if (needNetStake) await sweeper.stakeForResources(100n * SUN, 'BANDWIDTH')
    // An activated treasury, as in production (needed to receive native TRX).
    if (!(await reader.trxBalance(treasury, false)).exists) await funder.trx.sendTransaction(treasury, 1_100_000)
  }, 300_000)
  afterAll(() => kr.destroy())

  test('verifyRegistry against the test network', async () => {
    const r = await verifyRegistry(registry, [new TronReader(registry.getNetwork('tron'), registry)])
    expect(r.checked).toEqual(['tron:USDT'])
  }, 60_000)

  test('GATE: USDT sweep via energy delegation; the user address holds zero TRX throughout', async () => {
    const userId = `nile-usdt-${run}`
    const user = kr.deriveAddress(userId, 'tron')
    const start = (await reader.getFinalizedBlock()).number
    await sendUsdt(user, 2_000_000n)
    await until(async () => (await solidUsdt(user)) === 2_000_000n)
    expect(await reader.trxBalance(user, false)).toEqual({ balance: 0n, exists: false }) // a fresh, unactivated address

    // Watch the user's TRX for the whole sweep.
    let maxTrx = 0n
    let watching = true
    const watcher = (async () => {
      while (watching) {
        const b = (await reader.trxBalance(user, false).catch(() => ({ balance: 0n }))).balance
        if (b > maxTrx) maxTrx = b
        await new Promise((r) => setTimeout(r, 1_000))
      }
    })()

    const dry = await sweeper.sweep(userId, 'tron:USDT', { dryRun: true })
    if (dry.status !== 'planned') throw new Error(dry.status)
    expect(dry.plan.strategy).toBe('tronEnergyDelegation')
    const kinds = dry.plan.txs.map((t) => (t.family === 'tron' ? `${t.purpose}:${t.contractType}${t.resource ? `:${t.resource}` : ''}` : '?'))
    console.log('  plan:', kinds.join(' → '))
    expect(kinds[0]).toBe('activate:AccountCreateContract')
    expect(kinds).toContain('delegate:DelegateResourceContract:ENERGY')
    expect(kinds).toContain('sweep:TriggerSmartContract')
    expect(kinds.some((k) => k.startsWith('drip'))).toBe(false)

    const treasuryBefore = await reader.trc20Balance(USDT, treasury, false)
    const r = swept(await sweeper.sweep(userId, 'tron:USDT'))
    watching = false
    await watcher

    // Credit comes from the sweep's own receipt. The treasury balance is NOT exclusive to us:
    // strangers send it dust (seen on Nile: an unsolicited 0.555555 USDT mid-test).
    expect(r.amountArrived).toBe(2_000_000n)
    expect((await reader.trc20Balance(USDT, treasury, false)) - treasuryBefore).toBeGreaterThanOrEqual(2_000_000n)
    expect(await reader.trc20Balance(USDT, user, false)).toBe(0n)
    expect(r.feePaidByUser).toBe(0n)
    expect(maxTrx).toBe(0n) // ← the gate
    expect((await reader.trxBalance(user, false)).balance).toBe(0n)
    // every delegation was reclaimed
    const left = await reader.rest.post<{ delegatedResource?: unknown[] }>('/wallet/getdelegatedresourcev2', { fromAddress: relayer, toAddress: user, visible: true })
    expect(left.delegatedResource ?? []).toEqual([])
    console.log(`  swept 2 USDT in ${r.txHashes.length} txs; relayer burned ${r.gasCostNative} sun (activation + bandwidth), user paid 0`)

    expect((await sweeper.sweep(userId, 'tron:USDT')).status).toBe('skipped')

    // scanTransfers sees the deposit
    await until(async () => (await reader.getFinalizedBlock()).number > start + 5n)
    const scan = await reader.scanTransfers({ addresses: [user], fromBlock: start, assetIds: ['tron:USDT'] })
    expect(scan.transfers.some((t) => t.to === user && t.amount === 2_000_000n)).toBe(true)

    // A second deposit the same day. The address has spent most of its free bandwidth; unless the
    // relayer can delegate bandwidth, the sweep must DEFER — never fall back to giving the user TRX.
    await sendUsdt(user, 1_000_000n)
    await until(async () => (await solidUsdt(user)) === 1_000_000n)
    const second = await sweeper.sweep(userId, 'tron:USDT')
    console.log(`  second same-day deposit: ${second.status}${second.status === 'skipped' ? ` (${second.reason})` : ''}`)
    if (second.status === 'skipped') expect(second.reason).toBe('awaiting-resources')
    else {
      const r2 = swept(second)
      expect(r2.strategy).toBe('tronEnergyDelegation')
      expect(r2.amountArrived).toBe(1_000_000n)
    }
    expect((await reader.trxBalance(user, false)).balance).toBe(0n)
  }, 900_000)

  test('fallback: TRX drip (user burns the dripped TRX for energy)', async () => {
    const userId = `nile-drip-${run}`
    const user = kr.deriveAddress(userId, 'tron')
    await sendUsdt(user, 1_500_000n)
    await until(async () => (await solidUsdt(user)) === 1_500_000n)
    const r = swept(await sweeper.sweep(userId, 'tron:USDT', { strategy: 'tronDrip' }))
    expect(r.amountArrived).toBe(1_500_000n)
    expect(r.txHashes).toHaveLength(2) // drip, then the user's transfer
    // Nile's test USDT sets consume_user_resource_percent = 0 (the deployer pays all energy), so the
    // user's burn can be 0 here. Mainnet USDT is 30% plus whatever the deployer cannot cover.
    console.log(`  drip: user burned ${r.feePaidByUser} sun; dripped ${r.gasCostNative} sun incl. relayer fees`)
  }, 600_000)

  test('native TRX: full balance to the treasury', async () => {
    const userId = `nile-trx-${run}`
    const user = kr.deriveAddress(userId, 'tron')
    await funder.trx.sendTransaction(user, 5_000_000)
    await until(async () => (await reader.trxBalance(user, true)).balance === 5_000_000n)
    const before = (await reader.trxBalance(treasury, false)).balance
    const r = swept(await sweeper.sweep(userId, 'tron:TRX'))
    expect(r.amountArrived).toBe(5_000_000n) // free daily bandwidth covers the fee
    expect((await reader.trxBalance(treasury, false)).balance - before).toBe(5_000_000n)
    expect((await reader.trxBalance(user, false)).balance).toBe(0n)
  }, 600_000)

  test('wrong network is refused (genesis)', async () => {
    const wrong = new TronReader({ ...registry.getNetwork('tron'), chainIdentity: Registry.builtin().getNetwork('tron').chainIdentity! }, registry)
    await expect(wrong.getFinalizedBlock()).rejects.toThrow(/genesis/)
  }, 30_000)
})
