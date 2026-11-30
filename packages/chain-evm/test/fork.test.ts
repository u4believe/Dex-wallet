/**
 * P3 gate: every (network, asset, strategy) pair in the registry, swept on a
 * mainnet fork, with the dry-run plan compared against what execution did.
 *
 *   pnpm test:fork                       # all networks with a public fork source
 *   FORK_NETWORKS=base,bsc pnpm test:fork
 *   FORK_BLOCK_BASE=12345 ...            # pin a block (needs an archive RPC)
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, Wallet, parseUnits, type TransactionResponse } from 'ethers'
import { Dwp1Keyring, Registry, type Asset, type SweepOutcome, type SweepStrategy } from '@dex-wallet/core'
import { EvmSweeper, SWEEP_DELEGATE_ADDRESS, delegationCode } from '../src/index.js'
import { FORK_SOURCES, startFork, type Fork } from './fork.js'

const ENABLED = process.env.P3_FORK === '1'
const NETWORKS = (process.env.FORK_NETWORKS ?? Object.keys(FORK_SOURCES).join(',')).split(',')

// NEVER FUND: public test mnemonic. Forks only.
const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const TREASURY = Wallet.createRandom().address
const builtin = Registry.builtin()
const erc20 = (addr: string, f: Fork) => new Contract(addr, ['function balanceOf(address) view returns (uint256)'], f.provider)

async function balanceOf(f: Fork, asset: Asset, who: string): Promise<bigint> {
  return asset.kind === 'native' ? f.provider.getBalance(who) : erc20(asset.address!, f).getFunction('balanceOf')(who)
}

/** The P3 gate's second half: the dry-run plan describes what execution actually broadcast. */
async function assertPlanMatchesExecution(f: Fork, dry: Extract<SweepOutcome, { status: 'planned' }>, out: Extract<SweepOutcome, { status: 'swept' }>) {
  const plan = dry.plan
  const res = out.result
  expect(res.strategy).toBe(plan.strategy)
  expect(res.txHashes).toHaveLength(plan.txs.length)
  for (const [i, hash] of res.txHashes.entries()) {
    const sent = (await f.provider.getTransaction(hash)) as TransactionResponse
    const receipt = (await f.provider.getTransactionReceipt(hash))!
    const planned = plan.txs[i]!
    if (planned.family !== 'evm') throw new Error('expected an EVM plan')
    expect(receipt.status).toBe(1)
    expect(sent.from).toBe(planned.from)
    expect(sent.to).toBe(planned.to)
    expect(sent.type).toBe(planned.type)
    expect(sent.data.slice(0, 10)).toBe(planned.data.slice(0, 10))
    if (planned.purpose === 'sweep' && plan.strategy !== 'nativeSelfSend') expect(sent.value).toBe(planned.value)
    expect(receipt.gasUsed).toBeLessThanOrEqual(planned.gasLimit)
  }
  expect(res.gasCostNative).toBeLessThanOrEqual(plan.maxRelayerCostNative)
  expect(res.feePaidByUser).toBeLessThanOrEqual(plan.maxUserFeeNative)
}

for (const networkId of NETWORKS) {
  describe.skipIf(!ENABLED)(`fork: ${networkId}`, () => {
    let fork: Fork
    let registry: Registry
    let sweeper: EvmSweeper

    // Unconfirmed assets are enabled here so their sweep paths are exercised; they still ship disabled.
    const assets = builtin.assetsOf(networkId)

    beforeAll(async () => {
      fork = await startFork(networkId)
      registry = builtin.configure({
        networks: { [networkId]: { rpc: [fork.url] } },
        assets: Object.fromEntries(assets.map((a) => [a.id, { enabled: true }])),
        allowBridged: true, // includes the bridged USDTs, so their sweep paths are exercised too
      })
      await fork.deploySweepContracts()
      sweeper = new EvmSweeper({
        network: registry.getNetwork(networkId), registry, keyring: kr, treasury: TREASURY,
        receiptPollMs: 100, maxDripWei: 10n ** 18n,
      })
      await fork.setBalance(sweeper.signer.relayerAddress, 1000n * 10n ** 18n)
    }, 180_000)

    afterAll(() => fork?.stop())

    for (const asset of assets) {
      const strategies: SweepStrategy[] = asset.kind === 'native' ? ['nativeSelfSend'] : [...asset.sweep.strategies]
      for (const strategy of strategies) {
        test(`${asset.id} via ${strategy}`, async (ctx) => {
          const userId = `fork-${asset.id}-${strategy}`
          const user = kr.deriveAddress(userId, 'evm')
          const amount = asset.kind === 'native' ? parseUnits('10', asset.decimals) : parseUnits('100', asset.decimals)
          if (asset.kind === 'native') await fork.setBalance(user, amount)
          else await fork.dealToken(asset.address!, user, amount)
          await fork.finalize()

          const available = (await sweeper.resolveStrategies(asset)).map((s) => s.strategy)
          if (!available.includes(strategy)) {
            const out = await sweeper.sweep(userId, asset.id, { strategy })
            expect(out.status).toBe('failed')
            console.log(`  ${asset.id}: ${strategy} not supported on chain (resolver: ${available.join(', ')})`)
            ctx.skip()
          }

          const dry = await sweeper.sweep(userId, asset.id, { dryRun: true, strategy })
          if (dry.status !== 'planned') throw new Error(`dry run: ${JSON.stringify(dry, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`)
          const treasuryBefore = await balanceOf(fork, asset, TREASURY)

          const out = await sweeper.sweep(userId, asset.id, { strategy })
          if (out.status !== 'swept') throw new Error(`sweep: ${out.status} ${out.status === 'failed' ? out.error.message : ''}`)
          await assertPlanMatchesExecution(fork, dry, out)

          const delta = (await balanceOf(fork, asset, TREASURY)) - treasuryBefore
          expect(delta).toBe(out.result.amountArrived)
          if (asset.kind === 'native') {
            expect(out.result.amountArrived).toBe(out.result.amountSwept)
            expect(await balanceOf(fork, asset, user)).toBeLessThan(dry.plan.maxUserFeeNative)
          } else {
            expect(out.result.amountArrived).toBe(amount)
            expect(out.result.amountSwept).toBe(amount)
            expect(dry.plan.amount).toBe(amount)
            expect(await balanceOf(fork, asset, user)).toBe(0n)
          }

          // Re-running is a no-op: preconditions come from chain.
          const again = await sweeper.sweep(userId, asset.id, { strategy })
          expect(again.status).toBe('skipped')

          if (strategy === 'eip7702') {
            // Delegation persists; the account still accepts plain native deposits (receive()).
            expect((await fork.provider.getCode(user)).toLowerCase()).toBe(delegationCode(SWEEP_DELEGATE_ADDRESS))
            const [funder] = (await fork.provider.send('eth_accounts', [])) as string[]
            const dep = await fork.provider.send('eth_sendTransaction', [{ from: funder, to: user, value: '0x1000' }])
            expect((await fork.provider.waitForTransaction(dep as string))!.status).toBe(1)
            // A second sweep reuses the installed delegation: type 2, no authorization.
            await fork.dealToken(asset.address!, user, amount)
            await fork.finalize()
            const second = await sweeper.sweep(userId, asset.id, { strategy })
            if (second.status !== 'swept') throw new Error(`second 7702 sweep: ${second.status}`)
            const tx = (await fork.provider.getTransaction(second.result.txHashes[0]!))!
            expect(tx.type).toBe(2)
          }
          console.log(`  ${asset.id} ${strategy}: arrived ${out.result.amountArrived}, relayer spent ${out.result.gasCostNative}, txs ${out.result.txHashes.length}`)
        }, 180_000)
      }
    }

    test('only finalized funds are swept', async () => {
      const asset = assets.find((a) => a.kind === 'native')!
      const userId = 'fork-unfinalized'
      await fork.setBalance(kr.deriveAddress(userId, 'evm'), parseUnits('10', asset.decimals))
      const out = await sweeper.sweep(userId, asset.id)
      expect(out.status).toBe('skipped') // finalized balance is still 0
    }, 60_000)
  })
}
