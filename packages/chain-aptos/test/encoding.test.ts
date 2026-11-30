import { describe, expect, test } from 'vitest'
import * as sdk from '@aptos-labs/ts-sdk'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { Dwp1Keyring } from '@dex-wallet/core'
import {
  APT_METADATA, decodeRawTransaction, encodeRawTransaction, feePayerSigningMessage, signedFeePayerTx, txHash, type RawTransaction,
} from '../src/tx.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const USDC = '0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b'
const user = kr.deriveAddress('u1', 'aptos')
const treasury = kr.deriveAddress('aptos-treasury', 'aptos')
const relayer = kr.relayerAddress('aptos')
const hex = (b: Uint8Array) => bytesToHex(b)

const ours = (payload: RawTransaction['payload']): RawTransaction => ({
  sender: user, sequenceNumber: 3n, payload, maxGasAmount: 2_000n, gasUnitPrice: 100n, expirationTimestampSecs: 1_800_000_000n, chainId: 1,
})

function theirs(t: RawTransaction): sdk.RawTransaction {
  const p = t.payload
  const fn = p.kind === 'faTransfer'
    ? new sdk.EntryFunction(sdk.ModuleId.fromStr('0x1::primary_fungible_store'), new sdk.Identifier('transfer'),
        [sdk.parseTypeTag('0x1::fungible_asset::Metadata')],
        [sdk.AccountAddress.from(p.metadata), sdk.AccountAddress.from(p.to), new sdk.U64(p.amount)])
    : new sdk.EntryFunction(sdk.ModuleId.fromStr('0x1::aptos_account'), new sdk.Identifier('transfer'), [],
        [sdk.AccountAddress.from(p.to), new sdk.U64(p.amount)])
  return new sdk.RawTransaction(sdk.AccountAddress.from(t.sender), t.sequenceNumber, new sdk.TransactionPayloadEntryFunction(fn),
    t.maxGasAmount, t.gasUnitPrice, t.expirationTimestampSecs, new sdk.ChainId(t.chainId))
}

describe('BCS matches @aptos-labs/ts-sdk', () => {
  for (const payload of [
    { kind: 'faTransfer' as const, metadata: USDC, to: treasury, amount: 123_456_789n },
    { kind: 'aptTransfer' as const, to: treasury, amount: 5n * 10n ** 8n },
  ]) {
    test(payload.kind, () => {
      const t = ours(payload)
      const raw = encodeRawTransaction(t)
      const sdkRaw = theirs(t)
      expect(hex(raw)).toBe(hex(sdkRaw.bcsToBytes()))
      expect(decodeRawTransaction(raw)).toEqual({ ...t, sender: t.sender, payload: { ...payload, to: sdk.AccountAddress.from(payload.to).toStringLong(), ...(payload.kind === 'faTransfer' ? { metadata: sdk.AccountAddress.from(payload.metadata).toStringLong() } : {}) } })

      // fee-payer signing message
      const msg = feePayerSigningMessage(raw, relayer)
      const sdkMsg = sdk.generateSigningMessageForTransaction(new sdk.SimpleTransaction(sdkRaw, sdk.AccountAddress.from(relayer)))
      expect(hex(msg)).toBe(hex(sdkMsg))

      // signed transaction and hash
      const s = kr.withUserKey('u1', 'aptos', (k) => ({ pub: Uint8Array.from(k.publicKey), sig: ed25519.sign(msg, k.privateKey) }))
      const r = kr.withRelayerKey('aptos', (k) => ({ pub: Uint8Array.from(k.publicKey), sig: ed25519.sign(msg, k.privateKey) }))
      const signed = signedFeePayerTx(raw, s, relayer, r)
      const auth = new sdk.TransactionAuthenticatorFeePayer(
        new sdk.AccountAuthenticatorEd25519(new sdk.Ed25519PublicKey(s.pub), new sdk.Ed25519Signature(s.sig)),
        [], [],
        { address: sdk.AccountAddress.from(relayer), authenticator: new sdk.AccountAuthenticatorEd25519(new sdk.Ed25519PublicKey(r.pub), new sdk.Ed25519Signature(r.sig)) },
      )
      const sdkSigned = new sdk.SignedTransaction(sdkRaw, auth).bcsToBytes()
      expect(hex(signed)).toBe(hex(sdkSigned))
      expect(txHash(signed)).toBe(sdk.generateUserTransactionHash({
        transaction: new sdk.SimpleTransaction(sdkRaw, sdk.AccountAddress.from(relayer)),
        senderAuthenticator: new sdk.AccountAuthenticatorEd25519(new sdk.Ed25519PublicKey(s.pub), new sdk.Ed25519Signature(s.sig)),
        feePayerAuthenticator: new sdk.AccountAuthenticatorEd25519(new sdk.Ed25519PublicKey(r.pub), new sdk.Ed25519Signature(r.sig)),
      }))
    })
  }

  test('decoder refuses other functions, nested type args, trailing bytes', () => {
    const raw = encodeRawTransaction(ours({ kind: 'aptTransfer', to: treasury, amount: 1n }))
    expect(() => decodeRawTransaction(new Uint8Array([...raw, 0]))).toThrow(/trailing/)
    const other = new sdk.RawTransaction(sdk.AccountAddress.from(user), 0n, new sdk.TransactionPayloadEntryFunction(
      new sdk.EntryFunction(sdk.ModuleId.fromStr('0x1::coin'), new sdk.Identifier('transfer'), [sdk.parseTypeTag('0x1::aptos_coin::AptosCoin')], [sdk.AccountAddress.from(treasury), new sdk.U64(1n)]),
    ), 1n, 1n, 1n, new sdk.ChainId(1)).bcsToBytes()
    expect(() => decodeRawTransaction(other)).toThrow(/not an allowlisted/)
    const script = new sdk.RawTransaction(sdk.AccountAddress.from(user), 0n,
      new sdk.TransactionPayloadScript(new sdk.Script(new Uint8Array([1, 2]), [], [])), 1n, 1n, 1n, new sdk.ChainId(1)).bcsToBytes()
    expect(() => decodeRawTransaction(script)).toThrow(/entry-function/)
  })

  test('APT metadata is 0xa', () => {
    expect(APT_METADATA).toBe(sdk.AccountAddress.from('0xa').toStringLong())
  })
})
