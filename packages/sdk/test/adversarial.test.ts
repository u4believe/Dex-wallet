/**
 * P7 gate: the spec's adversarial suite, against a local anvil chain acting as Base
 * (chain id 8453) with the test token installed at the real base:USDC address.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { Contract, Wallet, getAddress, parseEther } from 'ethers'
import {
  Dwp1Keyring, NonceStalledError, Registry, RegistryVerificationError, WebhookSignatureError,
  type Asset, type CreditEvent, type IndexerAdapter, type RawTransfer, type SweepOutcome,
} from '@dex-wallet/core'
import { EvmSweeper, type EvmSweeperOptions } from '@dex-wallet/chain-evm'
import { Orchestrator, type KitEvent } from '../src/index.js'
import { deploy, installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

// NEVER FUND: public test mnemonic, local chain only.
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const TREASURY = Wallet.createRandom().address
const USDC = Registry.builtin().getAsset('base:USDC').address!
const ONE = 1_000_000n
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let a: Anvil
let usdc: Contract
let registry: Registry
const events: KitEvent[] = []
const errors: unknown[] = []
const addr = (id: string) => kr.deriveAddress(id, 'evm')
const sweeperFor = (r: Registry, extra: Partial<EvmSweeperOptions> = {}) =>
  new EvmSweeper({ network: r.getNetwork('base'), registry: r, keyring: kr, treasury: TREASURY, receiptPollMs: 50, ...extra })
const kitFor = (extra: Partial<ConstructorParameters<typeof Orchestrator>[0]> = {}, sweeper = sweeperFor(registry)) =>
  new Orchestrator({ registry, keyring: kr, sweepers: [sweeper], onEvent: (e) => events.push(e), ...extra })
const fund = async (id: string, amount: bigint) => { await (await usdc.getFunction('mint')(addr(id), amount)).wait() }
const treasuryUsdc = async (): Promise<bigint> => usdc.getFunction('balanceOf')(TREASURY)
const swept = (outs: SweepOutcome[]) => outs.filter((o) => o.status === 'swept')
/** Background miner so finality (latest − 64 on anvil) keeps moving while watch() waits. */
const miner = () => { const t = setInterval(() => { void a.mine(8).catch(() => {}) }, 100); return () => clearInterval(t) }

/** The developer's ledger: the spec's `credits` table, primary key credit_id, insert-or-nothing. */
class Ledger {
  readonly rows = new Map<string, CreditEvent>()
  credit(e: CreditEvent): boolean {
    if (this.rows.has(e.creditId)) return false
    this.rows.set(e.creditId, e)
    return true
  }
  isCredited = async (ids: string[]) => new Set(ids.filter((id) => this.rows.has(id)))
}

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, USDC, 'USDC', 6)
  registry = Registry.builtin().configure({ networks: { base: { rpc: [a.url] } } })
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('100'))
  await a.finalize()
}, 120_000)
afterAll(async () => { await a?.stop() })

describe('circuit breaker and economic gate', () => {
  test('flood of dust deposits: breaker trips, relayer spend stays under the hourly cap', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `dust-${i}`)
    for (const id of ids) await fund(id, ONE + 500_000n) // just over minAmount: individually "worth" sweeping
    await a.finalize()
    // A cap that fits only a few worst-case sweeps.
    const probe = await sweeperFor(registry).sweep(ids[0]!, 'base:USDC', { dryRun: true })
    const worst = probe.status === 'planned' ? probe.plan.maxRelayerCostNative : 0n
    expect(worst).toBeGreaterThan(0n)
    const cap = worst * 3n + worst / 2n
    const kit = kitFor({ limits: { relayerSpendPerHour: { base: cap } } })
    const relayerBefore = await a.provider.getBalance(kr.relayerAddress('evm'))
    const outs: SweepOutcome[] = []
    for await (const o of kit.sweepAll({ userIds: ids, concurrency: 4 })) outs.push(o)
    const done = outs.filter((o) => o.assetId === 'base:USDC' && o.status === 'swept')
    const open = outs.filter((o) => o.status === 'skipped' && o.reason === 'circuit-open')
    expect(done.length).toBeLessThanOrEqual(3)
    expect(open.length).toBeGreaterThan(0)
    const spent = relayerBefore - (await a.provider.getBalance(kr.relayerAddress('evm')))
    expect(spent).toBeLessThanOrEqual(cap)
    expect(events.some((e) => e.type === 'circuit.open')).toBe(true)
  })

  test('economic gate: a sweep worth less than its gas × multiple is skipped', async () => {
    await fund('cheap', 2n * ONE)
    await a.finalize()
    const kit = kitFor({ priceSource: { usdPrice: async (id) => (id === 'base:USDC' ? '1.00' : id === 'base:ETH' ? '100000000' : undefined) } })
    const outs = await kit.sweep('cheap', { assetId: 'base:USDC' })
    expect(outs[0]).toMatchObject({ status: 'skipped', reason: 'below-profit-threshold' })
    // with no price source the gate does not guess: minAmount alone decides
    expect((await kitFor().sweep('cheap', { assetId: 'base:USDC' }))[0]!.status).toBe('swept')
  })

  test('relayer at critical balance: sweeping stops and relayer.critical is emitted', async () => {
    await fund('crit', 5n * ONE)
    await a.finalize()
    const kit = kitFor({ limits: { relayer: { base: { low: parseEther('1000'), critical: parseEther('500') } } } })
    const outs = await kit.sweep('crit', { assetId: 'base:USDC' })
    expect(outs[0]).toMatchObject({ status: 'skipped', reason: 'circuit-open' })
    expect(events.some((e) => e.type === 'relayer.critical')).toBe(true)
    const [h] = await kit.getRelayerHealth()
    expect(h).toMatchObject({ networkId: 'base', status: 'critical' })
  })
})

describe('credits', () => {
  test('a failing credit handler is retried; the loop never advances past it; exactly one credit', async () => {
    await fund('retry', 7n * ONE)
    await a.finalize()
    const ledger = new Ledger()
    let failures = 2
    const stopMiner = miner()
    const kit = kitFor()
    const stop = await kit.watch({
      userIds: ['retry'], intervalMs: 100, retry: { initialMs: 50 },
      onSweep: async (e) => {
        if (failures-- > 0) throw new Error('db unavailable')
        ledger.credit(e)
      },
      onError: (e) => errors.push(e),
    })
    for (let i = 0; i < 200 && ledger.rows.size === 0; i++) await sleep(100)
    await stop()
    stopMiner()
    expect([...ledger.rows.values()].map((r) => [r.userId, r.amount])).toEqual([['retry', 7n * ONE]])
    expect(events.filter((e) => e.type === 'credit.retry').length).toBe(2)
  })
})

describe('webhooks', () => {
  const SECRET = utf8ToBytes('test-webhook-secret')
  /** A test indexer: HMAC-SHA256 over the raw body, checked BEFORE parsing. */
  const indexer: IndexerAdapter = {
    networkId: 'base',
    parseWebhook: async (req) => {
      const want = bytesToHex(hmac(sha256, SECRET, req.rawBody))
      if (req.headers['x-signature'] !== want) throw new WebhookSignatureError()
      const body = JSON.parse(new TextDecoder().decode(req.rawBody)) as Array<Omit<RawTransfer, 'amount' | 'blockNumber'> & { amount: string; blockNumber: string }>
      return body.map((t) => ({ ...t, amount: BigInt(t.amount), blockNumber: BigInt(t.blockNumber) }))
    },
  }
  const sign = (body: string) => ({ headers: { 'x-signature': bytesToHex(hmac(sha256, SECRET, utf8ToBytes(body))) }, rawBody: utf8ToBytes(body) })
  let deposit: { txHash: string; eventIndex: number; blockNumber: bigint }

  beforeAll(async () => {
    const tx = await usdc.getFunction('mint')(addr('wh'), 3n * ONE)
    const r = await tx.wait()
    deposit = { txHash: r.hash, eventIndex: r.logs[0].index, blockNumber: BigInt(r.blockNumber) }
  })
  const hint = (amount: bigint, ts = Math.floor(Date.now() / 1000)) => JSON.stringify([{
    networkId: 'base', assetId: 'base:USDC', from: '0x0000000000000000000000000000000000000000', to: addr('wh'),
    amount: amount.toString(), txHash: deposit.txHash, eventIndex: deposit.eventIndex, blockNumber: deposit.blockNumber.toString(), timestamp: ts,
  }])

  test('reorg/finality: before the finality gate, no deposit event at all', async () => {
    const kit = kitFor({ indexers: { base: indexer } })
    expect(await kit.handleWebhook('base', sign(hint(3n * ONE)), { userIds: ['wh'] })).toEqual([])
  })

  test('inflated amount: the chain amount wins', async () => {
    await a.finalize()
    const kit = kitFor({ indexers: { base: indexer } })
    const [e] = await kit.handleWebhook('base', sign(hint(1_000_000n * ONE)), { userIds: ['wh'] })
    expect(e).toMatchObject({ userId: 'wh', assetId: 'base:USDC', amount: 3n * ONE, status: 'confirmed' })
  })

  test('duplicate delivery: exactly one credit', async () => {
    const kit = kitFor({ indexers: { base: indexer } })
    const seen = new Set<string>()
    let credited = 0
    for (let i = 0; i < 3; i++) {
      for (const e of await kit.handleWebhook('base', sign(hint(3n * ONE)), { userIds: ['wh'] })) {
        if (!seen.has(e.depositId)) { seen.add(e.depositId); credited++ }
      }
    }
    expect(credited).toBe(1)
  })

  test('forged signature: rejected, nothing processed; stale delivery dropped', async () => {
    const kit = kitFor({ indexers: { base: indexer } })
    const body = hint(3n * ONE)
    await expect(kit.handleWebhook('base', { headers: { 'x-signature': 'f'.repeat(64) }, rawBody: utf8ToBytes(body) }, { userIds: ['wh'] }))
      .rejects.toBeInstanceOf(WebhookSignatureError)
    expect(events.some((e) => e.type === 'webhook.rejected')).toBe(true)
    expect(await kit.handleWebhook('base', sign(hint(3n * ONE, Math.floor(Date.now() / 1000) - 3600)), { userIds: ['wh'] })).toEqual([])
  })
})

describe('chain-level faults', () => {
  test('airdropped token whose transfer reverts: ignored; the sweep loop continues', async () => {
    const poison = await deploy(a, 'PoisonToken')
    await (await poison.getFunction('airdrop')(addr('poisoned'), 10n ** 24n)).wait()
    await fund('poisoned', 4n * ONE)
    await a.finalize()
    const outs = await kitFor().sweep('poisoned')
    expect(outs.map((o) => o.assetId).sort()).toEqual(['base:ETH', 'base:USDC']) // only registry assets, ever
    expect(swept(outs).map((o) => o.assetId)).toContain('base:USDC')
  })

  test('nonce gap: a stuck relayer tx is resubmitted at the same nonce with a higher fee', async () => {
    await fund('stuck', 6n * ONE)
    await a.finalize()
    const replaced: Array<{ nonce: bigint; maxFeePerGas: bigint }> = []
    const sweeper = sweeperFor(registry, { stuckAfterMs: 400, onReplacement: (e) => replaced.push(e) })
    await a.provider.send('evm_setAutomine', [false])
    try {
      const pending = sweeper.sweep('stuck', 'base:USDC')
      for (let i = 0; i < 60 && replaced.length === 0; i++) await sleep(100) // stuck: nothing is mined
      expect(replaced.length).toBeGreaterThan(0)
      await a.provider.send('evm_setAutomine', [true])
      await a.mine(1)
      const out = await pending
      expect(out.status).toBe('swept')
      // the replacement, not the original, was mined: same nonce, higher fee
      const r = (await a.provider.getTransactionReceipt((out as Extract<SweepOutcome, { status: 'swept' }>).result.txHashes[0]!))!
      const tx = (await a.provider.getTransaction(r.hash))!
      expect(BigInt(tx.nonce)).toBe(replaced[0]!.nonce)
      expect(tx.maxFeePerGas).toBe(replaced[replaced.length - 1]!.maxFeePerGas)
    } finally {
      await a.provider.send('evm_setAutomine', [true])
    }
  })

  test('another sender moves the relayer nonce: the next sweep refuses loudly (one process per relayer)', async () => {
    const sweeper = sweeperFor(registry)
    await fund('nonce-a', 2n * ONE); await fund('nonce-b', 2n * ONE)
    await a.finalize()
    expect((await sweeper.sweep('nonce-a', 'base:USDC')).status).toBe('swept')
    const relayerKey = kr.withRelayerKey('evm', (k) => '0x' + bytesToHex(k.privateKey))
    await (await new Wallet(relayerKey, a.provider).sendTransaction({ to: TREASURY, value: 1n })).wait() // a second "process"
    const out = await sweeper.sweep('nonce-b', 'base:USDC')
    expect(out.status).toBe('failed')
    expect(out.status === 'failed' && out.error).toBeInstanceOf(NonceStalledError)
    expect((await sweeper.sweep('nonce-b', 'base:USDC')).status).toBe('swept') // resynced after the refusal
  })

  test('registry decimals disagreeing with chain: strict verification throws at startup', async () => {
    const bad = await deploy(a, 'Bytes32Symbol') // reports 18 decimals
    const asset: Asset = {
      id: 'base:BAD', symbol: 'BAD', networkId: 'base', kind: 'erc20', address: getAddress(await bad.getAddress()), decimals: 6,
      issuance: 'native', sweep: { strategies: ['gasDrip'], minAmount: 1n }, enabled: true, source: { kind: 'explorer' },
    }
    const r2 = Registry.builtin().extend({ assets: [asset] }).configure({ networks: { base: { rpc: [a.url] } } })
    const kit = new Orchestrator({ registry: r2, keyring: kr, sweepers: [sweeperFor(r2)] })
    await expect(kit.verifyRegistry()).rejects.toBeInstanceOf(RegistryVerificationError)
    await expect(kitFor().verifyRegistry()).resolves.toMatchObject({ ok: true })
  })
})

describe('crash and resume (a real process, SIGKILLed)', () => {
  const child = (mode: string, userId: string) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL('./crash-child.mjs', import.meta.url))], {
      env: { ...process.env, RPC: a.url, MNEMONIC, TREASURY, USER_ID: userId, MODE: mode }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const seen = (line: string) => new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`child never printed ${line}`)), 60_000)
      p.stdout.on('data', (d: Buffer) => { if (d.toString().includes(line)) { clearTimeout(t); resolve() } })
    })
    return { p, seen }
  }
  const resume = async (userId: string, ledger: Ledger) => {
    const stopMiner = miner()
    const kit = kitFor()
    const stop = await kit.watch({
      userIds: [userId], intervalMs: 200,
      onSweep: async (e) => { ledger.credit(e) },
      onError: (e) => errors.push(e),
      recovery: { lookbackBlocks: { base: 5_000n }, isCredited: ledger.isCredited },
    })
    for (let i = 0; i < 300 && ledger.rows.size === 0; i++) await sleep(100)
    await sleep(1_500) // let any duplicate surface
    await stop()
    stopMiner()
  }

  test('killed mid-sweep (drip sent, transfer not): the restart completes it and credits exactly once', async () => {
    const id = 'crash-mid'
    await fund(id, 9n * ONE)
    await a.finalize()
    const before = await treasuryUsdc()
    const c = child('mid-sweep', id)
    await c.seen('BEFORE_TRANSFER')
    c.p.kill('SIGKILL')
    expect(await a.provider.getBalance(addr(id))).toBeGreaterThan(0n) // the drip landed
    const ledger = new Ledger()
    await resume(id, ledger)
    expect([...ledger.rows.values()].map((r) => [r.userId, r.amount])).toEqual([[id, 9n * ONE]])
    expect((await treasuryUsdc()) - before).toBe(9n * ONE)
    expect(await usdc.getFunction('balanceOf')(addr(id))).toBe(0n)
  }, 180_000)

  test('killed after the sweep, before the credit: reconcile recovers it, credited exactly once', async () => {
    const id = 'crash-credit'
    await fund(id, 11n * ONE)
    await a.finalize()
    const stopMiner = miner() // the child waits for finality before crediting
    const c = child('before-credit', id)
    await c.seen('CREDITING')
    c.p.kill('SIGKILL')
    stopMiner()
    expect(await usdc.getFunction('balanceOf')(addr(id))).toBe(0n) // swept on chain, never credited
    const ledger = new Ledger()
    await resume(id, ledger)
    const rows = [...ledger.rows.values()]
    expect(rows.map((r) => [r.userId, r.amount, r.source])).toEqual([[id, 11n * ONE, 'reconcile']])
    // and a second restart adds nothing
    await resume(id, ledger)
    expect(ledger.rows.size).toBe(1)
  }, 180_000)
})

test('no secret material in any emitted error or event', () => {
  const seed = kr.withRelayerKey('evm', (k) => bytesToHex(k.privateKey))
  const dump = JSON.stringify([events, errors.map((e) => (e instanceof Error ? { m: e.message, s: e.stack } : e))], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
  expect(dump).not.toContain('abandon abandon')
  expect(dump).not.toContain(seed)
})
