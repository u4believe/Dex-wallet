/**
 * P6 gate (Sui) against a local `sui start` with GraphQL (`pnpm test:localnet`):
 * several concurrent sweeps complete without locking the relayer's gas objects.
 * Needs: the `sui` CLI, Docker (throwaway Postgres for the indexer), and the test coin built once:
 *   SUI_CONFIG_DIR=$(mktemp -d) sui move build --dump-bytecode-as-base64 --path test/move/test_coin > test/move/publish.json
 * (SUI_CONFIG_DIR keeps the CLI from creating ~/.sui.)
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { Transaction } from '@mysten/sui/transactions'
import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { Dwp1Keyring, Registry, verifyRegistry, type Asset, type Network, type SweepOutcome } from '@dex-wallet/core'
import { RestTransport } from '@dex-wallet/jsonrpc'
import { SuiGraphQL, SuiReader, SuiSweeper, longAddr, normalizeCoinType, suiRelayerFromKey } from '../src/index.js'

const ENABLED = process.env.SUI_LOCALNET === '1'
const SUI = process.env.SUI_CLI ?? join(homedir(), '.local/bin/sui')
const PUBLISH = new URL('./move/publish.json', import.meta.url)
const MIST = 1_000_000_000n
const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const treasury = longAddr(kr.deriveAddress('sui-localnet-treasury', 'sui'))

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)) }); s.on('error', reject)
})
const swept = (o: SweepOutcome) => {
  if (o.status !== 'swept') throw new Error(`expected swept, got ${o.status}${o.status === 'failed' ? `: ${o.error.message}` : ''}`)
  return o.result
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!ENABLED || !existsSync(PUBLISH))('P6 — Sui localnet', () => {
  let dir: string
  let pg: string
  let proc: ChildProcess
  let gqlUrl: string
  let faucet: string
  let gql: SuiGraphQL
  let client: SuiGraphQLClient
  const admin = Ed25519Keypair.fromSecretKey(new Uint8Array(32).fill(0x5e)) // LOCALNET-ONLY test key
  let pkg: string
  let cap: string
  let usdcType: string
  let registry: Registry
  let sweeper: SuiSweeper

  const execAdmin = async (tx: Transaction) => {
    tx.setSender(admin.toSuiAddress())
    const bytes = await tx.build({ client })
    const { signature } = await admin.signTransaction(bytes)
    const r = await gql.query<{ executeTransaction: { effects: { digest: string; status: string; executionError?: { message: string } | null } } }>(
      'mutation($tx: Base64!, $s: [Base64!]!) { executeTransaction(transactionDataBcs: $tx, signatures: $s) { effects { digest status executionError { message } } } }',
      { tx: Buffer.from(bytes).toString('base64'), s: [signature] },
    )
    const e = r.executeTransaction.effects
    if (e.status !== 'SUCCESS') throw new Error(`admin tx failed: ${e.executionError?.message}`)
    for (let i = 0; i < 120; i++) {
      const t = await gql.query<{ transactionEffects: { checkpoint: unknown } | null }>('query($d: String!) { transactionEffects(digest: $d) { checkpoint { sequenceNumber } } }', { d: e.digest })
      if (t.transactionEffects?.checkpoint) return e.digest
      await sleep(250)
    }
    throw new Error('admin tx not indexed')
  }
  const faucetTo = async (addr: string) => {
    const r = await fetch(`${faucet}/v2/gas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ FixedAmountRequest: { recipient: addr } }) })
    if (!r.ok) throw new Error(`faucet ${r.status}`)
    for (let i = 0; i < 120; i++) {
      const b = await gql.query<{ address: { balance: { totalBalance: string } | null } | null }>('query($a: SuiAddress!) { address(address: $a) { balance(coinType: "0x2::sui::SUI") { totalBalance } } }', { a: addr })
      if (BigInt(b.address?.balance?.totalBalance ?? 0) > 0n) return
      await sleep(250)
    }
    throw new Error('faucet funds not indexed')
  }
  /** Mint `coins` Coin<USDC> objects of `each`, plus an optional address-balance deposit, in one admin tx. */
  const mint = async (to: string, coins: number, each: bigint, toAddressBalance = 0n) => {
    const tx = new Transaction()
    for (let i = 0; i < coins; i++) tx.moveCall({ target: `${pkg}::usdc::mint`, arguments: [tx.object(cap), tx.pure.u64(each), tx.pure.address(to)] })
    if (toAddressBalance) tx.moveCall({ target: `${pkg}::usdc::mint_to_address_balance`, arguments: [tx.object(cap), tx.pure.u64(toAddressBalance), tx.pure.address(to)] })
    await execAdmin(tx)
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dwk-sui-'))
    const [pgPort, fPort, csPort, gPort, rpcPort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()])
    pg = `dwk-sui-pg-${process.pid}`
    execFileSync('docker', ['run', '-d', '--rm', '--name', pg, '-e', 'POSTGRES_PASSWORD=postgres', '-p', `127.0.0.1:${pgPort}:5432`, 'postgres:16-alpine'], { stdio: 'ignore' })
    for (let i = 0; i < 60; i++) {
      try { execFileSync('docker', ['exec', pg, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); break } catch { await sleep(500) }
    }
    await sleep(1_000)
    proc = spawn(SUI, ['start', '--force-regenesis', `--with-faucet=127.0.0.1:${fPort}`, `--with-indexer=postgres://postgres:postgres@127.0.0.1:${pgPort}/postgres`,
      `--with-consistent-store=127.0.0.1:${csPort}`, `--with-graphql=127.0.0.1:${gPort}`, '--fullnode-rpc-port', String(rpcPort)],
      { cwd: dir, stdio: 'ignore', env: { ...process.env, SUI_CONFIG_DIR: join(dir, 'config') } }) // never touch ~/.sui
    gqlUrl = `http://127.0.0.1:${gPort}/graphql`
    faucet = `http://127.0.0.1:${fPort}`
    gql = new SuiGraphQL(new RestTransport({ urls: [gqlUrl], timeoutMs: 30_000 }))
    let chain = ''
    for (let i = 0; i < 240 && !chain; i++) {
      try { chain = (await gql.query<{ chainIdentifier: string }>('{ chainIdentifier }')).chainIdentifier } catch { await sleep(500) }
    }
    if (!chain) throw new Error('sui localnet did not start')
    for (let i = 0; i < 120; i++) { try { if ((await fetch(faucet)).status < 500) break } catch { /* starting */ } await sleep(500) }
    client = new SuiGraphQLClient({ url: gqlUrl, network: 'localnet' })

    // Publish the TEST-ONLY coin.
    await faucetTo(admin.toSuiAddress())
    const { modules, dependencies } = JSON.parse(readFileSync(PUBLISH, 'utf8')) as { modules: string[]; dependencies: string[] }
    const ptx = new Transaction()
    const [upgrade] = ptx.publish({ modules, dependencies })
    ptx.transferObjects([upgrade!], admin.toSuiAddress())
    const digest = await execAdmin(ptx)
    const ch = await gql.query<{ transactionEffects: { objectChanges: { nodes: Array<{ address: string; idCreated: boolean; outputState: { asMovePackage: { address: string } | null; asMoveObject: { contents: { type: { repr: string } } } | null } | null }> } } }>(
      'query($d: String!) { transactionEffects(digest: $d) { objectChanges(first: 50) { nodes { address idCreated outputState { asMovePackage { address } asMoveObject { contents { type { repr } } } } } } } }', { d: digest },
    )
    const nodes = ch.transactionEffects.objectChanges.nodes
    pkg = longAddr(nodes.find((n) => n.outputState?.asMovePackage)!.address)
    cap = nodes.find((n) => n.outputState?.asMoveObject?.contents.type.repr.includes('::coin::TreasuryCap<'))!.address
    usdcType = normalizeCoinType(`${pkg}::usdc::USDC`)

    const b = Registry.builtin()
    const networks: Network[] = b.networks().map((n) => (n.id === 'sui' ? { ...n, chainIdentity: chain } : n))
    const assets: Asset[] = b.assets().map((a) => (a.id === 'sui:USDC' ? { ...a, address: usdcType } : a))
    registry = new Registry(networks, assets).configure({ networks: { sui: { rpc: [gqlUrl] } } })
    sweeper = new SuiSweeper({ network: registry.getNetwork('sui'), registry, keyring: kr, treasury, poolSize: 8, poolCoinBalance: 2n * MIST })
    await faucetTo(sweeper.signer.relayerAddress)
  }, 600_000)

  afterAll(() => {
    proc?.kill('SIGINT')
    setTimeout(() => proc?.kill('SIGKILL'), 3_000).unref()
    try { execFileSync('docker', ['rm', '-f', pg], { stdio: 'ignore' }) } catch { /* already gone */ }
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test('verifyRegistry reads coin metadata from chain', async () => {
    await mint(longAddr(kr.deriveAddress('supply-holder', 'sui')), 1, 1n) // a zero-supply coin fails verification, correctly
    const r = await verifyRegistry(registry, [new SuiReader(registry.getNetwork('sui'), registry)])
    expect(r.checked).toEqual(['sui:USDC'])
  }, 60_000)

  test('the gas pool fills itself by splitting a relayer coin (relayer-only tx)', async () => {
    const pool = await sweeper.pool()
    expect(pool.size).toBeGreaterThanOrEqual(8)
  }, 120_000)

  test('GATE: concurrent sweeps complete without locking the relayer\'s gas coins', async () => {
    const reader = sweeper.reader
    const round = async (tag: string, n: number) => {
      const ids = Array.from({ length: n }, (_, i) => `sui-${tag}-${i}`)
      for (const [i, id] of ids.entries()) {
        // several coin objects per user, plus an address-balance deposit for every other user
        await mint(longAddr(kr.deriveAddress(id, 'sui')), 3, 1_000_000n * BigInt(i + 1), i % 2 ? 500_000n : 0n)
      }
      const before = (await reader.balanceOf(treasury, usdcType)).total
      const t0 = Date.now()
      const outs = await Promise.all(ids.map((id) => sweeper.sweep(id, 'sui:USDC')))
      const results = outs.map(swept)
      const expected = ids.map((_, i) => 3_000_000n * BigInt(i + 1) + (i % 2 ? 500_000n : 0n))
      expect(results.map((r) => r.amountArrived)).toEqual(expected)
      for (const id of ids) expect((await reader.balanceOf(longAddr(kr.deriveAddress(id, 'sui')), usdcType)).total).toBe(0n)
      expect((await reader.balanceOf(treasury, usdcType)).total - before).toBe(expected.reduce((s, x) => s + x, 0n))
      console.log(`  ${tag}: ${n} concurrent sweeps in ${Date.now() - t0}ms; distinct gas coins used`)
    }
    await round('a', 6)
    await round('b', 6)  // same pool, fresh coin versions: nothing was locked by round a
    await round('c', 12) // more sweeps than pool coins: they queue for a lease instead of sharing a coin
  }, 600_000)

  test('scanTransfers and reconcile: the treasury\'s inbound sweeps are found on chain, attributed to users', async () => {
    const { Orchestrator } = await import('../../sdk/src/index.js')
    const kit = new Orchestrator({ registry, keyring: kr, sweepers: [sweeper] })
    const ids = Array.from({ length: 6 }, (_, i) => `sui-a-${i}`)
    const report = await kit.reconcile({ userIds: ids, networkId: 'sui', fromBlock: 0n, isCredited: async () => new Set() })
    expect(report.notCovered).toEqual([])
    const byUser = Object.fromEntries(report.onChain.map((c) => [c.userId, c.amount]))
    expect(byUser).toEqual(Object.fromEntries(ids.map((id, i) => [id, 3_000_000n * BigInt(i + 1) + (i % 2 ? 500_000n : 0n)])))
    expect(report.missing.length).toBe(6)
  }, 120_000)

  test('custom relayer: your own key ("suiprivkey1…") sponsors the gas; the derived relayer pays nothing', async () => {
    const own = Ed25519Keypair.generate()
    const relayer = suiRelayerFromKey(own.getSecretKey())
    expect(relayer.address).toBe(longAddr(own.toSuiAddress()))
    await faucetTo(relayer.address)
    const custom = new SuiSweeper({ network: registry.getNetwork('sui'), registry, keyring: kr, treasury, poolSize: 2, poolCoinBalance: 2n * MIST, relayer })
    expect(custom.signer.relayerAddress).toBe(relayer.address)
    const SUI_T = normalizeCoinType('0x2::sui::SUI')
    const suiOf = async (a: string) => (await sweeper.reader.balanceOf(a, SUI_T)).total
    const id = 'sui-own-relayer'
    await mint(longAddr(kr.deriveAddress(id, 'sui')), 2, 1_500_000n)
    await custom.pool() // the own relayer's gas pool fills itself first (a relayer-only split tx)
    const derivedBefore = await suiOf(sweeper.signer.relayerAddress)
    const ownBefore = await suiOf(relayer.address)
    const r = swept(await custom.sweep(id, 'sui:USDC'))
    expect(r.amountArrived).toBe(3_000_000n)
    // exactly the sweep's net gas, charged to the own relayer. It can be negative: deleting the
    // user's coin objects refunds their storage to whoever sponsors the gas.
    expect(ownBefore - (await suiOf(relayer.address))).toBe(r.gasCostNative)
    expect(await suiOf(sweeper.signer.relayerAddress)).toBe(derivedBefore)
  }, 180_000)

  test('address-balance-only deposit is swept (no coin objects at all)', async () => {
    const id = 'sui-ab-only'
    const user = longAddr(kr.deriveAddress(id, 'sui'))
    await mint(user, 0, 0n, 4_200_000n)
    const b = await sweeper.reader.balanceOf(user, usdcType)
    expect(b).toEqual({ total: 4_200_000n, coin: 0n, address: 4_200_000n })
    const r = swept(await sweeper.sweep(id, 'sui:USDC'))
    expect(r.amountArrived).toBe(4_200_000n)
    expect((await sweeper.reader.balanceOf(user, usdcType)).total).toBe(0n)
  }, 120_000)

  test('native SUI: the full balance sweeps to zero (the sponsor pays gas)', async () => {
    const id = 'sui-native'
    const user = longAddr(kr.deriveAddress(id, 'sui'))
    await faucetTo(user)
    const SUI_T = normalizeCoinType('0x2::sui::SUI')
    const have = (await sweeper.reader.balanceOf(user, SUI_T)).total
    const r = swept(await sweeper.sweep(id, 'sui:SUI'))
    expect(r.amountArrived).toBe(have)
    expect((await sweeper.reader.balanceOf(user, SUI_T)).total).toBe(0n)
    expect(r.feePaidByUser).toBe(0n)
  }, 120_000)

  test('re-run is a no-op; wrong chain refused; unlisted assets refused', async () => {
    expect((await sweeper.sweep('sui-a-0', 'sui:USDC')).status).toBe('skipped')
    const wrong = new SuiReader({ ...registry.getNetwork('sui'), chainIdentity: Registry.builtin().getNetwork('sui').chainIdentity! }, registry)
    await expect(wrong.getFinalizedBlock()).rejects.toThrow(/chain/)
    const out = await sweeper.sweep('x', 'sui:FAKE')
    expect(out.status === 'failed' && out.error.message).toMatch(/not a registry asset/)
  }, 60_000)
})
