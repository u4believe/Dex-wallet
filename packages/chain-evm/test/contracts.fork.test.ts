/**
 * Adversarial tests against the deployed contracts on a Base fork, with real USDC.
 * Gated with the fork suite: `pnpm test:fork`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, Wallet, parseEther } from 'ethers'
import { Dwp1Keyring, Registry } from '@dex-wallet/core'
import {
  EvmSweeper, SWEEPER_ADDRESS, SWEEP_DELEGATE_ADDRESS, encodeDelegateSweep, encodePullWithPermit, signatureToRsv,
} from '../src/index.js'
import { startFork, type Fork } from './fork.js'

const ENABLED = process.env.P3_FORK === '1' && (process.env.FORK_NETWORKS ?? 'base').split(',').includes('base')
const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const TREASURY = Wallet.createRandom().address
const USDC = Registry.builtin().getAsset('base:USDC').address!

describe.skipIf(!ENABLED)('contracts under attack (base fork)', () => {
  let fork: Fork
  let sweeper: EvmSweeper
  let attacker: Wallet
  const usdc = () => new Contract(USDC, [
    'function balanceOf(address) view returns (uint256)',
    'function nonces(address) view returns (uint256)',
    'function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)',
  ], attacker)

  beforeAll(async () => {
    fork = await startFork('base')
    const registry = Registry.builtin().configure({ networks: { base: { rpc: [fork.url] } } })
    await fork.deploySweepContracts()
    sweeper = new EvmSweeper({ network: registry.getNetwork('base'), registry, keyring: kr, treasury: TREASURY, receiptPollMs: 100 })
    await fork.setBalance(sweeper.signer.relayerAddress, parseEther('10'))
    attacker = new Wallet(Wallet.createRandom().privateKey, fork.provider)
    await fork.setBalance(attacker.address, parseEther('10'))
  }, 180_000)
  afterAll(() => fork?.stop())

  const head = async () => BigInt((await fork.provider.getBlock('latest'))!.timestamp)

  async function signedPermitAndAuth(userId: string, amount: bigint) {
    const user = kr.deriveAddress(userId, 'evm')
    const deadline = (await head()) + 300n
    const domain = { name: 'USD Coin', version: '2', chainId: 8453n, verifyingContract: USDC }
    const nonce = await usdc().getFunction('nonces')(user)
    const permit = await sweeper.signer.signUser(userId, { kind: 'permit', domain, message: { owner: user, spender: SWEEPER_ADDRESS, value: amount, nonce, deadline } })
    const auth = await sweeper.signer.signUser(userId, { kind: 'sweeperAuthorization', message: { token: USDC, owner: user, treasury: TREASURY, amount, deadline } })
    return { user, deadline, permit, auth }
  }

  test('Sweeper: a front-runner cannot redirect a permit to themselves', async () => {
    const amount = 5_000_000n
    const { user, deadline, permit, auth } = await signedPermitAndAuth('atk-1', amount)
    await fork.dealToken(USDC, user, amount)
    const data = encodePullWithPermit({
      token: USDC, owner: user, treasury: attacker.address, amount, deadline,
      permitSig: signatureToRsv(permit), sweepSig: signatureToRsv(auth),
    })
    await expect(attacker.sendTransaction({ to: SWEEPER_ADDRESS, data, gasLimit: 300_000n }).then((t) => t.wait())).rejects.toThrow()
    expect(await usdc().getFunction('balanceOf')(attacker.address)).toBe(0n)
  })

  test('Sweeper: a front-run permit does not block the real sweep', async () => {
    const amount = 7_000_000n
    const { user, deadline, permit, auth } = await signedPermitAndAuth('atk-2', amount)
    await fork.dealToken(USDC, user, amount)
    // attacker submits the user's permit first (consuming its nonce)
    const v = 27 + permit.yParity
    const r = '0x' + permit.r.toString(16).padStart(64, '0'), s = '0x' + permit.s.toString(16).padStart(64, '0')
    await (await usdc().getFunction('permit')(user, SWEEPER_ADDRESS, amount, deadline, v, r, s)).wait()
    // the relayer's call still lands, to the treasury
    const data = encodePullWithPermit({ token: USDC, owner: user, treasury: TREASURY, amount, deadline, permitSig: signatureToRsv(permit), sweepSig: signatureToRsv(auth) })
    const rcpt = await (await attacker.sendTransaction({ to: SWEEPER_ADDRESS, data, gasLimit: 300_000n })).wait()
    expect(rcpt!.status).toBe(1)
    expect(await usdc().getFunction('balanceOf')(TREASURY)).toBeGreaterThanOrEqual(amount)
  })

  test('SweepDelegate: third parties cannot redirect or forge, and plain ETH still arrives', async () => {
    const userId = 'atk-3'
    const user = kr.deriveAddress(userId, 'evm')
    await fork.dealToken(USDC, user, 9_000_000n)
    await fork.finalize()
    const out = await sweeper.sweep(userId, 'base:USDC', { strategy: 'eip7702' }) // installs the delegate
    expect(out.status).toBe('swept')
    await fork.dealToken(USDC, user, 9_000_000n)

    const deadline = (await head()) + 300n
    const good = await sweeper.signer.signUser(userId, { kind: 'delegateSweep', message: { token: USDC, treasury: TREASURY, amount: 1n, deadline } })
    const call = (treasury: string, sig: string, dl = deadline) =>
      attacker.sendTransaction({ to: user, data: encodeDelegateSweep({ token: USDC, treasury, amount: 1n, deadline: dl, sig }), gasLimit: 200_000n }).then((t) => t.wait())

    // valid signature, attacker's treasury: signature no longer recovers to the account
    await expect(call(attacker.address, signatureToRsv(good))).rejects.toThrow()
    // forged signature from the attacker's own key
    const forged = attacker.signingKey.sign('0x' + '11'.repeat(32))
    await expect(call(TREASURY, forged.serialized)).rejects.toThrow()
    // expired
    await expect(call(TREASURY, signatureToRsv(good), 1n)).rejects.toThrow()
    // the genuine signature, submitted by anyone, can only pay the treasury
    expect((await call(TREASURY, signatureToRsv(good)))!.status).toBe(1)
    expect(await usdc().getFunction('balanceOf')(attacker.address)).toBe(0n)
    // a delegated deposit address still accepts plain ETH
    expect((await (await attacker.sendTransaction({ to: user, value: 12345n })).wait())!.status).toBe(1)
  }, 60_000)

  test('sweeper refuses non-registry assets before touching chain', async () => {
    const out = await sweeper.sweep('atk-4', 'base:POISON')
    expect(out.status).toBe('failed')
    expect(out.status === 'failed' && out.error.message).toMatch(/not a registry asset/)
  })
})
