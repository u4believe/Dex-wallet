import { describe, expect, test } from 'vitest'
import { bcs } from '@mysten/sui/bcs'
import { Dwp1Keyring } from '@dex-wallet/core'
import { SigningRefusedError, SuiSweepSigner, encodeTransactionData, keyringSuiRelayer, longAddr, parseStructTag, type TransactionData } from '../src/index.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const USDC = parseStructTag('0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC')
const FAKE = parseStructTag('0x' + '99'.repeat(32) + '::fake::FAKE')
const user = longAddr(kr.deriveAddress('u1', 'sui'))
const relayer = longAddr(kr.relayerAddress('sui'))
const treasury = longAddr(kr.deriveAddress('sui-treasury', 'sui'))
const attacker = longAddr(kr.deriveAddress('attacker', 'sui'))
const D = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'
const ref = (n: number) => ({ objectId: longAddr('0x' + n.toString(16)), version: 7n, digest: D })
const GAS = ref(99)
const signer = new SuiSweepSigner(kr, keyringSuiRelayer(kr), { treasury, coinTypes: [`${USDC.address}::usdc::USDC`, longAddr('0x2') + '::sui::SUI'] })
const pure = (a: string) => ({ Pure: bcs.Address.serialize(a).toBytes() })

const good = (): TransactionData => ({
  sender: user,
  inputs: [{ ImmOrOwned: ref(1) }, { ImmOrOwned: ref(2) }, { FundsWithdrawal: { max: 5n, coinType: USDC } }, pure(treasury)],
  commands: [
    { MoveCall: { package: '0x2', module: 'coin', function: 'redeem_funds', typeArguments: [USDC], arguments: [{ Input: 2 }] } },
    { MergeCoins: { destination: { Input: 0 }, sources: [{ Input: 1 }, { Result: 0 }] } },
    { TransferObjects: { objects: [{ Input: 0 }], address: { Input: 3 } } },
  ],
  gas: { payment: [GAS], owner: relayer, price: 1000n, budget: 5_000_000n },
})
const sign = (t: TransactionData, gas = [GAS]) => signer.signSweep('u1', encodeTransactionData(t), gas)
const refused = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re)

describe('sui signing guard', () => {
  test('allows the canonical sponsored sweep (coins + address balance → treasury)', async () => {
    await expect(sign(good())).resolves.toHaveLength(2)
  })
  test('refuses a non-treasury recipient', async () => {
    const t = good(); t.inputs[3] = pure(attacker)
    await refused(sign(t), /not the treasury/)
  })
  test('refuses touching the sponsor\'s GasCoin', async () => {
    const t1 = good(); t1.commands[2] = { TransferObjects: { objects: [{ GasCoin: true }], address: { Input: 3 } } }
    await refused(sign(t1), /GasCoin/)
    const t2 = good(); t2.commands[1] = { MergeCoins: { destination: { Input: 0 }, sources: [{ GasCoin: true }] } }
    await refused(sign(t2), /GasCoin/)
    const t3 = good(); t3.commands.splice(1, 0, { SplitCoins: { coin: { GasCoin: true }, amounts: [] } })
    await refused(sign(t3), /SplitCoins/)
  })
  test('refuses gas that is not exactly the leased coin, and gas above caps', async () => {
    await refused(sign(good(), [ref(98)]), /leased pool coins/)
    const t = good(); t.gas.payment = [GAS, ref(97)]
    await refused(sign(t, [GAS]), /leased pool coins/)
    const b = good(); b.gas.budget = 10n ** 12n
    await refused(sign(b), /budget above cap/)
  })
  test('refuses other Move calls and unlisted coin types', async () => {
    const t = good(); t.commands[0] = { MoveCall: { package: '0x2', module: 'pay', function: 'split_and_transfer', typeArguments: [USDC], arguments: [{ Input: 0 }] } }
    await refused(sign(t), /not an allowlisted call/)
    const f = good(); f.inputs[2] = { FundsWithdrawal: { max: 5n, coinType: FAKE } }; (f.commands[0] as { MoveCall: { typeArguments: unknown[] } }).MoveCall.typeArguments = [FAKE]
    await refused(sign(f), /registry asset/)
  })
  test('refuses wrong sender, wrong gas owner, treasury == user', async () => {
    const t = good(); t.sender = attacker
    await refused(sign(t), /sender is not the user/)
    const o = good(); o.gas.owner = attacker
    await refused(sign(o), /gas owner/)
    const s = new SuiSweepSigner(kr, keyringSuiRelayer(kr), { treasury: user, coinTypes: [] })
    expect(() => s.userAddress('u1')).toThrow(SigningRefusedError)
  })
  test('pool maintenance: relayer may only split its gas coin to itself', async () => {
    const split = (to: string): TransactionData => ({
      sender: relayer, inputs: [{ Pure: new Uint8Array(8).fill(1) }, pure(to)],
      commands: [{ SplitCoins: { coin: { GasCoin: true }, amounts: [{ Input: 0 }] } }, { TransferObjects: { objects: [{ NestedResult: [0, 0] }], address: { Input: 1 } } }],
      gas: { payment: [GAS], owner: relayer, price: 1000n, budget: 5_000_000n },
    })
    await expect(signer.signPoolSplit(encodeTransactionData(split(relayer)))).resolves.toBeTypeOf('string')
    await refused(signer.signPoolSplit(encodeTransactionData(split(attacker))), /only go to the relayer/)
  })
})
