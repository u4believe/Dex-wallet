import { base58 } from '@scure/base'
import { ed25519 } from '@noble/curves/ed25519.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js'
import type { AddressCodec, AddressValidation, ValidateOptions } from './types.js'

const assertPub32 = (pub: Uint8Array): Uint8Array => {
  if (pub.length !== 32) throw new TypeError('ed25519 public key must be 32 bytes')
  return pub
}

export function isOnEd25519Curve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes)
    return true
  } catch {
    return false
  }
}

// ---- Solana -------------------------------------------------------------

export function validateSolanaAddress(address: string, opts: ValidateOptions = {}): AddressValidation {
  if (typeof address !== 'string' || address.length < 32 || address.length > 44) {
    return { ok: false, reason: 'not a base58 string of plausible length' }
  }
  let bytes: Uint8Array
  try {
    bytes = base58.decode(address)
  } catch {
    return { ok: false, reason: 'not valid base58' }
  }
  if (bytes.length !== 32) return { ok: false, reason: 'does not decode to 32 bytes' }
  if (base58.encode(bytes) !== address) return { ok: false, reason: 'non-canonical base58' }
  if (!opts.allowOffCurve && !isOnEd25519Curve(bytes)) {
    return { ok: false, reason: 'not a valid ed25519 point (off-curve / PDA)' }
  }
  return { ok: true, address }
}

export const solanaCodec: AddressCodec = Object.freeze({
  family: 'solana',
  curve: 'ed25519',
  coinType: 501,
  publicKeyToAddress: (pub: Uint8Array) => base58.encode(assertPub32(pub)),
  validateAddress: validateSolanaAddress,
})

// ---- Sui ----------------------------------------------------------------

const SUI_ED25519_FLAG = 0x00
const HEX64 = /^0x[0-9a-fA-F]{64}$/

export function validateSuiAddress(address: string): AddressValidation {
  if (typeof address !== 'string' || !HEX64.test(address)) {
    return { ok: false, reason: 'not 0x followed by 32 bytes of hex' }
  }
  return { ok: true, address: address.toLowerCase() }
}

export const suiCodec: AddressCodec = Object.freeze({
  family: 'sui',
  curve: 'ed25519',
  coinType: 784,
  publicKeyToAddress: (pub: Uint8Array) =>
    '0x' + bytesToHex(blake2b(concatBytes(new Uint8Array([SUI_ED25519_FLAG]), assertPub32(pub)), { dkLen: 32 })),
  validateAddress: (address: string) => validateSuiAddress(address),
})

// ---- Aptos --------------------------------------------------------------

const APTOS_SINGLE_ED25519 = 0x00
const APTOS_HEX = /^0x[0-9a-fA-F]{1,64}$/

/** Accepts the AIP-40 legacy zero-trimmed form on input; always returns the full 66-char form. */
export function validateAptosAddress(address: string): AddressValidation {
  if (typeof address !== 'string' || !APTOS_HEX.test(address)) {
    return { ok: false, reason: 'not 0x followed by up to 32 bytes of hex' }
  }
  return { ok: true, address: '0x' + address.slice(2).toLowerCase().padStart(64, '0') }
}

export const aptosCodec: AddressCodec = Object.freeze({
  family: 'aptos',
  curve: 'ed25519',
  coinType: 637,
  publicKeyToAddress: (pub: Uint8Array) =>
    '0x' + bytesToHex(sha3_256(concatBytes(assertPub32(pub), new Uint8Array([APTOS_SINGLE_ED25519])))),
  validateAddress: (address: string) => validateAptosAddress(address),
})
