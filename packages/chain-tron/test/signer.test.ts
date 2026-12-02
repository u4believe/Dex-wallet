import { describe, expect, test } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import { Dwp1Keyring, tronCodec } from '@dex-wallet/core'
import { SigningRefusedError, TronSweepSigner, encodeRawData, encodeTrc20Transfer, keyringTronRelayer, tronRelayerFromKey, txId, type TronContract } from '../src/index.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const TREASURY = kr.deriveAddress('tron-treasury', 'tron')
const ATTACKER = kr.deriveAddress('attacker', 'tron')
const user = kr.deriveAddress('u1', 'tron')
const relayer = kr.relayerAddress('tron')
const now = 1_800_000_000_000
const signer = new TronSweepSigner(kr, keyringTronRelayer(kr), {
  treasury: TREASURY, tokens: [USDT], maxDelegateSun: 10_000_000_000n, maxDripSun: 30_000_000n, now: () => now,
})
const raw = (contract: TronContract, extra: { expiration?: bigint; feeLimit?: bigint } = {}) =>
  encodeRawData({ contract, refBlockBytes: '1234', refBlockHash: 'ab'.repeat(8), expiration: extra.expiration ?? BigInt(now + 60_000), timestamp: BigInt(now), ...(extra.feeLimit ? { feeLimit: extra.feeLimit } : {}) })
const refused = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re)

describe('user key', () => {
  test('allowed: TRC-20 transfer and TRX transfer to the treasury', async () => {
    await expect(signer.signUser('u1', raw({ type: 'TriggerSmartContract', owner: user, contract: USDT, data: encodeTrc20Transfer(TREASURY, 5n) }, { feeLimit: 10_000_000n }))).resolves.toMatch(/^[0-9a-f]{130}$/)
    await expect(signer.signUser('u1', raw({ type: 'TransferContract', owner: user, to: TREASURY, amount: 9n }))).resolves.toBeDefined()
  })
  test('refused: non-treasury destination', async () => {
    await refused(signer.signUser('u1', raw({ type: 'TriggerSmartContract', owner: user, contract: USDT, data: encodeTrc20Transfer(ATTACKER, 5n) })), /recipient is not the treasury/)
    await refused(signer.signUser('u1', raw({ type: 'TransferContract', owner: user, to: ATTACKER, amount: 9n })), /not the treasury/)
  })
  test('refused: unknown token, approve(), call value, other contract types, wrong owner, high fee_limit', async () => {
    await refused(signer.signUser('u1', raw({ type: 'TriggerSmartContract', owner: user, contract: ATTACKER, data: encodeTrc20Transfer(TREASURY, 5n) })), /registry token/)
    const approve = '0x095ea7b3' + encodeTrc20Transfer(ATTACKER, 5n).slice(10)
    await refused(signer.signUser('u1', raw({ type: 'TriggerSmartContract', owner: user, contract: USDT, data: approve })), /only TRC-20 transfer/)
    await refused(signer.signUser('u1', raw({ type: 'TriggerSmartContract', owner: user, contract: USDT, data: encodeTrc20Transfer(TREASURY, 5n), callValue: 1n })), /TRX value/)
    await refused(signer.signUser('u1', raw({ type: 'DelegateResourceContract', owner: user, receiver: ATTACKER, balance: 1n, resource: 'ENERGY' })), /never signed by a user key/)
    await refused(signer.signUser('u1', raw({ type: 'TransferContract', owner: ATTACKER, to: TREASURY, amount: 1n })), /owner is not the user/)
    await refused(signer.signUser('u1', raw({ type: 'TriggerSmartContract', owner: user, contract: USDT, data: encodeTrc20Transfer(TREASURY, 5n) }, { feeLimit: 10n ** 12n })), /fee_limit/)
  })
  test('refused: far-future expiration', async () => {
    await refused(signer.signUser('u1', raw({ type: 'TransferContract', owner: user, to: TREASURY, amount: 1n }, { expiration: BigInt(now + 86_400_000) })), /expiration/)
  })
})

describe('relayer key', () => {
  test('allowed: activate, delegate, undelegate, drip — all to the user\'s own address', async () => {
    for (const c of [
      { type: 'AccountCreateContract', owner: relayer, account: user },
      { type: 'DelegateResourceContract', owner: relayer, receiver: user, balance: 5_000_000n, resource: 'ENERGY' },
      { type: 'DelegateResourceContract', owner: relayer, receiver: user, balance: 1_000_000n, resource: 'BANDWIDTH' },
      { type: 'UnDelegateResourceContract', owner: relayer, receiver: user, balance: 5_000_000n, resource: 'ENERGY' },
      { type: 'TransferContract', owner: relayer, to: user, amount: 20_000_000n },
    ] as TronContract[]) {
      await expect(signer.signRelayer('u1', raw(c))).resolves.toBeDefined()
    }
  })
  test('refused: anything aimed at another address', async () => {
    await refused(signer.signRelayer('u1', raw({ type: 'AccountCreateContract', owner: relayer, account: ATTACKER })), /user's deposit address/)
    await refused(signer.signRelayer('u1', raw({ type: 'DelegateResourceContract', owner: relayer, receiver: ATTACKER, balance: 1n, resource: 'ENERGY' })), /receiver/)
    await refused(signer.signRelayer('u1', raw({ type: 'TransferContract', owner: relayer, to: ATTACKER, amount: 1n })), /drip destination/)
  })
  test('refused: locked delegations, over-cap delegations and drips, staking, token calls', async () => {
    await refused(signer.signRelayer('u1', raw({ type: 'DelegateResourceContract', owner: relayer, receiver: user, balance: 1n, resource: 'ENERGY', lock: true })), /never locked/)
    await refused(signer.signRelayer('u1', raw({ type: 'DelegateResourceContract', owner: relayer, receiver: user, balance: 10n ** 15n, resource: 'ENERGY' })), /above cap/)
    await refused(signer.signRelayer('u1', raw({ type: 'TransferContract', owner: relayer, to: user, amount: 10n ** 12n })), /drip above cap/)
    await refused(signer.signRelayer('u1', raw({ type: 'FreezeBalanceV2Contract', owner: relayer, amount: 1n, resource: 'ENERGY' })), /not an allowlisted/)
    await refused(signer.signRelayer('u1', raw({ type: 'TriggerSmartContract', owner: relayer, contract: USDT, data: encodeTrc20Transfer(TREASURY, 1n) })), /not an allowlisted/)
  })
  test('staking is a separate operator path, relayer-owned only', async () => {
    await expect(signer.signStake(raw({ type: 'FreezeBalanceV2Contract', owner: relayer, amount: 100_000_000n, resource: 'ENERGY' }))).resolves.toBeDefined()
    await refused(signer.signStake(raw({ type: 'TransferContract', owner: relayer, to: ATTACKER, amount: 1n })), /staking its own TRX/)
  })
})

test('construction and treasury == user', () => {
  expect(() => new TronSweepSigner(kr, keyringTronRelayer(kr), { treasury: relayer, tokens: [], maxDelegateSun: 1n, maxDripSun: 1n })).toThrow(/relayer/)
  const s = new TronSweepSigner(kr, keyringTronRelayer(kr), { treasury: user, tokens: [], maxDelegateSun: 1n, maxDripSun: 1n })
  expect(() => s.userAddress('u1')).toThrow(SigningRefusedError)
})

describe('custom relayer key (tronRelayerFromKey)', () => {
  // Hardhat/anvil account #0, a published test key: a MetaMask key works on Tron too (same curve). NEVER FUND.
  const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
  const own = tronRelayerFromKey(KEY)
  const ownSigner = new TronSweepSigner(kr, own, { treasury: TREASURY, tokens: [USDT], maxDelegateSun: 10_000_000_000n, maxDripSun: 30_000_000n, now: () => now })

  test('the signature recovers to the custom key\'s own Tron address', async () => {
    expect(own.address).toBe(tronCodec.publicKeyToAddress(secp256k1.getPublicKey(hexToBytes(KEY), true)))
    const rawData = raw({ type: 'AccountCreateContract', owner: own.address, account: user })
    const sig = await ownSigner.signRelayer('u1', rawData)
    const recovered = secp256k1.Signature.fromBytes(hexToBytes(sig.slice(0, 128)), 'compact').addRecoveryBit(parseInt(sig.slice(128), 16) - 27)
      .recoverPublicKey(hexToBytes(txId(rawData)))
    expect(tronCodec.publicKeyToAddress(recovered.toBytes(true))).toBe(own.address)
  })

  test('the guards still apply: no other owner, no other receiver', async () => {
    await expect(ownSigner.signRelayer('u1', raw({ type: 'TransferContract', owner: own.address, to: ATTACKER, amount: 1n }))).rejects.toBeInstanceOf(SigningRefusedError)
    await expect(ownSigner.signRelayer('u1', raw({ type: 'AccountCreateContract', owner: relayer, account: user }))).rejects.toBeInstanceOf(SigningRefusedError)
  })
})
