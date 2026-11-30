/**
 * P8 gate (webhook forgery and replay), end to end: Alchemy-format deliveries
 * through the orchestrator against a local anvil chain acting as Base.
 * Payload shape follows Alchemy's documented Address Activity webhook.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, Wallet, parseEther } from 'ethers'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { Dwp1Keyring, Registry, WebhookSignatureError, type WebhookRequest } from '@dex-wallet/core'
import { EvmSweeper } from '@dex-wallet/chain-evm'
import { Orchestrator } from '@dex-wallet/sdk'
import { alchemyIndexer, alchemySignature } from '../src/index.js'
import { deploy, installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about') // NEVER FUND
const SIGNING_KEY = 'whsec_test_' + 'k'.repeat(32)
const USDC = Registry.builtin().getAsset('base:USDC').address!
const user = kr.deriveAddress('wh-user', 'evm')
let a: Anvil
let usdc: Contract
let kit: Orchestrator
let deposit: { hash: string; logIndex: number; block: number }
let notListed: { hash: string; address: string; block: number }

const payload = (o: { amountRaw: bigint; createdAt?: string; contract?: string; hash?: string; logIndex?: number; block?: number }) => JSON.stringify({
  webhookId: 'wh_test', id: 'whevt_' + Math.random().toString(36).slice(2), createdAt: o.createdAt ?? new Date().toISOString(), type: 'ADDRESS_ACTIVITY',
  event: { network: 'BASE_MAINNET', activity: [{
    fromAddress: '0x0000000000000000000000000000000000000000', toAddress: user.toLowerCase(),
    blockNum: '0x' + (o.block ?? deposit.block).toString(16), hash: o.hash ?? deposit.hash, value: Number(o.amountRaw) / 1e6, asset: 'USDC', category: 'token',
    rawContract: { rawValue: '0x' + o.amountRaw.toString(16).padStart(64, '0'), address: (o.contract ?? USDC).toLowerCase(), decimals: 6 },
    log: { logIndex: '0x' + (o.logIndex ?? deposit.logIndex).toString(16) },
  }] },
})
const signed = (body: string, key = SIGNING_KEY): WebhookRequest => {
  const rawBody = utf8ToBytes(body)
  return { headers: { 'x-alchemy-signature': alchemySignature(key, rawBody) }, rawBody }
}

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, USDC, 'USDC', 6)
  const r = await (await usdc.getFunction('mint')(user, 12_000_000n)).wait()
  deposit = { hash: r.hash, logIndex: r.logs[0].index, block: r.blockNumber }
  const other = await deploy(a, 'PoisonToken') // emits Transfer, not a registry token
  const r2 = await (await other.getFunction('airdrop')(user, 10n ** 24n)).wait()
  notListed = { hash: r2.hash, address: await other.getAddress(), block: r2.blockNumber }
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('1'))
  await a.finalize()
  const registry = Registry.builtin().configure({ networks: { base: { rpc: [a.url] } } })
  const sweeper = new EvmSweeper({ network: registry.getNetwork('base'), registry, keyring: kr, treasury: Wallet.createRandom().address, receiptPollMs: 50 })
  kit = new Orchestrator({ registry, keyring: kr, sweepers: [sweeper], indexers: { base: alchemyIndexer({ networkId: 'base', registry, signingKey: SIGNING_KEY }) } })
}, 120_000)
afterAll(async () => { await a?.stop() })

describe('P8 gate: Alchemy webhook forgery and replay', () => {
  test('a genuine delivery produces one chain-verified deposit', async () => {
    const events = await kit.handleWebhook('base', signed(payload({ amountRaw: 12_000_000n })), { userIds: ['wh-user'] })
    expect(events.map((e) => [e.userId, e.assetId, e.amount, e.status])).toEqual([['wh-user', 'base:USDC', 12_000_000n, 'confirmed']])
  })

  test('forgery: wrong key, missing header, or a tampered body → rejected before parsing', async () => {
    await expect(kit.handleWebhook('base', signed(payload({ amountRaw: 1n }), 'not-the-key'), { userIds: ['wh-user'] })).rejects.toBeInstanceOf(WebhookSignatureError)
    await expect(kit.handleWebhook('base', { headers: {}, rawBody: utf8ToBytes(payload({ amountRaw: 1n })) }, { userIds: ['wh-user'] })).rejects.toBeInstanceOf(WebhookSignatureError)
    const good = signed(payload({ amountRaw: 12_000_000n }))
    const original = new TextDecoder().decode(good.rawBody)
    const altered = original.replace('"value":12', '"value":99000')
    expect(altered).not.toBe(original) // the tampering really changes the bytes
    const tampered = { headers: good.headers, rawBody: utf8ToBytes(altered) }
    await expect(kit.handleWebhook('base', tampered, { userIds: ['wh-user'] })).rejects.toBeInstanceOf(WebhookSignatureError)
  })

  test('replay: the same delivery three times → one depositId → one credit', async () => {
    const req = signed(payload({ amountRaw: 12_000_000n }))
    const credits = new Set<string>()
    for (let i = 0; i < 3; i++) for (const e of await kit.handleWebhook('base', req, { userIds: ['wh-user'] })) credits.add(e.depositId)
    expect(credits.size).toBe(1)
  })

  test('stale replay: a validly signed but old delivery is dropped', async () => {
    const old = new Date(Date.now() - 3_600_000).toISOString()
    expect(await kit.handleWebhook('base', signed(payload({ amountRaw: 12_000_000n, createdAt: old })), { userIds: ['wh-user'] })).toEqual([])
  })

  test('a validly signed payload is still a hint: inflated amounts lose to chain; unlisted tokens never enter', async () => {
    const [e] = await kit.handleWebhook('base', signed(payload({ amountRaw: 999_000_000n })), { userIds: ['wh-user'] })
    expect(e!.amount).toBe(12_000_000n)
    const unlisted = await kit.handleWebhook('base', signed(payload({ amountRaw: 1n, contract: notListed.address, hash: notListed.hash, logIndex: 0, block: notListed.block })), { userIds: ['wh-user'] })
    expect(unlisted).toEqual([])
    // a fabricated tx hash verifies to nothing
    expect(await kit.handleWebhook('base', signed(payload({ amountRaw: 1n, hash: '0x' + 'ab'.repeat(32) })), { userIds: ['wh-user'] })).toEqual([])
  })
})
