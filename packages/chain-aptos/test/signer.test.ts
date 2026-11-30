import { describe, expect, test } from 'vitest'
import { Dwp1Keyring } from '@dex-wallet/core'
import { AptosSweepSigner, SigningRefusedError, encodeRawTransaction, keyringAptosRelayer, type RawTransaction } from '../src/index.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const USDC = '0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b'
const OTHER_FA = '0x' + '77'.repeat(32)
const treasury = kr.deriveAddress('aptos-treasury', 'aptos')
const attacker = kr.deriveAddress('attacker', 'aptos')
const user = kr.deriveAddress('u1', 'aptos')
const now = 1_800_000_000_000
const signer = new AptosSweepSigner(kr, keyringAptosRelayer(kr), { treasury, chainId: 1, metadata: [USDC], now: () => now })

const raw = (over: Partial<RawTransaction> = {}): Uint8Array => encodeRawTransaction({
  sender: user, sequenceNumber: 0n, payload: { kind: 'faTransfer', metadata: USDC, to: treasury, amount: 5n },
  maxGasAmount: 2_000n, gasUnitPrice: 100n, expirationTimestampSecs: BigInt(now / 1000 + 120), chainId: 1, ...over,
})
const refused = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re)

describe('aptos signing guard', () => {
  test('allows USDC and APT transfers to the treasury, sponsored', async () => {
    await expect(signer.sign('u1', raw())).resolves.toBeInstanceOf(Uint8Array)
    await expect(signer.sign('u1', raw({ payload: { kind: 'aptTransfer', to: treasury, amount: 9n } }))).resolves.toBeInstanceOf(Uint8Array)
  })
  test('refuses a non-treasury recipient', async () => {
    await refused(signer.sign('u1', raw({ payload: { kind: 'faTransfer', metadata: USDC, to: attacker, amount: 5n } })), /not the treasury/)
    await refused(signer.sign('u1', raw({ payload: { kind: 'aptTransfer', to: attacker, amount: 5n } })), /not the treasury/)
  })
  test('refuses unlisted assets, wrong chain, wrong sender, gas above caps, far expiry', async () => {
    await refused(signer.sign('u1', raw({ payload: { kind: 'faTransfer', metadata: OTHER_FA, to: treasury, amount: 5n } })), /registry asset/)
    await refused(signer.sign('u1', raw({ chainId: 2 })), /chain_id/)
    await refused(signer.sign('u1', raw({ sender: attacker })), /sender is not the user/)
    await refused(signer.sign('u1', raw({ maxGasAmount: 10n ** 9n })), /max_gas_amount/)
    await refused(signer.sign('u1', raw({ gasUnitPrice: 10n ** 9n })), /gas_unit_price/)
    await refused(signer.sign('u1', raw({ expirationTimestampSecs: BigInt(now / 1000 + 86_400) })), /expiration/)
  })
  test('construction: treasury is not the relayer; treasury == user is refused', () => {
    expect(() => new AptosSweepSigner(kr, keyringAptosRelayer(kr), { treasury: kr.relayerAddress('aptos'), chainId: 1, metadata: [] })).toThrow(/relayer/)
    const s = new AptosSweepSigner(kr, keyringAptosRelayer(kr), { treasury: user, chainId: 1, metadata: [] })
    expect(() => s.userAddress('u1')).toThrow(SigningRefusedError)
    expect(() => new AptosSweepSigner(kr, keyringAptosRelayer(kr), { treasury, chainId: 0, metadata: [] })).toThrow(/chainId/)
  })
})
