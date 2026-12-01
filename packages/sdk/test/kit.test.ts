import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, Wallet, parseEther } from 'ethers'
import { ConfigError, Dwp1Keyring, FingerprintMismatchError, Registry, type DepositEvent, type IndexerAdapter, type RawTransfer } from '@dex-wallet/core'
import { createWalletKit, type Logger, type WatchOptions } from '../src/index.js'
import { installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' // NEVER FUND
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const TREASURY = Wallet.createRandom().address
const USDC = Registry.builtin().getAsset('base:USDC').address!
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let a: Anvil
let usdc: Contract

const base = () => ({
  masterSecret: MNEMONIC,
  treasury: { evm: TREASURY },
  networks: { base: { rpc: [a.url] } },
  sweeperOptions: { base: { receiptPollMs: 50 } },
})

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, USDC, 'USDC', 6)
  await (await usdc.getFunction('mint')(kr.deriveAddress('supply', 'evm'), 1n)).wait()
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('100'))
  await a.finalize()
}, 120_000)
afterAll(async () => { await a?.stop() })

describe('createWalletKit', () => {
  test('verifies the registry against chain (strict) before returning; dynamic adapter import', async () => {
    const kit = await createWalletKit(base()) // no adapters injected: loads @dex-wallet/chain-evm
    expect(kit.lastVerification).toMatchObject({ ok: true, checked: ['base:USDC'] })
    expect(kit.fingerprint()).toBe(kr.fingerprint())
    expect(kit.getDepositAddresses('u1')).toEqual({ evm: kr.deriveAddress('u1', 'evm') }) // only enabled families
    expect(kit.getRelayerAddresses()).toEqual({ evm: kr.relayerAddress('evm') })
    kit.destroy()
  })

  test('no implicit treasury (a family without one is never swept); fingerprint mismatch; platform gas needs deposit detection; create2 is v2', async () => {
    const noTreasury = await createWalletKit({ ...base(), treasury: {} })
    expect(noTreasury.getSweeping()).toEqual({ base: 'no-treasury' }) // never a fallback destination
    await expect(createWalletKit({ ...base(), treasury: { evm: TREASURY.toLowerCase() } })).rejects.toThrow(/checksum/)
    await expect(createWalletKit({ ...base(), expectedFingerprint: '00000000' })).rejects.toBeInstanceOf(FingerprintMismatchError)
    await expect(createWalletKit({ ...base(), gasCostBorneBy: 'platform' })).rejects.toThrow(/on-deposit/)
    await expect(createWalletKit({ ...base(), addressMode: 'create2' })).rejects.toThrow(/v2/)
  })

  test('an enabled family whose chain package is not installed fails clearly', async () => {
    const err = await createWalletKit({ ...base(), treasury: { evm: TREASURY, solana: kr.deriveAddress('t', 'solana') }, networks: { ...base().networks, solana: { rpc: ['https://example.invalid'] } } }).catch((e) => e)
    expect(err).toBeInstanceOf(ConfigError)
    expect(err.message).toMatch(/@dex-wallet\/chain-solana is not installed/)
  })

  test('withNetworks returns a new kit; the old one is untouched', async () => {
    const kit = await createWalletKit(base())
    const next = await kit.withNetworks({ base: { rpc: [a.url] } }, { 'base:USDC': { enabled: false } })
    expect(next).not.toBe(kit)
    expect(kit.registry.isEnabled('base:USDC')).toBe(true)
    expect(next.registry.isEnabled('base:USDC')).toBe(false)
  })

  test('the logger gets allowlisted fields only — never secrets, never whole objects', async () => {
    const lines: string[] = []
    const logger: Logger = { info: (m, f) => lines.push(m + JSON.stringify(f)), warn: (m, f) => lines.push(m + JSON.stringify(f)), error: (m, f) => lines.push(m + JSON.stringify(f)) }
    const kit = await createWalletKit({ ...base(), logger, limits: { relayer: { base: { low: parseEther('1000'), critical: parseEther('500') } } } })
    await kit.getRelayerHealth() // emits relayer.critical
    expect(lines.some((l) => l.startsWith('relayer.critical'))).toBe(true)
    const all = lines.join('\n')
    expect(all).not.toContain('abandon')
    for (const l of lines) for (const k of Object.keys(JSON.parse(l.slice(l.indexOf('{'))))) {
      expect(['type', 'networkId', 'address', 'gasBalance', 'status', 'spentLastHour']).toContain(k)
    }
  })
})

describe('credit-on-deposit', () => {
  test('at the finality gate: each finalized deposit delivered once', async () => {
    const kit = await createWalletKit({ ...base(), creditPolicy: 'on-deposit' })
    const got = new Map<string, DepositEvent>()
    await (await usdc.getFunction('mint')(kr.deriveAddress('dep-1', 'evm'), 5_000_000n)).wait()
    const miner = setInterval(() => { void a.mine(8).catch(() => {}) }, 100)
    const stop = await kit.watch({ creditPolicy: 'on-deposit', userIds: ['dep-1'], intervalMs: 150, onDeposit: async (e) => { got.set(e.depositId, e) }, onError: () => {} })
    for (let i = 0; i < 100 && got.size === 0; i++) await sleep(100)
    await sleep(800)
    await stop()
    clearInterval(miner)
    expect([...got.values()].map((e) => [e.userId, e.amount, e.status])).toEqual([['dep-1', 5_000_000n, 'confirmed']])
  }, 60_000)

  test('before finality: pending → dropped when the deposit is reorged out (onDropped is mandatory)', async () => {
    // A push indexer that reports transfers immediately, before finality.
    let push: ((t: RawTransfer) => void) | undefined
    const indexer: IndexerAdapter = { networkId: 'base', subscribe: async (p) => { push = p.onTransfer; return () => { push = undefined } } }
    const kit = await createWalletKit({ ...base(), creditPolicy: 'on-deposit', indexers: { base: indexer } })
    const events: Array<[string, bigint]> = []
    const w: WatchOptions = {
      creditPolicy: 'on-deposit', creditBeforeFinality: true, userIds: ['dep-2'], intervalMs: 150,
      onDeposit: async (e) => { events.push([e.status, e.amount]) },
      onDropped: async (e) => { events.push([e.status, e.amount]) },
      onError: () => {},
    }
    // @ts-expect-error — creditBeforeFinality without onDropped does not compile
    const _missing: WatchOptions = { creditPolicy: 'on-deposit', creditBeforeFinality: true, userIds: [], onDeposit: async () => {}, onError: () => {} }
    void _missing
    const stop = await kit.watch(w)
    const snap = await a.provider.send('evm_snapshot', [])
    const r = await (await usdc.getFunction('mint')(kr.deriveAddress('dep-2', 'evm'), 8_000_000n)).wait()
    push!({ networkId: 'base', assetId: 'base:USDC', from: '0x0000000000000000000000000000000000000000', to: kr.deriveAddress('dep-2', 'evm'),
      amount: 8_000_000n, txHash: r.hash, eventIndex: r.logs[0].index, blockNumber: BigInt(r.blockNumber) })
    await sleep(500) // pending credit given, and seen on chain
    await a.provider.send('evm_revert', [snap]) // the reorg: the deposit block is gone
    for (let i = 0; i < 60 && events.length < 2; i++) await sleep(100)
    await stop()
    expect(events).toEqual([['pending', 8_000_000n], ['dropped', 8_000_000n]])
  }, 60_000)
})
