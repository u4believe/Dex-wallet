import { createBase58check } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { secp256k1Address20 } from './evm.js'
import type { AddressCodec, AddressValidation } from './types.js'

const b58c = createBase58check(sha256)
const TRON_PREFIX = 0x41

export function validateTronAddress(address: string): AddressValidation {
  if (typeof address !== 'string' || address.length !== 34 || address[0] !== 'T') {
    return { ok: false, reason: 'not a 34-character base58 address starting with T' }
  }
  let payload: Uint8Array
  try {
    payload = b58c.decode(address)
  } catch {
    return { ok: false, reason: 'base58check checksum does not verify' }
  }
  if (payload.length !== 21) return { ok: false, reason: 'payload is not 21 bytes' }
  if (payload[0] !== TRON_PREFIX) return { ok: false, reason: 'first byte is not 0x41' }
  if (payload.subarray(1).every((b) => b === 0)) return { ok: false, reason: 'zero address' }
  return { ok: true, address }
}

export const tronCodec: AddressCodec = Object.freeze({
  family: 'tron',
  curve: 'secp256k1',
  coinType: 195,
  publicKeyToAddress: (publicKey: Uint8Array) =>
    b58c.encode(concatBytes(new Uint8Array([TRON_PREFIX]), secp256k1Address20(publicKey))),
  validateAddress: (address: string) => validateTronAddress(address),
})
