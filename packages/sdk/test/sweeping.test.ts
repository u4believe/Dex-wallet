/**
 * Sweeping on/off and the optional treasury:
 * - no treasury on a family → never swept; deposits stay at each user's own address;
 *   nothing ever goes to the relayer or the master key's address
 * - with a treasury, sweeping is on by default and can be switched off/on at any time
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, Wallet, parseEther } from 'ethers'
import { ConfigError, Dwp1Keyring, Registry, type CreditEvent, type DepositEvent, type IndexerAdapter } from '@dex-wallet/core'
import { createWalletKit, type KitEvent } from '../src/index.js'
import { installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' // NEVER FUND
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const TREASURY = Wallet.createRandom().address
const USDC = Registry.builtin().getAsset('base:USDC').address!
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let a: Anvil
let usdc: Contract
const addr = (id: string) => kr.deriveAddress(id, 'evm')
const bal = async (who: string): Promise<bigint> => usdc.getFunction('balanceOf')(who)
const fund = async (id: string, amount: bigint) => { await (await usdc.getFunction('mint')(addr(id), amount)).wait() }
const base = { masterSecret: MNEMONIC, networks: { base: { rpc: [] as string[] } }, sweeperOptions: { base: { receiptPollMs: 50 } } }
const miner = () => { const t = setInterval(() => { void a.mine(8).catch(() => {}) }, 100); return () => clearInterval(t) }

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, USDC, 'USDC', 6)
  await fund('supply', 1n)
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('10'))
  base.networks.base.rpc = [a.url]
  await a.finalize()
}, 120_000)
afterAll(async () => { await a?.stop() })

describe('no treasury: deposits stay at the user addresses', () => {
  test('the kit builds; nothing is swept; nothing goes to the relayer or the master key', async () => {
    const kit = await createWalletKit(base) // no treasury at all
    expect(kit.getSweeping()).toEqual({ base: 'no-treasury' })
    await fund('stay', 9_000_000n)
    await a.finalize()
    const relayerBefore = await bal(kr.relayerAddress('evm'))
    expect(await kit.sweep('stay', { assetId: 'base:USDC' })).toEqual([{ status: 'skipped', userId: 'stay', assetId: 'base:USDC', reason: 'sweeping-off' }])
    expect(await kit.sweep('stay')).toEqual([]) // a sweep over everything skips quietly
    expect(await bal(addr('stay'))).toBe(9_000_000n) // still at the user's own address
    expect(await bal(kr.relayerAddress('evm'))).toBe(relayerBefore)
    expect(kit.getRelayerAddresses()).toEqual({}) // no relayer in play
    // balances and deposit addresses still work
    expect(kit.getDepositAddresses('stay')).toEqual({ evm: addr('stay') })
    expect((await kit.getBalances('stay')).find((b) => b.assetId === 'base:USDC')!.amount).toBe(9_000_000n)
  })

  test('switching on is refused without a treasury; credit-on-sweep is refused; reconcile has nothing to do', async () => {
    const kit = await createWalletKit(base)
    expect(() => kit.setSweeping('on', { networkId: 'base' })).toThrow(/no treasury/)
    await expect(kit.watch({ userIds: ['x'], onSweep: async () => {}, onError: () => {} })).rejects.toBeInstanceOf(ConfigError)
    await expect(kit.reconcile({ userIds: ['x'], networkId: 'base', fromBlock: 0n })).rejects.toThrow(/no treasury/)
    await expect(createWalletKit({ ...base, sweeping: { base: 'on' } })).rejects.toThrow(/no evm treasury/)
  })

  test('credit-on-deposit credits deposits that stay put; an uncovered native asset is reported, not silently missed', async () => {
    const events: KitEvent[] = []
    const kit = await createWalletKit({ ...base, creditPolicy: 'on-deposit', onEvent: (e) => events.push(e) })
    await fund('dep', 4_000_000n)
    await a.signer.sendTransaction({ to: addr('dep'), value: parseEther('0.5') }).then((t) => t.wait())
    const got = new Map<string, DepositEvent>()
    const stop = miner()
    const stopWatch = await kit.watch({ creditPolicy: 'on-deposit', userIds: ['dep'], intervalMs: 150, onDeposit: async (e) => { got.set(e.depositId, e) }, onError: () => {} })
    for (let i = 0; i < 100 && got.size === 0; i++) await sleep(100)
    await sleep(500)
    await stopWatch(); stop()
    expect([...got.values()].map((e) => [e.assetId, e.amount])).toEqual([['base:USDC', 4_000_000n]])
    expect(await bal(addr('dep'))).toBe(4_000_000n) // credited AND still at the user's address
    // native ETH has no logs in RPC-only mode: reported loudly
    expect(events).toContainEqual({ type: 'deposit.notCovered', networkId: 'base', assetIds: ['base:ETH'] })
  }, 60_000)

  test('…and a configured indexer fills that gap', async () => {
    const indexer: IndexerAdapter = {
      networkId: 'base',
      getIncoming: async (p) => ({
        transfers: p.addresses.includes(addr('dep-eth')) ? [{ networkId: 'base', assetId: 'base:ETH', from: '0x0000000000000000000000000000000000000001', to: addr('dep-eth'), amount: 5n * 10n ** 17n, txHash: '0x' + 'ee'.repeat(32), eventIndex: 0, blockNumber: 1n }] : [],
      }),
    }
    const events: KitEvent[] = []
    const kit = await createWalletKit({ ...base, creditPolicy: 'on-deposit', indexers: { base: indexer }, onEvent: (e) => events.push(e) })
    const got: DepositEvent[] = []
    const stopWatch = await kit.watch({ creditPolicy: 'on-deposit', userIds: ['dep-eth'], intervalMs: 150, onDeposit: async (e) => { got.push(e) }, onError: () => {} })
    for (let i = 0; i < 50 && got.length === 0; i++) await sleep(100)
    await stopWatch()
    expect(got.map((e) => [e.assetId, e.amount])).toEqual([['base:ETH', 5n * 10n ** 17n]])
    expect(events.some((e) => e.type === 'deposit.notCovered')).toBe(false)
  }, 30_000)

  test('adding a treasury later: withTreasury returns a kit that sweeps', async () => {
    const kit = await createWalletKit(base)
    await fund('later', 2_000_000n)
    await a.finalize()
    const next = await kit.withTreasury({ evm: TREASURY })
    expect(kit.getSweeping()).toEqual({ base: 'no-treasury' }) // the old kit is untouched
    expect(next.getSweeping()).toEqual({ base: 'on' })
    const [o] = await next.sweep('later', { assetId: 'base:USDC' })
    expect(o!.status).toBe('swept')
    expect(await bal(addr('later'))).toBe(0n)
  })
})

describe('with a treasury: sweeping can be switched off and on at any time', () => {
  test('configured off, then switched on, then off again', async () => {
    const events: KitEvent[] = []
    const kit = await createWalletKit({ ...base, treasury: { evm: TREASURY }, sweeping: 'off', onEvent: (e) => events.push(e) })
    expect(kit.getSweeping()).toEqual({ base: 'off' })
    await fund('toggle', 3_000_000n)
    await a.finalize()
    expect((await kit.sweep('toggle', { assetId: 'base:USDC' }))[0]).toMatchObject({ status: 'skipped', reason: 'sweeping-off' })
    expect(await bal(addr('toggle'))).toBe(3_000_000n)
    kit.setSweeping('on')
    expect((await kit.sweep('toggle', { assetId: 'base:USDC' }))[0]!.status).toBe('swept')
    kit.setSweeping('off', { networkId: 'base' })
    expect(kit.getSweeping()).toEqual({ base: 'off' })
    expect(events.filter((e) => e.type === 'sweeping.changed').map((e) => (e as { state: string }).state)).toEqual(['on', 'off'])
  })

  test('mid-watch: while off, credits wait (nothing lost); switched back on, exactly one credit', async () => {
    const kit = await createWalletKit({ ...base, treasury: { evm: TREASURY }, sweeping: 'off' })
    await fund('watch-toggle', 6_000_000n)
    await a.finalize()
    const credits = new Map<string, CreditEvent>()
    const stop = miner()
    const stopWatch = await kit.watch({ userIds: ['watch-toggle'], intervalMs: 150, onSweep: async (e) => { credits.set(e.creditId, e) }, onError: () => {} })
    await sleep(1_500)
    expect(credits.size).toBe(0) // off: no sweep, no credit yet
    expect(await bal(addr('watch-toggle'))).toBe(6_000_000n)
    kit.setSweeping('on')
    for (let i = 0; i < 100 && credits.size === 0; i++) await sleep(100)
    await sleep(800)
    await stopWatch(); stop()
    expect([...credits.values()].map((c) => [c.userId, c.amount])).toEqual([['watch-toggle', 6_000_000n]])
  }, 60_000)
})
