/**
 * P6 (Aptos) against `aptos node run-localnet` (`pnpm test:localnet`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as sdk from '@aptos-labs/ts-sdk'
import { Dwp1Keyring, Registry, verifyRegistry, type Asset, type Network, type SweepOutcome } from '@dex-wallet/core'
import { AptosReader, AptosSweeper, aptosRelayerFromKey } from '../src/index.js'

const ENABLED = process.env.APTOS_LOCALNET === '1'
const APTOS = process.env.APTOS_CLI ?? join(homedir(), '.local/bin/aptos')
// Off the defaults (8080/8081), which other local services commonly hold.
const API_PORT = Number(process.env.APTOS_API_PORT ?? 18080)
const FAUCET_PORT = Number(process.env.APTOS_FAUCET_PORT ?? 18081)
const NODE = `http://127.0.0.1:${API_PORT}/v1`
const FAUCET = `http://127.0.0.1:${FAUCET_PORT}`
const OCTA = 100_000_000n
const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const treasury = kr.deriveAddress('aptos-localnet-treasury', 'aptos')

const swept = (o: SweepOutcome) => {
  if (o.status !== 'swept') throw new Error(`expected swept, got ${o.status}${o.status === 'failed' ? `: ${o.error.message}` : ''}`)
  return o.result
}

describe.skipIf(!ENABLED)('P6 — Aptos localnet', () => {
  let proc: ChildProcess
  let dir: string
  let aptos: sdk.Aptos
  let admin: sdk.Account
  let metadata: string
  let registry: Registry
  let sweeper: AptosSweeper
  const fund = async (addr: string, octas: bigint) => {
    const r = await fetch(`${FAUCET}/mint?amount=${octas}&address=${addr}`, { method: 'POST' })
    if (!r.ok) throw new Error(`faucet: ${r.status} ${await r.text()}`)
    const hashes = (await r.json()) as string[]
    for (const h of hashes) await aptos.waitForTransaction({ transactionHash: h })
  }
  const mintUsdc = async (to: string, amount: bigint) => {
    const tx = await aptos.transaction.build.simple({
      sender: admin.accountAddress,
      data: { function: `${admin.accountAddress.toStringLong()}::tusdc::mint` as `${string}::${string}::${string}`, functionArguments: [to, amount] },
    })
    const pending = await aptos.signAndSubmitTransaction({ signer: admin, transaction: tx })
    await aptos.waitForTransaction({ transactionHash: pending.hash })
  }
  const usdcOf = async (a: string) => BigInt(((await aptos.view({ payload: { function: '0x1::primary_fungible_store::balance', typeArguments: ['0x1::fungible_asset::Metadata'], functionArguments: [a, metadata] } }))[0]) as string)
  const aptOf = async (a: string) => BigInt(((await aptos.view({ payload: { function: '0x1::coin::balance', typeArguments: ['0x1::aptos_coin::AptosCoin'], functionArguments: [a] } }))[0]) as string)

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dwk-aptos-'))
    const override = join(dir, 'override.yaml')
    writeFileSync(override, `api:\n  address: "127.0.0.1:${API_PORT}"\n`)
    proc = spawn(APTOS, ['node', 'run-localnet', '--test-dir', join(dir, 'net'), '--force-restart', '--no-txn-stream', '--assume-yes',
      '--test-config-override', override, '--faucet-port', String(FAUCET_PORT), '--ready-server-listen-port', String(API_PORT + 10)], { stdio: 'ignore' })
    let up = false
    for (let i = 0; i < 240 && !up; i++) {
      try {
        const info = (await (await fetch(NODE)).json()) as { chain_id?: number }
        up = info.chain_id === 4 && (await fetch(`${FAUCET}/`)).ok // our localnet, not whatever else is listening
      } catch { /* starting */ }
      if (!up) await new Promise((r) => setTimeout(r, 500))
    }
    if (!up) throw new Error('aptos localnet did not start')
    const t0 = Date.now()
    console.log(`  localnet up`)
    aptos = new sdk.Aptos(new sdk.AptosConfig({ network: sdk.Network.CUSTOM, fullnode: NODE, faucet: FAUCET }))
    // Publish the TEST-ONLY fungible asset that stands in for USDC.
    // Fixed, LOCALNET-ONLY key so the compiled publish payload can be cached between runs.
    const adminKey = '0x' + '5e'.repeat(32)
    admin = sdk.Account.fromPrivateKey({ privateKey: new sdk.Ed25519PrivateKey(adminKey) })
    await fund(admin.accountAddress.toStringLong(), 10n * OCTA)
    const pkg = fileURLToPath(new URL('./move', import.meta.url))
    const payload = join(pkg, 'publish-payload.json') // gitignored build artifact
    if (!existsSync(payload)) {
      execFileSync(APTOS, ['move', 'build-publish-payload', '--package-dir', pkg, '--named-addresses', `test_fa=${admin.accountAddress.toStringLong()}`,
        '--json-output-file', payload, '--assume-yes'], { stdio: 'inherit' })
    }
    execFileSync(APTOS, ['move', 'run', '--json-file', payload, '--private-key', adminKey, '--url', NODE.replace('/v1', ''), '--assume-yes'], { stdio: 'ignore' })
    console.log(`  published test FA in ${Date.now() - t0}ms`)
    metadata = (await aptos.view({ payload: { function: `${admin.accountAddress.toStringLong()}::tusdc::metadata` as `${string}::${string}::${string}`, functionArguments: [] } }))[0] as string

    const b = Registry.builtin()
    const networks: Network[] = b.networks().map((n) => (n.id === 'aptos' ? { ...n, chainIdentity: '4' } : n)) // localnet chain_id
    const assets: Asset[] = b.assets().map((a) => (a.id === 'aptos:USDC' ? { ...a, address: metadata } : a))
    // aptos:USDT points at Tether's mainnet object, which does not exist on a localnet.
    registry = new Registry(networks, assets).configure({ networks: { aptos: { rpc: [NODE] } }, assets: { 'aptos:USDT': { enabled: false } } })
    sweeper = new AptosSweeper({ network: registry.getNetwork('aptos'), registry, keyring: kr, treasury, pollMs: 300 })
    await fund(sweeper.relayerAddress, 10n * OCTA)
  }, 900_000)

  afterAll(() => {
    proc?.kill('SIGINT')
    setTimeout(() => proc?.kill('SIGKILL'), 3_000).unref()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test('verifyRegistry reads FA metadata from chain', async () => {
    await mintUsdc(kr.deriveAddress('supply', 'aptos'), 1n) // non-zero supply
    const r = await verifyRegistry(registry, [new AptosReader(registry.getNetwork('aptos'), registry)])
    expect(r.checked).toEqual(['aptos:USDC'])
  }, 60_000)

  test('custom relayer: your own key (Petra "ed25519-priv-0x…") is the fee payer; the derived relayer pays nothing', async () => {
    const own = sdk.Account.generate()
    const exported = 'ed25519-priv-' + own.privateKey.toString().replace(/^ed25519-priv-/, '')
    const relayer = aptosRelayerFromKey(exported)
    expect(relayer.address).toBe(own.accountAddress.toStringLong())
    await fund(relayer.address, 2n * OCTA)
    const custom = new AptosSweeper({ network: registry.getNetwork('aptos'), registry, keyring: kr, treasury, pollMs: 300, relayer })
    expect(custom.relayerAddress).toBe(relayer.address)
    const userId = 'aptos-own-relayer'
    await mintUsdc(kr.deriveAddress(userId, 'aptos'), 7_000_000n)
    const derivedBefore = await aptOf(sweeper.relayerAddress)
    const ownBefore = await aptOf(relayer.address)
    const r = swept(await custom.sweep(userId, 'aptos:USDC'))
    expect(r.amountArrived).toBe(7_000_000n)
    expect(ownBefore - (await aptOf(relayer.address))).toBe(r.gasCostNative)
    expect(r.gasCostNative).toBeGreaterThan(0n)
    expect(await aptOf(sweeper.relayerAddress)).toBe(derivedBefore)
  }, 120_000)

  test('USDC from a never-used address: fee payer sponsors, user holds zero APT throughout', async () => {
    const userId = 'aptos-usdc-1'
    const user = kr.deriveAddress(userId, 'aptos')
    await mintUsdc(user, 100_000_000n)
    // Never used: sequence 0 (Aptos now reports default account resources for every address).
    expect((await aptos.getAccountInfo({ accountAddress: user })).sequence_number).toBe('0')
    const before = await usdcOf(treasury)
    const relayerBefore = await aptOf(sweeper.relayerAddress)

    const dry = await sweeper.sweep(userId, 'aptos:USDC', { dryRun: true })
    expect(dry.status).toBe('planned')
    const r = swept(await sweeper.sweep(userId, 'aptos:USDC'))
    expect(r.amountArrived).toBe(100_000_000n) // from the tx's own Deposit event into the treasury's primary store
    expect((await usdcOf(treasury)) - before).toBe(100_000_000n)
    expect(await usdcOf(user)).toBe(0n)
    expect(await aptOf(user)).toBe(0n)
    expect(r.feePaidByUser).toBe(0n)
    expect(relayerBefore - (await aptOf(sweeper.relayerAddress))).toBe(r.gasCostNative)
    expect(dry.status === 'planned' && r.gasCostNative <= dry.plan.maxRelayerCostNative).toBe(true)
    expect((await sweeper.sweep(userId, 'aptos:USDC')).status).toBe('skipped')
  }, 120_000)

  test('five sweeps in parallel: no fee-payer sequence contention', async () => {
    const ids = [0, 1, 2, 3, 4].map((i) => `aptos-par-${i}`)
    for (const [i, id] of ids.entries()) await mintUsdc(kr.deriveAddress(id, 'aptos'), BigInt(1_000_000 * (i + 1))) // one admin: sequential
    const outs = await Promise.all(ids.map((id) => sweeper.sweep(id, 'aptos:USDC')))
    expect(outs.map((o) => swept(o).amountArrived)).toEqual([1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n, 5_000_000n])
  }, 120_000)

  test('native APT: the full balance sweeps to zero', async () => {
    const userId = 'aptos-apt'
    const user = kr.deriveAddress(userId, 'aptos')
    await fund(user, 2n * OCTA)
    const before = await aptOf(treasury)
    const r = swept(await sweeper.sweep(userId, 'aptos:APT'))
    expect(r.amountArrived).toBe(2n * OCTA)
    expect(await aptOf(user)).toBe(0n)
    expect((await aptOf(treasury)) - before).toBe(2n * OCTA)
  }, 120_000)

  test('wrong chain refused; unlisted assets refused', async () => {
    const wrong = new AptosReader({ ...registry.getNetwork('aptos'), chainIdentity: '1' }, registry)
    await expect(wrong.getFinalizedBlock()).rejects.toThrow(/chain_id/)
    const out = await sweeper.sweep('x', 'aptos:FAKE')
    expect(out.status === 'failed' && out.error.message).toMatch(/not a registry asset/)
  })
})
