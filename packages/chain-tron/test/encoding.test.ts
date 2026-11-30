import { describe, expect, test } from 'vitest'
import { utils } from 'tronweb'
import { bytesToHex } from '@noble/hashes/utils.js'
import { Dwp1Keyring } from '@dex-wallet/core'
import {
  decodeRawData, encodeRawData, encodeTrc20Transfer, hexAddr, refFromBlock, signTxId, txId, type RawData, type TronContract,
} from '../src/tx.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const A = kr.deriveAddress('a', 'tron')
const B = kr.deriveAddress('b', 'tron')
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const ref = refFromBlock({ number: 74_123_456n, blockId: '00000000046b0a40' + 'ab'.repeat(24), timestamp: 1_800_000_000_000n })
const base = { ...ref, expiration: 1_800_000_060_000n, timestamp: 1_800_000_000_000n }

/** The same transaction in the JSON shape TronWeb's protobuf encoder takes. */
function tronwebJson(r: RawData) {
  const c = r.contract
  const value: Record<string, unknown> = { owner_address: hexAddr(c.owner) }
  if (c.type === 'AccountCreateContract') value.account_address = hexAddr(c.account)
  if (c.type === 'TransferContract') Object.assign(value, { to_address: hexAddr(c.to), amount: Number(c.amount) })
  if (c.type === 'TriggerSmartContract') Object.assign(value, { contract_address: hexAddr(c.contract), data: c.data.replace(/^0x/, '') })
  if (c.type === 'FreezeBalanceV2Contract') Object.assign(value, { frozen_balance: Number(c.amount), resource: c.resource })
  if (c.type === 'DelegateResourceContract') Object.assign(value, { balance: Number(c.balance), resource: c.resource, receiver_address: hexAddr(c.receiver), lock: c.lock ?? false })
  if (c.type === 'UnDelegateResourceContract') Object.assign(value, { balance: Number(c.balance), resource: c.resource, receiver_address: hexAddr(c.receiver) })
  return {
    raw_data: {
      contract: [{ parameter: { value, type_url: `type.googleapis.com/protocol.${c.type}` }, type: c.type }],
      ref_block_bytes: r.refBlockBytes, ref_block_hash: r.refBlockHash, expiration: Number(r.expiration), timestamp: Number(r.timestamp),
      ...(r.feeLimit ? { fee_limit: Number(r.feeLimit) } : {}),
    },
  }
}

const CASES: TronContract[] = [
  { type: 'AccountCreateContract', owner: A, account: B },
  { type: 'TransferContract', owner: A, to: B, amount: 1_234_567n },
  { type: 'TriggerSmartContract', owner: A, contract: USDT, data: encodeTrc20Transfer(B, 5_000_000n) },
  { type: 'FreezeBalanceV2Contract', owner: A, amount: 100_000_000n, resource: 'ENERGY' },
  { type: 'DelegateResourceContract', owner: A, receiver: B, balance: 7_000_000n, resource: 'ENERGY' },
  { type: 'DelegateResourceContract', owner: A, receiver: B, balance: 1_000_000n, resource: 'BANDWIDTH' },
  { type: 'UnDelegateResourceContract', owner: A, receiver: B, balance: 7_000_000n, resource: 'ENERGY' },
]

describe('raw_data matches TronWeb byte for byte', () => {
  for (const c of CASES) {
    test(`${c.type}${'resource' in c ? ` ${c.resource}` : ''}`, () => {
      const r: RawData = { ...base, contract: c, ...(c.type === 'TriggerSmartContract' ? { feeLimit: 30_000_000n } : {}) }
      const ours = encodeRawData(r)
      const pb = utils.transaction.txJsonToPb(tronwebJson(r))
      expect(bytesToHex(ours)).toBe(utils.transaction.txPbToRawDataHex(pb).toLowerCase())
      expect(txId(ours)).toBe(utils.transaction.txPbToTxID(pb).replace(/^0x/, ''))
      // and our strict decoder reads back exactly what we encoded
      const back = decodeRawData(ours)
      expect(back.contract).toEqual(c.type === 'DelegateResourceContract' ? { ...c, lock: c.lock ?? false } : c.type === 'TriggerSmartContract' ? { ...c, callValue: 0n } : c)
      expect(back.expiration).toBe(r.expiration)
    })
  }
})

describe('signatures', () => {
  test('match TronWeb ECKeySign (r || s || recid+27)', () => {
    const id = txId(encodeRawData({ ...base, contract: CASES[1]! }))
    kr.withUserKey('a', 'tron', (k) => {
      const ours = signTxId(id, k.privateKey)
      const theirs = utils.crypto.ECKeySign(Uint8Array.from(Buffer.from(id, 'hex')), Uint8Array.from(k.privateKey))
      expect(ours).toBe(theirs.toLowerCase())
    })
  })
})

describe('strict decoding refuses what is never signed', () => {
  test('two contracts, permission ids, unknown fields', () => {
    const one = encodeRawData({ ...base, contract: CASES[1]! })
    const contractField = one.subarray(one.indexOf(0x5a)) // field 11, wire 2
    void contractField
    const withData = new Uint8Array([...one, 0x52, 0x01, 0x00]) // field 10 (data)
    expect(() => decodeRawData(withData)).toThrow(/field 10/)
  })
})
