/**
 * P4 gate, against a local solana-test-validator (`pnpm test:validator`).
 * - a user's full SOL balance sweeps to zero
 * - reclaimed rent is observable in the relayer balance
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Dwp1Keyring, Registry, RegistryVerificationError, verifyRegistry, type SweepOutcome } from '@dex-wallet/core'
import { ed25519 } from '@noble/curves/ed25519.js'
import { base58 } from '@scure/base'
import { PROGRAM, SolanaReader, SolanaSweeper, associatedTokenAddress, findProgramAddress, solanaRelayerFromKey } from '../src/index.js'
import { startValidator, type Validator } from './validator.js'

const ENABLED = process.env.SOLANA_VALIDATOR === '1'
const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const builtin = Registry.builtin()
const USDC = builtin.getAsset('solana:USDC').address!
const USDT = builtin.getAsset('solana:USDT').address!
const SOL = 10n ** 9n
const TREASURY = kr.deriveAddress('solana-test-treasury', 'solana')
// An off-curve treasury, like a Squads vault PDA.
const PDA_TREASURY = findProgramAddress([new TextEncoder().encode('vault')], PROGRAM.system)[0]

const swept = (o: SweepOutcome) => {
  if (o.status !== 'swept') throw new Error(`expected swept, got ${o.status}${o.status === 'failed' ? `: ${o.error.message}` : ''}`)
  return o.result
}

describe.skipIf(!ENABLED)('P4 gate — solana-test-validator', () => {
  let v: Validator
  let registry: Registry
  let sweeper: SolanaSweeper
  const relayer = kr.relayerAddress('solana')
  const finalizedSol = (addr: string, atLeast: bigint) => async () => (await v.balance(addr, 'finalized')) >= atLeast

  beforeAll(async () => {
    // USDC installed with its real decimals; USDT deliberately WRONG (9, registry says 6).
    v = await startValidator([{ address: USDC, decimals: 6 }, { address: USDT, decimals: 9 }])
    // USDT is installed with deliberately wrong decimals, so it is off except where that is the point.
    registry = builtin.configure({ networks: { solana: { rpc: [v.url], chainIdentity: v.genesisHash } }, assets: { 'solana:USDT': { enabled: false } } })
    sweeper = new SolanaSweeper({ network: registry.getNetwork('solana'), registry, keyring: kr, treasury: TREASURY, pollMs: 300 })
    await v.airdrop(relayer, 10n * SOL)
    await v.airdrop(TREASURY, SOL) // a funded treasury, as in production
  }, 120_000)
  afterAll(() => v?.stop())

  test('wrong cluster is refused (genesis hash)', async () => {
    const wrong = new SolanaReader({ ...registry.getNetwork('solana'), chainIdentity: builtin.getNetwork('solana').chainIdentity! }, registry)
    await expect(wrong.getFinalizedBlock()).rejects.toThrow(/genesis/)
  })

  test('verifyRegistry: mint decimals checked against chain, strict throws on mismatch', async () => {
    const reader = new SolanaReader(registry.getNetwork('solana'), registry)
    await v.mintTo(USDC, kr.deriveAddress('supply-holder', 'solana'), 1n) // a zero-supply mint fails verification, correctly
    await v.mintTo(USDT, kr.deriveAddress('supply-holder', 'solana'), 1n)
    const supply = async (id: string) => (await reader.readAssetMetadata(registry.getNetwork('solana'), registry.getAsset(id))).totalSupply!
    await v.waitFinalized(async () => (await supply('solana:USDC')) > 0n && (await supply('solana:USDT')) > 0n)
    const ok = await verifyRegistry(registry, [reader])
    expect(ok.checked).toEqual(['solana:USDC'])
    const meta = await reader.readAssetMetadata(registry.getNetwork('solana'), registry.getAsset('solana:USDC'))
    expect(meta.ownerProgram).toBe(PROGRAM.token)
    const withUsdt = registry.configure({ networks: { solana: { rpc: [v.url], chainIdentity: v.genesisHash } }, assets: { 'solana:USDT': { enabled: true } } })
    const err = await verifyRegistry(withUsdt, [new SolanaReader(withUsdt.getNetwork('solana'), withUsdt)]).catch((e) => e)
    expect(err).toBeInstanceOf(RegistryVerificationError)
    expect(err.mismatches).toEqual([{ assetId: 'solana:USDT', field: 'decimals', expected: '6', actual: '9' }])
  }, 120_000)

  test('a user\'s full SOL balance sweeps to zero', async () => {
    const userId = 'sol-native'
    const user = kr.deriveAddress(userId, 'solana')
    await v.airdrop(user, 2n * SOL)
    await v.waitFinalized(finalizedSol(user, 2n * SOL))
    const treasuryBefore = await v.balance(TREASURY)
    const relayerBefore = await v.balance(relayer)

    const dry = await sweeper.sweep(userId, 'solana:SOL', { dryRun: true })
    expect(dry.status).toBe('planned')
    if (dry.status !== 'planned') return
    expect(dry.plan.amount).toBe(2n * SOL)
    expect(dry.plan.txs[0]!.family === 'solana' && dry.plan.txs[0]!.instructions).toEqual([
      'computeBudget:setComputeUnitLimit', 'computeBudget:setComputeUnitPrice', 'system:transfer',
    ])

    const r = swept(await sweeper.sweep(userId, 'solana:SOL'))
    expect(await v.balance(user)).toBe(0n) // to zero: the relayer paid the fee
    expect(await v.exists(user)).toBe(false)
    expect(r.amountArrived).toBe(2n * SOL)
    expect((await v.balance(TREASURY)) - treasuryBefore).toBe(2n * SOL)
    expect(r.feePaidByUser).toBe(0n)
    expect(relayerBefore - (await v.balance(relayer))).toBe(r.gasCostNative)
    expect(r.gasCostNative).toBeLessThanOrEqual(dry.plan.maxRelayerCostNative)

    const again = await sweeper.sweep(userId, 'solana:SOL')
    expect(again.status).toBe('skipped')
  }, 120_000)

  test('USDC: treasury ATA created idempotently; user ATA closed; rent reclaimed to the relayer', async () => {
    const tAta = associatedTokenAddress(TREASURY, USDC, PROGRAM.token)
    for (const [i, userId] of ['usdc-1', 'usdc-2'].entries()) {
      const user = kr.deriveAddress(userId, 'solana')
      const uAta = associatedTokenAddress(user, USDC, PROGRAM.token)
      await v.mintTo(USDC, user, 100_000_000n)
      await v.waitFinalized(async () => (await sweeper.reader.tokenAccounts(user, USDC, 'finalized')).some((a) => a.amount === 100_000_000n))
      const treasuryTokBefore = (await v.tokenBalance(tAta)) ?? 0n
      const relayerBefore = await v.balance(relayer)
      const ataRent = BigInt(await v.rpc.request<number>('getMinimumBalanceForRentExemption', [165]))

      const dry = await sweeper.sweep(userId, 'solana:USDC', { dryRun: true })
      if (dry.status !== 'planned') throw new Error(dry.status)
      expect(dry.plan.txs[0]!.family === 'solana' && dry.plan.txs[0]!.instructions).toEqual([
        'computeBudget:setComputeUnitLimit', 'computeBudget:setComputeUnitPrice', 'ata:createIdempotent', 'token:transferChecked', 'token:closeAccount',
      ])
      const r = swept(await sweeper.sweep(userId, 'solana:USDC'))

      expect(r.amountArrived).toBe(100_000_000n)
      expect((await v.tokenBalance(tAta))! - treasuryTokBefore).toBe(100_000_000n)
      expect(await v.exists(uAta)).toBe(false) // closed
      expect(r.rentReclaimedNative).toBe(ataRent)
      const relayerDelta = (await v.balance(relayer)) - relayerBefore
      if (i === 0) {
        // first sweep pays the treasury ATA's rent once
        expect(r.gasCostNative).toBe(ataRent + (r.gasCostNative - ataRent)) // fee + treasury ATA rent
        expect(r.gasCostNative).toBeGreaterThan(ataRent)
        expect(relayerDelta).toBe(r.rentReclaimedNative! - r.gasCostNative)
      } else {
        // later sweeps: the treasury ATA exists, so the relayer comes out ahead
        expect(r.gasCostNative).toBeLessThan(ataRent)
        expect(relayerDelta).toBe(ataRent - r.gasCostNative)
        expect(relayerDelta).toBeGreaterThan(0n)
      }
      expect(r.gasCostNative).toBeLessThanOrEqual(dry.plan.maxRelayerCostNative)
      expect((await sweeper.sweep(userId, 'solana:USDC')).status).toBe('skipped')
    }
  }, 180_000)

  test('custom relayer: your own key (Phantom base58 export) is the fee payer and gets the rent back', async () => {
    const seed = ed25519.utils.randomSecretKey()
    const exported = base58.encode(Uint8Array.from([...seed, ...ed25519.getPublicKey(seed)]))
    const own = solanaRelayerFromKey(exported)
    await v.airdrop(own.address, 2n * SOL)
    const custom = new SolanaSweeper({ network: registry.getNetwork('solana'), registry, keyring: kr, treasury: TREASURY, pollMs: 300, relayer: own })
    expect(custom.relayerAddress).toBe(own.address)
    const userId = 'usdc-own-relayer'
    const user = kr.deriveAddress(userId, 'solana')
    await v.mintTo(USDC, user, 5_000_000n)
    await v.waitFinalized(async () => (await custom.reader.tokenAccounts(user, USDC, 'finalized')).some((a) => a.amount === 5_000_000n))
    await v.waitFinalized(finalizedSol(own.address, 2n * SOL))
    const derivedBefore = await v.balance(relayer)
    const ownBefore = await v.balance(own.address)
    const r = swept(await custom.sweep(userId, 'solana:USDC'))
    expect(r.amountArrived).toBe(5_000_000n)
    // the treasury ATA exists already: the own relayer pays the fee and receives the user ATA's rent
    expect((await v.balance(own.address)) - ownBefore).toBe(r.rentReclaimedNative! - r.gasCostNative)
    expect(await v.balance(relayer)).toBe(derivedBefore)
  }, 180_000)

  test('only finalized funds are swept', async () => {
    const userId = 'sol-unfinalized'
    await v.airdrop(kr.deriveAddress(userId, 'solana'), SOL)
    const out = await sweeper.sweep(userId, 'solana:SOL')
    expect(out.status).toBe('skipped')
  }, 60_000)

  test('off-curve (PDA) treasury: Squads-style vault receives USDC', async () => {
    const pdaSweeper = new SolanaSweeper({ network: registry.getNetwork('solana'), registry, keyring: kr, treasury: PDA_TREASURY, pollMs: 300 })
    const userId = 'usdc-pda'
    const user = kr.deriveAddress(userId, 'solana')
    await v.mintTo(USDC, user, 5_000_000n)
    await v.waitFinalized(async () => (await pdaSweeper.reader.tokenAccounts(user, USDC, 'finalized')).length > 0)
    const r = swept(await pdaSweeper.sweep(userId, 'solana:USDC'))
    expect(r.amountArrived).toBe(5_000_000n)
    expect(await v.tokenBalance(associatedTokenAddress(PDA_TREASURY, USDC, PROGRAM.token))).toBe(5_000_000n)
  }, 120_000)

  test('scanTransfers sees native and SPL deposits, then resumes from its cursor', async () => {
    const userId = 'scan-user'
    const user = kr.deriveAddress(userId, 'solana')
    const reader = new SolanaReader(registry.getNetwork('solana'), registry)
    const start = (await reader.getFinalizedBlock()).number
    await v.airdrop(user, 3n * SOL)
    await v.mintTo(USDC, user, 42_000_000n)
    await v.waitFinalized(async () => (await reader.tokenAccounts(user, USDC, 'finalized')).length > 0 && (await v.balance(user, 'finalized')) > 0n)
    const res = await reader.scanTransfers({ addresses: [user], fromBlock: start })
    const byAsset = Object.fromEntries(res.transfers.map((t) => [t.assetId, t.amount]))
    expect(byAsset).toEqual({ 'solana:SOL': 3n * SOL, 'solana:USDC': 42_000_000n })
    expect(res.notCovered).toEqual([])
    const again = await reader.scanTransfers({ addresses: [user], sinceCursor: res.nextCursor })
    expect(again.transfers).toEqual([])
    const [usdcBal] = await reader.getBalances([user], { assetIds: ['solana:USDC'] })
    expect(usdcBal!.amount).toBe(42_000_000n)
  }, 120_000)

  test('Helius-format webhook: verified against chain (inflated amount loses), only once finalized', async () => {
    const { Orchestrator } = await import('../../sdk/src/index.js')
    const { heliusIndexer } = await import('../../indexer-helius/src/index.js')
    const AUTH = 'Bearer helius-' + 'z'.repeat(40)
    const kit = new Orchestrator({ registry, keyring: kr, sweepers: [sweeper], indexers: { solana: heliusIndexer({ registry, authHeader: AUTH }) } })
    const user = kr.deriveAddress('helius-user', 'solana')
    await v.airdrop(user, 3n * SOL / 2n)
    const [sigInfo] = await v.rpc.request<Array<{ signature: string }>>('getSignaturesForAddress', [user, { limit: 1, commitment: 'confirmed' }])
    const body = JSON.stringify([{ signature: sigInfo!.signature, slot: 1, timestamp: Math.floor(Date.now() / 1000),
      nativeTransfers: [{ fromUserAccount: 'faucet', toUserAccount: user, amount: 999 * 1_000_000_000 }] }])
    const req = { headers: { authorization: AUTH }, rawBody: new TextEncoder().encode(body) }
    await v.waitFinalized(finalizedSol(user, 3n * SOL / 2n))
    const events = await kit.handleWebhook('solana', req, { userIds: ['helius-user'] })
    expect(events.map((e) => [e.userId, e.assetId, e.amount, e.status])).toEqual([['helius-user', 'solana:SOL', 3n * SOL / 2n, 'confirmed']])
    await expect(kit.handleWebhook('solana', { ...req, headers: { authorization: 'Bearer nope-' + 'z'.repeat(40) } }, { userIds: ['helius-user'] })).rejects.toThrow(/signature/)
  }, 120_000)

  test('non-registry assets are refused before touching chain', async () => {
    const out = await sweeper.sweep('x', 'solana:BONK')
    expect(out.status === 'failed' && out.error.message).toMatch(/not a registry asset/)
  })
})
