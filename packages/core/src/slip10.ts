import { hmac } from '@noble/hashes/hmac.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { ed25519 } from '@noble/curves/ed25519.js'

/**
 * SLIP-0010 for ed25519: hardened-only derivation.
 * https://github.com/satoshilabs/slips/blob/master/slip-0010.md
 */
export const HARDENED = 0x80000000

const ED25519_SEED_KEY = utf8ToBytes('ed25519 seed')

export interface Slip10Node {
  readonly privateKey: Uint8Array
  readonly chainCode: Uint8Array
}

export function slip10Master(seed: Uint8Array): Slip10Node {
  const I = hmac(sha512, ED25519_SEED_KEY, seed)
  const node = { privateKey: I.slice(0, 32), chainCode: I.slice(32) }
  I.fill(0)
  return node
}

/** `index` is the full 32-bit index; it must already carry the hardened bit. */
export function slip10Child(parent: Slip10Node, index: number): Slip10Node {
  if (!Number.isInteger(index) || index < HARDENED || index > 0xffffffff) {
    throw new RangeError('SLIP-0010 ed25519 supports hardened indices only')
  }
  const ser = new Uint8Array(4)
  new DataView(ser.buffer).setUint32(0, index, false)
  const data = concatBytes(new Uint8Array([0]), parent.privateKey, ser)
  const I = hmac(sha512, parent.chainCode, data)
  data.fill(0)
  const node = { privateKey: I.slice(0, 32), chainCode: I.slice(32) }
  I.fill(0)
  return node
}

export function wipeSlip10(node: Slip10Node): void {
  node.privateKey.fill(0)
  node.chainCode.fill(0)
}

/** Derive along a path of full 32-bit indices, wiping every intermediate node. */
export function slip10DerivePath(seed: Uint8Array, path: readonly number[]): Slip10Node {
  let node = slip10Master(seed)
  for (const index of path) {
    const next = slip10Child(node, index)
    wipeSlip10(node)
    node = next
  }
  return node
}

export const ed25519PublicKey = (privateKey: Uint8Array): Uint8Array => ed25519.getPublicKey(privateKey)
