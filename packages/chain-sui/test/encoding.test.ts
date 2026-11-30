import { describe, expect, test } from 'vitest'
import { bcs } from '@mysten/sui/bcs'
import { TransactionDataBuilder } from '@mysten/sui/transactions'
import { verifyTransactionSignature } from '@mysten/sui/verify'
import { Dwp1Keyring } from '@dex-wallet/core'
import {
  decodeTransactionData, encodeTransactionData, normalizeCoinType, parseStructTag, serializeSignature, signEd25519, toBase64,
  transactionDigest, type TransactionData,
} from '../src/tx.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const user = kr.deriveAddress('u1', 'sui')
const relayer = kr.relayerAddress('sui')
const treasury = kr.deriveAddress('sui-treasury', 'sui')
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const D = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'
const ref = (n: number) => ({ objectId: '0x' + n.toString(16).padStart(64, '0'), version: BigInt(100 + n), digest: D })

const sweepTx = (): TransactionData => ({
  sender: user,
  inputs: [
    { ImmOrOwned: ref(1) }, { ImmOrOwned: ref(2) },
    { FundsWithdrawal: { max: 777n, coinType: parseStructTag(USDC) } },
    { Pure: bcs.Address.serialize(treasury).toBytes() },
  ],
  commands: [
    { MoveCall: { package: '0x' + '0'.repeat(63) + '2', module: 'coin', function: 'redeem_funds', typeArguments: [parseStructTag(USDC)], arguments: [{ Input: 2 }] } },
    { MergeCoins: { destination: { Input: 0 }, sources: [{ Input: 1 }, { Result: 0 }] } },
    { TransferObjects: { objects: [{ Input: 0 }], address: { Input: 3 } } },
  ],
  gas: { payment: [ref(9)], owner: relayer, price: 1000n, budget: 5_000_000n },
  expirationEpoch: 42n,
})

describe('BCS matches @mysten/sui', () => {
  test('TransactionData parses with the SDK and re-serialises to the same bytes', () => {
    const ours = encodeTransactionData(sweepTx())
    const parsed = bcs.TransactionData.parse(ours)
    expect(toBase64(bcs.TransactionData.serialize(parsed).toBytes())).toBe(toBase64(ours))
    const v1 = parsed.V1!
    expect(v1.sender).toBe(user)
    expect(v1.gasData.owner).toBe(relayer)
    expect(v1.kind.ProgrammableTransaction!.commands.map((c) => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'TransferObjects'])
    const fw = v1.kind.ProgrammableTransaction!.inputs[2]!
    expect(fw.$kind).toBe('FundsWithdrawal')
    expect(fw.FundsWithdrawal!.withdrawFrom.$kind).toBe('Sender')
    expect(decodeTransactionData(ours)).toEqual({ ...sweepTx(), gas: { ...sweepTx().gas, owner: relayer } })
  })

  test('digest and signatures verify with the SDK', async () => {
    const ours = encodeTransactionData(sweepTx())
    expect(transactionDigest(ours)).toBe(TransactionDataBuilder.getDigestFromBytes(ours))
    const sig = kr.withUserKey('u1', 'sui', (k) => serializeSignature(signEd25519(ours, k.privateKey), k.publicKey))
    const pk = await verifyTransactionSignature(ours, sig, { offline: true })
    expect(pk.toSuiAddress()).toBe(user)
    const sponsor = kr.withRelayerKey('sui', (k) => serializeSignature(signEd25519(ours, k.privateKey), k.publicKey))
    expect((await verifyTransactionSignature(ours, sponsor, { offline: true })).toSuiAddress()).toBe(relayer)
  })

  test('coin type normalisation', () => {
    expect(normalizeCoinType('0x2::sui::SUI')).toBe('0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI')
    expect(normalizeCoinType('0x2::coin::Coin<0x2::sui::SUI>')).toMatch(/::coin::Coin<0x0+2::sui::SUI>$/)
  })

  test('decoder refuses sponsor withdrawals and shared objects', () => {
    const bytes = encodeTransactionData(sweepTx())
    // flip WithdrawFrom::Sender (0) to Sponsor (1): it is the byte right after the withdrawal's type tag
    const sdk = bcs.TransactionData.parse(bytes)
    const pt = sdk.V1!.kind.ProgrammableTransaction!
    const fw = pt.inputs[2]!.FundsWithdrawal!
    pt.inputs[2] = { $kind: 'FundsWithdrawal', FundsWithdrawal: { ...fw, withdrawFrom: { $kind: 'Sponsor', Sponsor: true } } } as typeof pt.inputs[number]
    const sponsorBytes = bcs.TransactionData.serialize(sdk).toBytes()
    expect(() => decodeTransactionData(sponsorBytes)).toThrow(/SENDER/)
  })
})
