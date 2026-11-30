import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { Secret } from './secret.js'
import { FingerprintMismatchError, MasterSecretError, UserIdError } from './errors.js'
import { HARDENED, ed25519PublicKey, slip10DerivePath, wipeSlip10 } from './slip10.js'
import { getCodec, type Curve, type Family } from './codecs/index.js'

export const SCHEME_ID = 'DWP-1' as const
export type SchemeId = typeof SCHEME_ID

const PURPOSE = 44
const MAX_INDEX = 0x7fffffff
const MAX_USER_ID_BYTES = 256
const SYSTEM_RELAYER = 0
// m/44'/coin'/account'/1' is reserved for future system accounts.

const te = (s: string) => utf8ToBytes(s)

// ---------------------------------------------------------------------------
// Master secret ingestion
// ---------------------------------------------------------------------------

export type MasterSecretKind = 'mnemonic' | 'raw-key'

export interface IngestedSecret {
  kind: MasterSecretKind
  seed64: Uint8Array
  /** Present only for raw-key input: the pasted secp256k1 key itself (default EVM relayer). */
  rawKey?: Uint8Array
}

const RAW_KEY_RE = /^0x[0-9a-fA-F]{64}$/

/**
 * A: BIP-39 mnemonic (12 or 24 words) → PBKDF2 seed, standard BIP-39.
 * B: 0x-prefixed 32-byte secp256k1 key → HKDF-SHA512(key, "DWP-1/master-seed", "v1", 64).
 * The HKDF step means a pasted key is never itself a user signing key.
 */
export function ingestMasterSecret(secret: string, passphrase = ''): IngestedSecret {
  if (typeof secret !== 'string') throw new MasterSecretError('Master secret must be a string')
  const trimmed = secret.trim()

  if (RAW_KEY_RE.test(trimmed)) {
    if (passphrase) throw new MasterSecretError('A passphrase applies only to mnemonic input')
    const rawKey = hexToBytes(trimmed.slice(2))
    if (!secp256k1.utils.isValidSecretKey(rawKey)) {
      rawKey.fill(0)
      throw new MasterSecretError('Raw key is not a valid secp256k1 private key')
    }
    const seed64 = hkdf(sha512, rawKey, te('DWP-1/master-seed'), te('v1'), 64)
    return { kind: 'raw-key', seed64, rawKey }
  }

  if (trimmed.startsWith('0x')) {
    throw new MasterSecretError('Hex master secret must be exactly 32 bytes (0x + 64 hex chars)')
  }

  const words = trimmed.normalize('NFKD').split(/\s+/)
  if (words.length !== 12 && words.length !== 24) {
    throw new MasterSecretError('Mnemonic must be 12 or 24 words')
  }
  const mnemonic = words.join(' ')
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new MasterSecretError('Mnemonic checksum or wordlist check failed')
  }
  return { kind: 'mnemonic', seed64: mnemonicToSeedSync(mnemonic, passphrase) }
}

// ---------------------------------------------------------------------------
// Pure scheme functions
// ---------------------------------------------------------------------------

export const derivePepper = (seed64: Uint8Array): Uint8Array =>
  hkdf(sha512, seed64, te('DWP-1/index-pepper'), te('v1'), 32)

export const fingerprintFromPepper = (pepper32: Uint8Array): string =>
  bytesToHex(hmac(sha256, pepper32, te('fingerprint')).slice(0, 4))

/** NFC, trimmed, not case-folded. Empty and >256 UTF-8 bytes rejected. */
export function normalizeUserId(userId: string): Uint8Array {
  if (typeof userId !== 'string') throw new UserIdError('userId must be a string')
  const bytes = te(userId.normalize('NFC').trim())
  if (bytes.length === 0) throw new UserIdError('userId must not be empty')
  if (bytes.length > MAX_USER_ID_BYTES) throw new UserIdError(`userId exceeds ${MAX_USER_ID_BYTES} UTF-8 bytes`)
  return bytes
}

export type UserIndices = readonly [i1: number, i2: number, i3: number]

/** HMAC-SHA512(pepper, "u|" || userId) → first 96 bits → three 31-bit hardened indices. */
export function userIdToIndices(pepper32: Uint8Array, userId: string): UserIndices {
  const h = hmac(sha512, pepper32, concatBytes(te('u|'), normalizeUserId(userId)))
  const n96 = BigInt('0x' + bytesToHex(h.subarray(0, 12)))
  const mask = BigInt(MAX_INDEX)
  return Object.freeze([
    Number((n96 >> 62n) & mask),
    Number((n96 >> 31n) & mask),
    Number(n96 & mask),
  ] as const)
}

export function assertAccount(account: number): number {
  if (!Number.isInteger(account) || account < 0 || account > MAX_INDEX) {
    throw new MasterSecretError(`account must be an integer in [0, ${MAX_INDEX}]`)
  }
  return account
}

/** Unhardened indices for display; every one is applied hardened. */
export const userPath = (coinType: number, account: number, [i1, i2, i3]: UserIndices): number[] => [
  PURPOSE, coinType, account, i1, i2, i3,
]
export const systemPath = (coinType: number, account: number, slot: number): number[] => [
  PURPOSE, coinType, account, slot,
]
export const formatPath = (path: readonly number[]): string => 'm/' + path.map((i) => `${i}'`).join('/')

// ---------------------------------------------------------------------------
// Curve derivers — looked up by curve, never switched on family.
// ---------------------------------------------------------------------------

interface DerivedKey {
  privateKey: Uint8Array
  publicKey: Uint8Array
  wipe(): void
}

type Deriver = (seed64: Uint8Array, path: readonly number[]) => DerivedKey

const deriveSecp256k1: Deriver = (seed64, path) => {
  let node = HDKey.fromMasterSeed(seed64)
  for (const i of path) {
    const next = node.deriveChild(i + HARDENED)
    node.wipePrivateData()
    node = next
  }
  const privateKey = Uint8Array.from(node.privateKey!)
  const publicKey = Uint8Array.from(node.publicKey!)
  node.wipePrivateData()
  return { privateKey, publicKey, wipe: () => privateKey.fill(0) }
}

const deriveEd25519: Deriver = (seed64, path) => {
  const node = slip10DerivePath(seed64, path.map((i) => i + HARDENED))
  const privateKey = Uint8Array.from(node.privateKey)
  wipeSlip10(node)
  return { privateKey, publicKey: ed25519PublicKey(privateKey), wipe: () => privateKey.fill(0) }
}

const DERIVERS: Readonly<Record<Curve, Deriver>> = Object.freeze({
  secp256k1: deriveSecp256k1,
  ed25519: deriveEd25519,
})

// ---------------------------------------------------------------------------
// Keyring
// ---------------------------------------------------------------------------

export interface KeyringOptions {
  account?: number
  passphrase?: string
  /** Throws FingerprintMismatchError on mismatch. Set this in production. */
  expectedFingerprint?: string
}

export interface DerivedAddress {
  family: Family
  address: string
  schemeId: SchemeId
}

/** Material handed to signing callbacks. Zeroed as soon as the callback settles. */
export interface KeyMaterial {
  readonly privateKey: Uint8Array
  readonly publicKey: Uint8Array
  readonly address: string
}

/**
 * The single entry point for the master secret. Holds the 64-byte seed and the
 * pepper in private fields; neither is reachable from outside this class.
 */
export class Dwp1Keyring {
  readonly schemeId: SchemeId = SCHEME_ID
  readonly account: number
  readonly kind: MasterSecretKind
  readonly #seed: Uint8Array
  readonly #pepper: Uint8Array
  readonly #rawKey: Uint8Array | undefined
  readonly #fingerprint: string

  private constructor(ingested: IngestedSecret, account: number) {
    this.account = assertAccount(account)
    this.kind = ingested.kind
    this.#seed = ingested.seed64
    this.#rawKey = ingested.rawKey
    this.#pepper = derivePepper(ingested.seed64)
    this.#fingerprint = fingerprintFromPepper(this.#pepper)
  }

  static fromMasterSecret(secret: string | Secret<string>, opts: KeyringOptions = {}): Dwp1Keyring {
    const ingested =
      secret instanceof Secret
        ? secret.reveal((s) => ingestMasterSecret(s, opts.passphrase))
        : ingestMasterSecret(secret, opts.passphrase)
    const kr = new Dwp1Keyring(ingested, opts.account ?? 0)
    if (opts.expectedFingerprint !== undefined) {
      const expected = opts.expectedFingerprint.toLowerCase().replace(/^0x/, '')
      if (expected !== kr.#fingerprint) {
        kr.destroy()
        throw new FingerprintMismatchError(expected, kr.#fingerprint)
      }
    }
    return kr
  }

  /** Non-secret 4-byte fingerprint of the master secret (independent of `account`). */
  fingerprint(): string {
    return this.#fingerprint
  }

  userIndices(userId: string): UserIndices {
    return userIdToIndices(this.#pepper, userId)
  }

  userPath(userId: string, family: Family): string {
    return formatPath(userPath(getCodec(family).coinType, this.account, this.userIndices(userId)))
  }

  /** Pure: no clock, no randomness, no I/O. Does not consult the registry. */
  deriveAddress(userId: string, family: Family): string {
    return this.withUserKey(userId, family, (k) => k.address)
  }

  deriveAddresses(userId: string, families: readonly Family[]): Record<Family, string> {
    const out = {} as Record<Family, string>
    for (const f of families) out[f] = this.deriveAddress(userId, f)
    return out
  }

  relayerAddress(family: Family): string {
    return this.withRelayerKey(family, (k) => k.address)
  }

  /**
   * The relayer for EVM is the pasted key itself when the secret was a raw key
   * (the developer recognises it). Every other case, and every other family,
   * derives at m/44'/coin'/account'/0'.
   */
  relayerPath(family: Family): string {
    if (family === 'evm' && this.#rawKey) return 'raw-key'
    return formatPath(systemPath(getCodec(family).coinType, this.account, SYSTEM_RELAYER))
  }

  withUserKey<R>(userId: string, family: Family, fn: (k: KeyMaterial) => R): R {
    const codec = getCodec(family)
    const path = userPath(codec.coinType, this.account, this.userIndices(userId))
    return this.#withDerived(codec.curve, path, family, fn)
  }

  withRelayerKey<R>(family: Family, fn: (k: KeyMaterial) => R): R {
    const codec = getCodec(family)
    if (family === 'evm' && this.#rawKey && codec.curve === 'secp256k1') {
      const privateKey = Uint8Array.from(this.#rawKey)
      const publicKey = secp256k1.getPublicKey(privateKey, true)
      return settle({ privateKey, publicKey, address: codec.publicKeyToAddress(publicKey) }, () => privateKey.fill(0), fn)
    }
    const path = systemPath(codec.coinType, this.account, SYSTEM_RELAYER)
    return this.#withDerived(codec.curve, path, family, fn)
  }

  #withDerived<R>(curve: Curve, path: number[], family: Family, fn: (k: KeyMaterial) => R): R {
    const key = DERIVERS[curve](this.#seed, path)
    const address = getCodec(family).publicKeyToAddress(key.publicKey)
    return settle({ privateKey: key.privateKey, publicKey: key.publicKey, address }, key.wipe, fn)
  }

  /** Overwrite seed, pepper and raw key. The keyring is unusable afterwards. */
  destroy(): void {
    this.#seed.fill(0)
    this.#pepper.fill(0)
    this.#rawKey?.fill(0)
  }

  toString(): string {
    return `Dwp1Keyring(${SCHEME_ID}, fingerprint=${this.#fingerprint}, account=${this.account})`
  }

  toJSON(): { schemeId: SchemeId; fingerprint: string; account: number } {
    return { schemeId: SCHEME_ID, fingerprint: this.#fingerprint, account: this.account }
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString()
  }
}

/** Run fn, wiping key material afterwards — including after an async fn settles. */
function settle<R>(k: KeyMaterial, wipe: () => void, fn: (k: KeyMaterial) => R): R {
  let result: R
  try {
    result = fn(Object.freeze(k))
  } catch (e) {
    wipe()
    throw e
  }
  if (result instanceof Promise) {
    return result.finally(wipe) as R
  }
  wipe()
  return result
}
