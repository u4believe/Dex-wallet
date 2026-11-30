import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import type { AddressCodec, AddressValidation, ValidateOptions } from './types.js'

/** keccak256 of the 64-byte uncompressed point (sans 0x04 prefix), last 20 bytes. */
export function secp256k1Address20(publicKey: Uint8Array): Uint8Array {
  const pub65 = secp256k1.Point.fromBytes(publicKey).toBytes(false)
  return keccak_256(pub65.subarray(1)).slice(12)
}

export function toChecksumAddress(hex40: string): string {
  const lower = hex40.toLowerCase()
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)))
  let out = '0x'
  for (let i = 0; i < 40; i++) {
    const c = lower[i]!
    out += parseInt(hash[i]!, 16) >= 8 ? c.toUpperCase() : c
  }
  return out
}

const HEX40 = /^0x[0-9a-fA-F]{40}$/

export function validateEvmAddress(address: string, opts: ValidateOptions = {}): AddressValidation {
  if (typeof address !== 'string' || !HEX40.test(address)) {
    return { ok: false, reason: 'not 0x followed by 20 bytes of hex' }
  }
  const body = address.slice(2)
  const checksummed = toChecksumAddress(body)
  if (/^0+$/.test(body)) return { ok: false, reason: 'zero address' }
  const isMixed = body !== body.toLowerCase() && body !== body.toUpperCase()
  if (isMixed) {
    if (checksummed !== address) return { ok: false, reason: 'EIP-55 checksum does not verify' }
  } else if (opts.requireChecksum) {
    return { ok: false, reason: 'address must be EIP-55 checksummed (mixed case)' }
  }
  return { ok: true, address: checksummed }
}

export const evmCodec: AddressCodec = Object.freeze({
  family: 'evm',
  curve: 'secp256k1',
  coinType: 60,
  publicKeyToAddress: (publicKey: Uint8Array) => toChecksumAddress(bytesToHex(secp256k1Address20(publicKey))),
  validateAddress: validateEvmAddress,
})
