import { describe, expect, test } from 'vitest'
import { ConfigError, Dwp1Keyring } from '@dex-wallet/core'
import {
  SWEEPER_ADDRESS, SWEEP_DELEGATE_ADDRESS, SigningRefusedError, SweepSigner, keyringRelayer,
  encodeDelegateSweep, encodePullWithPermit, encodeTransfer, encodeTransferWithAuthorization, type EvmTx,
} from '../src/index.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const TREASURY = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
const ATTACKER = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359'
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const NOT_A_TOKEN = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB'
const user = kr.deriveAddress('u1', 'evm')
const now = 1_800_000_000
const signer = new SweepSigner(kr, keyringRelayer(kr), {
  chainId: 8453n, treasury: TREASURY, tokens: [USDC], maxDripWei: 10n ** 16n, now: () => now,
})
const relayer = signer.relayerAddress

const tx = (over: Partial<EvmTx>): EvmTx => ({
  type: 2, chainId: 8453n, nonce: 0n, maxPriorityFeePerGas: 1n, maxFeePerGas: 2n, gasLimit: 100_000n,
  to: USDC, value: 0n, data: encodeTransfer(TREASURY, 5n), ...over,
})
const refused = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re)
const deadline = BigInt(now + 300)

describe('construction', () => {
  test('rejects chainId 0, lowercase treasury, treasury == relayer', () => {
    const p = { tokens: [USDC], maxDripWei: 1n }
    expect(() => new SweepSigner(kr, keyringRelayer(kr), { ...p, chainId: 0n, treasury: TREASURY })).toThrow(/never 0/)
    expect(() => new SweepSigner(kr, keyringRelayer(kr), { ...p, chainId: 1n, treasury: TREASURY.toLowerCase() })).toThrow(/checksum/)
    expect(() => new SweepSigner(kr, keyringRelayer(kr), { ...p, chainId: 1n, treasury: relayer })).toThrow(/relayer/)
  })

  test('treasury configured as a user\'s own derived address: refused for that user', async () => {
    const s = new SweepSigner(kr, keyringRelayer(kr), { chainId: 8453n, treasury: user, tokens: [USDC], maxDripWei: 1n })
    expect(() => s.userAddress('u1')).toThrow(/own deposit address/)
  })
})

describe('user transactions', () => {
  test('allowed: token transfer to treasury, native to treasury', async () => {
    await expect(signer.signUserTx('u1', tx({}))).resolves.toMatch(/^0x02/)
    await expect(signer.signUserTx('u1', tx({ to: TREASURY, data: '0x', value: 9n }))).resolves.toMatch(/^0x02/)
  })
  test('refused: non-treasury destination (token and native)', async () => {
    await refused(signer.signUserTx('u1', tx({ data: encodeTransfer(ATTACKER, 5n) })), /recipient is not the treasury/)
    await refused(signer.signUserTx('u1', tx({ to: ATTACKER, data: '0x', value: 9n })), /not the treasury/)
  })
  test('refused: non-allowlisted contract, wrong chain, other selectors, type 4', async () => {
    await refused(signer.signUserTx('u1', tx({ to: NOT_A_TOKEN })), /allowlisted/)
    await refused(signer.signUserTx('u1', tx({ chainId: 1n })), /chainId/)
    await refused(signer.signUserTx('u1', tx({ data: '0x095ea7b3' + '00'.repeat(64) })), /selector/) // approve()
    await refused(signer.signUserTx('u1', tx({ type: 4 })), /type-2/)
    await refused(signer.signUserTx('u1', tx({ value: 1n })), /carries value/)
  })
})

describe('typed data', () => {
  const domain = { name: 'USD Coin', version: '2', chainId: 8453n, verifyingContract: USDC }
  const m3009 = { from: user, to: TREASURY, value: 5n, validAfter: 0n, validBefore: deadline, nonce: '0x' + '11'.repeat(32) }
  test('EIP-3009: only to treasury, only registry tokens, short window', async () => {
    await expect(signer.signUser('u1', { kind: 'eip3009', domain, message: m3009 })).resolves.toBeDefined()
    await refused(signer.signUser('u1', { kind: 'eip3009', domain, message: { ...m3009, to: ATTACKER } }), /treasury/)
    await refused(signer.signUser('u1', { kind: 'eip3009', domain: { ...domain, verifyingContract: NOT_A_TOKEN }, message: m3009 }), /registry token/)
    await refused(signer.signUser('u1', { kind: 'eip3009', domain: { ...domain, chainId: 1n }, message: m3009 }), /chainId/)
    await refused(signer.signUser('u1', { kind: 'eip3009', domain, message: { ...m3009, validBefore: BigInt(now + 86_400) } }), /validity/)
    await refused(signer.signUser('u1', { kind: 'eip3009', domain, message: { ...m3009, from: ATTACKER } }), /from/)
  })
  test('EIP-2612: exact amount to the Sweeper, never unlimited', async () => {
    const m = { owner: user, spender: SWEEPER_ADDRESS, value: 5n, nonce: 0n, deadline }
    await expect(signer.signUser('u1', { kind: 'permit', domain, message: m })).resolves.toBeDefined()
    await refused(signer.signUser('u1', { kind: 'permit', domain, message: { ...m, spender: ATTACKER } }), /Sweeper/)
    await refused(signer.signUser('u1', { kind: 'permit', domain, message: { ...m, value: (1n << 256n) - 1n } }), /unlimited/)
    await refused(signer.signUser('u1', { kind: 'permit', domain, message: { ...m, deadline: BigInt(now + 7200) } }), /validity/)
  })
  test('Sweeper and delegate authorisations bind the treasury', async () => {
    await refused(signer.signUser('u1', { kind: 'sweeperAuthorization', message: { token: USDC, owner: user, treasury: ATTACKER, amount: 1n, deadline } }), /treasury/)
    await refused(signer.signUser('u1', { kind: 'delegateSweep', message: { token: USDC, treasury: ATTACKER, amount: 1n, deadline } }), /treasury/)
    await refused(signer.signUser('u1', { kind: 'delegateSweep', message: { token: NOT_A_TOKEN, treasury: TREASURY, amount: 1n, deadline } }), /registry token/)
  })
  test('EIP-7702 authorisation with chainId 0 throws; only the SweepDelegate', async () => {
    await refused(signer.signUser('u1', { kind: 'eip7702Authorization', authorization: { chainId: 0n, address: SWEEP_DELEGATE_ADDRESS, nonce: 0n } }), /chainId 0/)
    await refused(signer.signUser('u1', { kind: 'eip7702Authorization', authorization: { chainId: 1n, address: SWEEP_DELEGATE_ADDRESS, nonce: 0n } }), /mismatch/)
    await refused(signer.signUser('u1', { kind: 'eip7702Authorization', authorization: { chainId: 8453n, address: ATTACKER, nonce: 0n } }), /SweepDelegate/)
    await expect(signer.signUser('u1', { kind: 'eip7702Authorization', authorization: { chainId: 8453n, address: SWEEP_DELEGATE_ADDRESS, nonce: 0n } })).resolves.toBeDefined()
  })
})

describe('relayer transactions', () => {
  const sig = { v: 27, r: 1n, s: 2n }
  const ctx = { userId: 'u1' }
  test('drip: only to the user\'s own address, capped', async () => {
    await expect(signer.signRelayerTx(tx({ to: user, data: '0x', value: 10n ** 15n }), ctx)).resolves.toMatch(/^0x02/)
    await refused(signer.signRelayerTx(tx({ to: ATTACKER, data: '0x', value: 1n }), ctx), /deposit address/)
    await refused(signer.signRelayerTx(tx({ to: user, data: '0x', value: 10n ** 18n }), ctx), /maxDripWei/)
  })
  test('EIP-3009 submission: recipient must be treasury', async () => {
    const good = encodeTransferWithAuthorization({ from: user, to: TREASURY, value: 1n, validAfter: 0n, validBefore: 9n, nonce: '0x' + '00'.repeat(32), ...sig })
    await expect(signer.signRelayerTx(tx({ data: good }), ctx)).resolves.toBeDefined()
    const bad = encodeTransferWithAuthorization({ from: user, to: ATTACKER, value: 1n, validAfter: 0n, validBefore: 9n, nonce: '0x' + '00'.repeat(32), ...sig })
    await refused(signer.signRelayerTx(tx({ data: bad }), ctx), /treasury/)
  })
  test('Sweeper submission: target and destination', async () => {
    const p = { token: USDC, owner: user, treasury: TREASURY, amount: 1n, deadline: 9n, permitSig: '0x' + '00'.repeat(65), sweepSig: '0x' + '00'.repeat(65) }
    await expect(signer.signRelayerTx(tx({ to: SWEEPER_ADDRESS, data: encodePullWithPermit(p) }), ctx)).resolves.toBeDefined()
    await refused(signer.signRelayerTx(tx({ to: SWEEPER_ADDRESS, data: encodePullWithPermit({ ...p, treasury: ATTACKER }) }), ctx), /treasury/)
    await refused(signer.signRelayerTx(tx({ to: ATTACKER, data: encodePullWithPermit(p) }), ctx), /Sweeper/)
  })
  test('7702 submission: delegate, chain, destination', async () => {
    const data = encodeDelegateSweep({ token: USDC, treasury: TREASURY, amount: 1n, deadline: 9n, sig: '0x' + '00'.repeat(65) })
    const auth = { chainId: 8453n, address: SWEEP_DELEGATE_ADDRESS, nonce: 0n, yParity: 0 as const, r: 1n, s: 1n }
    await expect(signer.signRelayerTx(tx({ type: 4, to: user, data, authorizationList: [auth] }), ctx)).resolves.toMatch(/^0x04/)
    await refused(signer.signRelayerTx(tx({ type: 4, to: user, data, authorizationList: [{ ...auth, chainId: 0n }] }), ctx), /chainId/)
    await refused(signer.signRelayerTx(tx({ type: 4, to: user, data, authorizationList: [{ ...auth, address: ATTACKER }] }), ctx), /SweepDelegate/)
    await refused(signer.signRelayerTx(tx({ to: user, data: encodeDelegateSweep({ token: USDC, treasury: ATTACKER, amount: 1n, deadline: 9n, sig: '0x' }) }), ctx), /treasury/)
    await refused(signer.signRelayerTx(tx({ to: ATTACKER, data }), ctx), /user account/)
  })
  test('anything else is refused', async () => {
    await refused(signer.signRelayerTx(tx({ data: encodeTransfer(TREASURY, 1n) }), ctx), /allowlisted/)
    await refused(signer.signRelayerTx(tx({ to: user, data: '0x', value: 1n, chainId: 10n }), ctx), /chainId/)
  })
  test('errors are typed', async () => {
    const e = await signer.signUserTx('u1', tx({ to: NOT_A_TOKEN })).catch((x) => x)
    expect(e).toBeInstanceOf(SigningRefusedError)
    expect(e).toBeInstanceOf(ConfigError)
  })
})
