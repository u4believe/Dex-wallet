import { secp256k1 } from '@noble/curves/secp256k1.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { base58, bech32, hex as hexCodec } from '@scure/base'
import { getCodec } from './codecs/index.js'
import type { Family } from './codecs/types.js'
import type { KeyMaterial } from './dwp1.js'
import { ConfigError } from './errors.js'
import { Secret } from './secret.js'

const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')

/**
 * A relayer key supplied by the developer instead of the one derived from the
 * master secret. It only pays gas (and, on Tron, delegates energy): the chain
 * signers' guards still decide what it may sign.
 *
 * Accepted formats, per family (whitespace is trimmed):
 * - evm, tron: 32-byte hex, with or without 0x (MetaMask, TronLink exports)
 * - solana:    base58 64-byte secret key (Phantom export) or a JSON array of
 *              64 numbers (solana-keygen keypair file)
 * - sui:       `suiprivkey1…` (Sui wallet / `sui keytool export`, Ed25519 only) or 32-byte hex
 * - aptos:     `ed25519-priv-0x…` (AIP-80, Petra export) or 32-byte hex
 *
 * Error messages never contain the input.
 */
export class RelayerKey {
  readonly family: Family
  readonly address: string
  readonly publicKey: Uint8Array
  readonly #privateKey: Uint8Array

  private constructor(family: Family, privateKey: Uint8Array) {
    const codec = getCodec(family)
    const publicKey = codec.curve === 'secp256k1' ? secp256k1.getPublicKey(privateKey, true) : ed25519.getPublicKey(privateKey)
    this.family = family
    this.#privateKey = privateKey
    this.publicKey = publicKey
    this.address = codec.publicKeyToAddress(publicKey)
    Object.freeze(this)
  }

  static fromSecret(family: Family, secret: string | Secret<string>): RelayerKey {
    const key = secret instanceof Secret ? secret.reveal((s) => parseKey(family, s)) : parseKey(family, secret)
    return new RelayerKey(family, key)
  }

  /** Hand a copy of the key to `fn`; the copy is wiped afterwards (also for async `fn`). */
  withKey<R>(fn: (k: KeyMaterial) => R): R {
    const privateKey = Uint8Array.from(this.#privateKey)
    const wipe = () => privateKey.fill(0)
    let result: R
    try {
      result = fn(Object.freeze({ privateKey, publicKey: this.publicKey, address: this.address }))
    } catch (e) {
      wipe()
      throw e
    }
    if (result instanceof Promise) return result.finally(wipe) as R
    wipe()
    return result
  }

  /** Overwrite the key. Unusable afterwards. */
  destroy(): void {
    this.#privateKey.fill(0)
  }

  toString(): string {
    return `RelayerKey(${this.family}, ${this.address})`
  }

  toJSON(): { family: Family; address: string } {
    return { family: this.family, address: this.address }
  }

  [inspectSymbol](): string {
    return this.toString()
  }
}

const bad = (family: Family, expected: string) =>
  new ConfigError(`not a valid ${family} relayer private key (expected ${expected}); the value is not shown`)

const HEX32 = /^(0x)?[0-9a-fA-F]{64}$/

function hex32(s: string): Uint8Array {
  return hexCodec.decode(s.replace(/^0x/, '').toLowerCase())
}

function parseKey(family: Family, input: string): Uint8Array {
  const s = input.trim()
  const curve = getCodec(family).curve
  if (curve === 'secp256k1') {
    if (!HEX32.test(s)) throw bad(family, '32-byte hex, e.g. a MetaMask or TronLink export')
    const k = hex32(s)
    if (!secp256k1.utils.isValidSecretKey(k)) { k.fill(0); throw bad(family, 'a valid secp256k1 key') }
    return k
  }
  switch (family) {
    case 'solana': return parseSolana(s)
    case 'sui': return parseSui(s)
    case 'aptos': {
      const body = s.startsWith('ed25519-priv-') ? s.slice('ed25519-priv-'.length) : s
      if (!HEX32.test(body)) throw bad(family, '"ed25519-priv-0x…" or 32-byte hex')
      return hex32(body)
    }
    default:
      if (!HEX32.test(s)) throw bad(family, '32-byte hex')
      return hex32(s)
  }
}

function parseSolana(s: string): Uint8Array {
  const expected = 'a base58 secret key (Phantom export) or a solana-keygen JSON array'
  let full: Uint8Array
  if (s.startsWith('[')) {
    let arr: unknown
    try { arr = JSON.parse(s) } catch { throw bad('solana', expected) }
    if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) throw bad('solana', expected)
    full = Uint8Array.from(arr as number[])
  } else {
    try { full = base58.decode(s) } catch { throw bad('solana', expected) }
    if (full.length !== 64) { full.fill(0); throw bad('solana', expected) }
  }
  const seed = full.slice(0, 32)
  const pub = ed25519.getPublicKey(seed)
  const matches = pub.every((b, i) => b === full[32 + i])
  full.fill(0)
  if (!matches) { seed.fill(0); throw bad('solana', 'a secret key whose public half matches its seed') }
  return seed
}

function parseSui(s: string): Uint8Array {
  if (HEX32.test(s)) return hex32(s)
  if (!s.startsWith('suiprivkey1')) throw bad('sui', '"suiprivkey1…" or 32-byte hex')
  let bytes: Uint8Array
  try {
    const d = bech32.decodeToBytes(s)
    if (d.prefix !== 'suiprivkey') throw new Error('prefix')
    bytes = d.bytes
  } catch {
    throw bad('sui', '"suiprivkey1…" or 32-byte hex')
  }
  // flag byte: 0x00 Ed25519, 0x01 Secp256k1, 0x02 Secp256r1. The SDK's Sui relayer is Ed25519.
  if (bytes.length !== 33 || bytes[0] !== 0x00) {
    bytes.fill(0)
    throw bad('sui', 'an Ed25519 "suiprivkey1…" key (Secp256k1/Secp256r1 Sui keys are not supported)')
  }
  const seed = bytes.slice(1)
  bytes.fill(0)
  return seed
}
