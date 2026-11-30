import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { Contract, Wallet, parseEther } from 'ethers'
import { Dwp1Keyring, Registry } from '@dex-wallet/core'
import { createWalletKit } from '@dex-wallet/sdk'
import { SignerClient, createSignerService } from '../src/index.js'
import { installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' // NEVER FUND
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const TREASURY = Wallet.createRandom().address
const ATTACKER = Wallet.createRandom().address
const TOKEN = 't'.repeat(40)
const USDC = Registry.builtin().getAsset('base:USDC').address!
let a: Anvil
let usdc: Contract
let server: Server
let url: string

const post = (body: unknown, token = TOKEN) =>
  fetch(`${url}/v1/sweep`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, USDC, 'USDC', 6)
  await (await usdc.getFunction('mint')(kr.deriveAddress('svc-user', 'evm'), 25_000_000n)).wait()
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('10'))
  await a.finalize()
  const kit = await createWalletKit({
    masterSecret: MNEMONIC, expectedFingerprint: kr.fingerprint(), treasury: { evm: TREASURY },
    networks: { base: { rpc: [a.url] } }, sweeperOptions: { base: { receiptPollMs: 50 } },
  })
  server = createSignerService({ kit, authToken: TOKEN })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)
afterAll(async () => { server?.close(); await a?.stop() })

describe('reference signer service', () => {
  test('GATE: refuses any request that names a destination; the treasury is fixed by the service', async () => {
    for (const field of ['treasury', 'to', 'destination', 'recipient']) {
      const r = await post({ userId: 'svc-user', networkId: 'base', assetId: 'base:USDC', [field]: ATTACKER })
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: string }).error).toMatch(/destination is fixed/)
    }
    expect(await usdc.getFunction('balanceOf')(ATTACKER)).toBe(0n)
  })

  test('auth: missing or wrong token → 401; nothing else is reachable', async () => {
    expect((await post({ userId: 'svc-user', networkId: 'base', assetId: 'base:USDC' }, 'x'.repeat(40))).status).toBe(401)
    expect((await fetch(`${url}/v1/sweep`, { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await fetch(`${url}/v1/sign`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' })).status).toBe(404)
  })

  test('input validation: wrong types, unknown asset, oversized body', async () => {
    expect((await post({ userId: 1, networkId: 'base', assetId: 'base:USDC' })).status).toBe(400)
    expect((await post({ userId: 'u', networkId: 'base', assetId: 'bsc:USDT' })).status).toBe(400)
    expect((await post({ userId: 'u'.repeat(10_000), networkId: 'base', assetId: 'base:USDC' })).status).toBe(413)
  })

  test('a valid request sweeps to the hard-coded treasury, via a client that holds no key material', async () => {
    const client = new SignerClient(url, TOKEN)
    const dry = (await client.sweep({ userId: 'svc-user', networkId: 'base', assetId: 'base:USDC', dryRun: true }))[0] as { status: string; plan: { to: string } }
    expect(dry.status).toBe('planned')
    expect(dry.plan.to).toBe(TREASURY)
    const out = (await client.sweep({ userId: 'svc-user', networkId: 'base', assetId: 'base:USDC' }))[0] as { status: string; result: { amountArrived: string } }
    expect(out.status).toBe('swept')
    expect(out.result.amountArrived).toBe('25000000')
    expect(await usdc.getFunction('balanceOf')(TREASURY)).toBe(25_000_000n)
  })

  test('fingerprint endpoint lets the app assert which secret the service holds', async () => {
    const r = await fetch(`${url}/v1/fingerprint`, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(await r.json()).toEqual({ fingerprint: kr.fingerprint() })
  })
})
