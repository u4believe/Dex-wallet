import { blake2b } from '@noble/hashes/blake2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { base58, base64 } from '@scure/base'
import { ConfigError } from '@dex-wallet/core'

/**
 * Sui TransactionData in BCS — only the programmable-transaction subset sweeps
 * use. Built locally; the guard decodes the exact bytes before any key signs.
 */

// ---------------------------------------------------------------------------
// BCS primitives
// ---------------------------------------------------------------------------

export function uleb(n: number): Uint8Array {
  const out: number[] = []
  let v = n
  do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b) } while (v)
  return new Uint8Array(out)
}
export const u8 = (n: number) => new Uint8Array([n])
export const u16 = (n: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b }
export const u64 = (n: bigint) => {
  if (n < 0n || n >= 1n << 64n) throw new ConfigError('u64 out of range')
  const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b
}
const bytes = (b: Uint8Array) => concatBytes(uleb(b.length), b)
const str = (s: string) => bytes(utf8ToBytes(s))
const vec = <T>(xs: readonly T[], f: (x: T) => Uint8Array) => concatBytes(uleb(xs.length), ...xs.map(f))

export function addr(a: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(a)) throw new ConfigError('not a Sui address', 'ADDRESS_INVALID')
  return hexToBytes(a.slice(2).padStart(64, '0'))
}
export const addrHex = (b: Uint8Array) => '0x' + bytesToHex(b)
export const longAddr = (a: string) => addrHex(addr(a))

class Reader {
  at = 0
  constructor(readonly buf: Uint8Array) {}
  #need(n: number) { if (this.at + n > this.buf.length) throw new ConfigError('truncated BCS') }
  u8() { this.#need(1); return this.buf[this.at++]! }
  u16() { this.#need(2); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.at).getUint16(0, true); this.at += 2; return v }
  u64() { this.#need(8); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.at).getBigUint64(0, true); this.at += 8; return v }
  uleb() { let v = 0, s = 0; for (let i = 0; i < 5; i++) { const b = this.u8(); v |= (b & 0x7f) << s; if (!(b & 0x80)) return v >>> 0; s += 7 } throw new ConfigError('uleb too long') }
  fixed(n: number) { this.#need(n); const b = this.buf.slice(this.at, this.at + n); this.at += n; return b }
  bytes() { return this.fixed(this.uleb()) }
  str() { return new TextDecoder().decode(this.bytes()) }
  addr() { return addrHex(this.fixed(32)) }
  vec<T>(f: () => T): T[] { const n = this.uleb(); const out: T[] = []; for (let i = 0; i < n; i++) out.push(f()); return out }
  end() { if (this.at !== this.buf.length) throw new ConfigError('trailing bytes after TransactionData') }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ObjectRef { objectId: string; version: bigint; digest: string /* base58, 32 bytes */ }
export interface StructTag { address: string; module: string; name: string; typeParams: StructTag[] }

export type CallArg =
  | { Pure: Uint8Array }
  | { ImmOrOwned: ObjectRef }
  /** Withdraw up to `max` of `coinType` from the SENDER's address balance. */
  | { FundsWithdrawal: { max: bigint; coinType: StructTag } }

export type Argument = { GasCoin: true } | { Input: number } | { Result: number } | { NestedResult: [number, number] }

export type Command =
  | { MoveCall: { package: string; module: string; function: string; typeArguments: StructTag[]; arguments: Argument[] } }
  | { TransferObjects: { objects: Argument[]; address: Argument } }
  | { SplitCoins: { coin: Argument; amounts: Argument[] } }
  | { MergeCoins: { destination: Argument; sources: Argument[] } }

export interface TransactionData {
  sender: string
  inputs: CallArg[]
  commands: Command[]
  gas: { payment: ObjectRef[]; owner: string; price: bigint; budget: bigint }
  /** Last epoch the tx is valid in; undefined = no expiration. */
  expirationEpoch?: bigint
}

// ---------------------------------------------------------------------------
// Coin types
// ---------------------------------------------------------------------------

/** "0x2::coin::Coin<0x2::sui::SUI>" → StructTag. Only struct type params are supported. */
export function parseStructTag(s: string): StructTag {
  const m = /^(0x[0-9a-fA-F]+)::(\w+)::(\w+)(?:<(.+)>)?$/.exec(s.trim())
  if (!m) throw new ConfigError(`not a struct type: ${s}`)
  const params: StructTag[] = []
  if (m[4]) {
    let depth = 0, start = 0
    const inner = m[4]
    for (let i = 0; i <= inner.length; i++) {
      const c = inner[i]
      if (c === '<') depth++
      else if (c === '>') depth--
      else if ((c === ',' && depth === 0) || i === inner.length) { params.push(parseStructTag(inner.slice(start, i))); start = i + 1 }
    }
  }
  return { address: longAddr(m[1]!), module: m[2]!, name: m[3]!, typeParams: params }
}
export const structTagToString = (t: StructTag): string =>
  `${t.address}::${t.module}::${t.name}${t.typeParams.length ? `<${t.typeParams.map(structTagToString).join(', ')}>` : ''}`
export const normalizeCoinType = (s: string) => structTagToString(parseStructTag(s))

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

const objectRef = (r: ObjectRef) => {
  const d = base58.decode(r.digest)
  if (d.length !== 32) throw new ConfigError('object digest must be 32 bytes')
  return concatBytes(addr(r.objectId), u64(r.version), bytes(d))
}
const typeTag = (t: StructTag): Uint8Array => concatBytes(u8(7), addr(t.address), str(t.module), str(t.name), vec(t.typeParams, typeTag))
const argument = (a: Argument): Uint8Array =>
  'GasCoin' in a ? u8(0) : 'Input' in a ? concatBytes(u8(1), u16(a.Input)) : 'Result' in a ? concatBytes(u8(2), u16(a.Result)) : concatBytes(u8(3), u16(a.NestedResult[0]), u16(a.NestedResult[1]))
const callArg = (c: CallArg): Uint8Array => {
  if ('Pure' in c) return concatBytes(u8(0), bytes(c.Pure))
  if ('ImmOrOwned' in c) return concatBytes(u8(1), u8(0), objectRef(c.ImmOrOwned))
  // FundsWithdrawal { reservation: MaxAmountU64, typeArg: Balance(TypeTag), withdrawFrom: Sender }
  return concatBytes(u8(2), u8(0), u64(c.FundsWithdrawal.max), u8(0), typeTag(c.FundsWithdrawal.coinType), u8(0))
}
const command = (c: Command): Uint8Array => {
  if ('MoveCall' in c) {
    const m = c.MoveCall
    return concatBytes(u8(0), addr(m.package), str(m.module), str(m.function), vec(m.typeArguments, typeTag), vec(m.arguments, argument))
  }
  if ('TransferObjects' in c) return concatBytes(u8(1), vec(c.TransferObjects.objects, argument), argument(c.TransferObjects.address))
  if ('SplitCoins' in c) return concatBytes(u8(2), argument(c.SplitCoins.coin), vec(c.SplitCoins.amounts, argument))
  return concatBytes(u8(3), argument(c.MergeCoins.destination), vec(c.MergeCoins.sources, argument))
}

export function encodeTransactionData(t: TransactionData): Uint8Array {
  return concatBytes(
    u8(0), // TransactionData::V1
    u8(0), // TransactionKind::ProgrammableTransaction
    vec(t.inputs, callArg), vec(t.commands, command),
    addr(t.sender),
    vec(t.gas.payment, objectRef), addr(t.gas.owner), u64(t.gas.price), u64(t.gas.budget),
    t.expirationEpoch === undefined ? u8(0) : concatBytes(u8(1), u64(t.expirationEpoch)),
  )
}

// ---------------------------------------------------------------------------
// Decode (strict: anything outside the subset throws)
// ---------------------------------------------------------------------------

function rObjectRef(r: Reader): ObjectRef {
  const objectId = r.addr(), version = r.u64(), d = r.bytes()
  if (d.length !== 32) throw new ConfigError('object digest must be 32 bytes')
  return { objectId, version, digest: base58.encode(d) }
}
function rTypeTag(r: Reader): StructTag {
  if (r.u8() !== 7) throw new ConfigError('only struct type tags are signed')
  return { address: r.addr(), module: r.str(), name: r.str(), typeParams: r.vec(() => rTypeTag(r)) }
}
function rArgument(r: Reader): Argument {
  switch (r.u8()) {
    case 0: return { GasCoin: true }
    case 1: return { Input: r.u16() }
    case 2: return { Result: r.u16() }
    case 3: return { NestedResult: [r.u16(), r.u16()] }
    default: throw new ConfigError('unknown Argument')
  }
}
function rCallArg(r: Reader): CallArg {
  switch (r.u8()) {
    case 0: return { Pure: r.bytes() }
    case 1: {
      if (r.u8() !== 0) throw new ConfigError('only owned-object inputs are signed (no shared or receiving objects)')
      return { ImmOrOwned: rObjectRef(r) }
    }
    case 2: {
      if (r.u8() !== 0) throw new ConfigError('unknown withdrawal reservation')
      const max = r.u64()
      if (r.u8() !== 0) throw new ConfigError('unknown withdrawal type')
      const coinType = rTypeTag(r)
      if (r.u8() !== 0) throw new ConfigError('funds may only be withdrawn from the SENDER (never the sponsor)')
      return { FundsWithdrawal: { max, coinType } }
    }
    default: throw new ConfigError('unknown CallArg')
  }
}
function rCommand(r: Reader): Command {
  switch (r.u8()) {
    case 0: return { MoveCall: { package: r.addr(), module: r.str(), function: r.str(), typeArguments: r.vec(() => rTypeTag(r)), arguments: r.vec(() => rArgument(r)) } }
    case 1: return { TransferObjects: { objects: r.vec(() => rArgument(r)), address: rArgument(r) } }
    case 2: return { SplitCoins: { coin: rArgument(r), amounts: r.vec(() => rArgument(r)) } }
    case 3: return { MergeCoins: { destination: rArgument(r), sources: r.vec(() => rArgument(r)) } }
    default: throw new ConfigError('command not supported (no publish, upgrade or vectors)')
  }
}

export function decodeTransactionData(b: Uint8Array): TransactionData {
  const r = new Reader(b)
  if (r.u8() !== 0) throw new ConfigError('only TransactionData::V1 is signed')
  if (r.u8() !== 0) throw new ConfigError('only programmable transactions are signed')
  const inputs = r.vec(() => rCallArg(r))
  const commands = r.vec(() => rCommand(r))
  const sender = r.addr()
  const gas = { payment: r.vec(() => rObjectRef(r)), owner: r.addr(), price: r.u64(), budget: r.u64() }
  const exp = r.u8()
  let expirationEpoch: bigint | undefined
  if (exp === 1) expirationEpoch = r.u64()
  else if (exp !== 0) throw new ConfigError('only None/Epoch expirations are signed')
  r.end()
  return { sender, inputs, commands, gas, ...(expirationEpoch !== undefined ? { expirationEpoch } : {}) }
}

// ---------------------------------------------------------------------------
// Signing and digests
// ---------------------------------------------------------------------------

const INTENT_TX = new Uint8Array([0, 0, 0]) // TransactionData, V0, Sui

/** The 32-byte digest every signer signs: blake2b256(intent || bcs(TransactionData)). */
export const signingDigest = (txBytes: Uint8Array) => blake2b(concatBytes(INTENT_TX, txBytes), { dkLen: 32 })

/** Serialized signature: flag (0x00 = ed25519) || sig || pubkey, base64. */
export const serializeSignature = (sig: Uint8Array, publicKey: Uint8Array) => base64.encode(concatBytes(u8(0), sig, publicKey))

export const signEd25519 = (txBytes: Uint8Array, privateKey: Uint8Array) => ed25519.sign(signingDigest(txBytes), privateKey)

/** Transaction digest: base58(blake2b256("TransactionData::" || bcs)). */
export const transactionDigest = (txBytes: Uint8Array) =>
  base58.encode(blake2b(concatBytes(utf8ToBytes('TransactionData::'), txBytes), { dkLen: 32 }))

export const toBase64 = (b: Uint8Array) => base64.encode(b)
