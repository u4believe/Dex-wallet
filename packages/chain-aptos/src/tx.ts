import { sha3_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { ConfigError } from '@dex-wallet/core'

/**
 * Aptos transactions in BCS, built locally. Only entry-function payloads with
 * the two sweep shapes are supported; the guard decodes the exact bytes before
 * any key signs.
 */

// ---------------------------------------------------------------------------
// BCS
// ---------------------------------------------------------------------------

export function uleb(n: number | bigint): Uint8Array {
  let v = BigInt(n)
  if (v < 0n) throw new ConfigError('negative uleb128')
  const out: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return new Uint8Array(out)
}
export const u8 = (n: number) => new Uint8Array([n])
export function u64(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 64n) throw new ConfigError('u64 out of range')
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, n, true)
  return b
}
export const bytes = (b: Uint8Array) => concatBytes(uleb(b.length), b)
export const str = (s: string) => bytes(utf8ToBytes(s))
export const vec = <T>(items: T[], f: (x: T) => Uint8Array) => concatBytes(uleb(items.length), ...items.map(f))

/** Canonical 32-byte address. */
export function addr(a: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(a)) throw new ConfigError('not an Aptos address', 'ADDRESS_INVALID')
  return hexToBytes(a.slice(2).padStart(64, '0'))
}
export const addrHex = (b: Uint8Array) => '0x' + bytesToHex(b)
export const longAddr = (a: string) => addrHex(addr(a))

export class Reader {
  at = 0
  constructor(readonly buf: Uint8Array) {}
  #need(n: number) { if (this.at + n > this.buf.length) throw new ConfigError('truncated BCS') }
  u8(): number { this.#need(1); return this.buf[this.at++]! }
  u64(): bigint { this.#need(8); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.at).getBigUint64(0, true); this.at += 8; return v }
  uleb(): number {
    let v = 0, shift = 0
    for (let i = 0; i < 5; i++) {
      const b = this.u8()
      v |= (b & 0x7f) << shift
      if ((b & 0x80) === 0) return v
      shift += 7
    }
    throw new ConfigError('uleb128 too long')
  }
  fixed(n: number): Uint8Array { this.#need(n); const b = this.buf.slice(this.at, this.at + n); this.at += n; return b }
  bytes(): Uint8Array { return this.fixed(this.uleb()) }
  str(): string { return new TextDecoder().decode(this.bytes()) }
  addr(): string { return addrHex(this.fixed(32)) }
  end(): void { if (this.at !== this.buf.length) throw new ConfigError('trailing bytes after BCS value') }
}

// ---------------------------------------------------------------------------
// Payloads: exactly the two sweep shapes
// ---------------------------------------------------------------------------

export const FRAMEWORK = '0x' + '0'.repeat(63) + '1'
export const APT_METADATA = '0x' + '0'.repeat(63) + 'a'

export type SweepPayload =
  /** 0x1::primary_fungible_store::transfer<0x1::fungible_asset::Metadata>(metadata, to, amount) */
  | { kind: 'faTransfer'; metadata: string; to: string; amount: bigint }
  /** 0x1::aptos_account::transfer(to, amount): moves APT whether held as coin or FA. */
  | { kind: 'aptTransfer'; to: string; amount: bigint }

const structTag = (address: string, module: string, name: string) => concatBytes(u8(7), addr(address), str(module), str(name), uleb(0))

function encodePayload(p: SweepPayload): Uint8Array {
  if (p.kind === 'faTransfer') {
    return concatBytes(
      u8(2), // TransactionPayload::EntryFunction
      addr(FRAMEWORK), str('primary_fungible_store'), str('transfer'),
      uleb(1), structTag(FRAMEWORK, 'fungible_asset', 'Metadata'),
      uleb(3), bytes(addr(p.metadata)), bytes(addr(p.to)), bytes(u64(p.amount)),
    )
  }
  return concatBytes(u8(2), addr(FRAMEWORK), str('aptos_account'), str('transfer'), uleb(0), uleb(2), bytes(addr(p.to)), bytes(u64(p.amount)))
}

function decodePayload(r: Reader): SweepPayload {
  if (r.u8() !== 2) throw new ConfigError('only entry-function payloads are signed')
  const module = r.addr(), modName = r.str(), fn = r.str()
  if (module !== FRAMEWORK) throw new ConfigError('only framework (0x1) entry functions are signed')
  const nTy = r.uleb()
  const tys: string[] = []
  for (let i = 0; i < nTy; i++) {
    if (r.u8() !== 7) throw new ConfigError('only struct type arguments are supported')
    const a = r.addr(), m = r.str(), n = r.str()
    if (r.uleb() !== 0) throw new ConfigError('nested type arguments are never signed')
    tys.push(`${a}::${m}::${n}`)
  }
  const nArgs = r.uleb()
  const args: Uint8Array[] = []
  for (let i = 0; i < nArgs; i++) args.push(r.bytes())
  const argAddr = (b: Uint8Array) => { if (b.length !== 32) throw new ConfigError('address argument must be 32 bytes'); return addrHex(b) }
  const argU64 = (b: Uint8Array) => { if (b.length !== 8) throw new ConfigError('u64 argument must be 8 bytes'); return new Reader(b).u64() }
  if (modName === 'primary_fungible_store' && fn === 'transfer') {
    if (tys.length !== 1 || tys[0] !== `${FRAMEWORK}::fungible_asset::Metadata` || args.length !== 3) throw new ConfigError('unexpected primary_fungible_store::transfer shape')
    return { kind: 'faTransfer', metadata: argAddr(args[0]!), to: argAddr(args[1]!), amount: argU64(args[2]!) }
  }
  if (modName === 'aptos_account' && fn === 'transfer') {
    if (tys.length !== 0 || args.length !== 2) throw new ConfigError('unexpected aptos_account::transfer shape')
    return { kind: 'aptTransfer', to: argAddr(args[0]!), amount: argU64(args[1]!) }
  }
  throw new ConfigError(`${modName}::${fn} is not an allowlisted sweep function`)
}

// ---------------------------------------------------------------------------
// RawTransaction, fee-payer signing message, signed transaction
// ---------------------------------------------------------------------------

export interface RawTransaction {
  sender: string
  sequenceNumber: bigint
  payload: SweepPayload
  maxGasAmount: bigint
  gasUnitPrice: bigint
  expirationTimestampSecs: bigint
  chainId: number
}

export const encodeRawTransaction = (t: RawTransaction): Uint8Array =>
  concatBytes(addr(t.sender), u64(t.sequenceNumber), encodePayload(t.payload), u64(t.maxGasAmount), u64(t.gasUnitPrice), u64(t.expirationTimestampSecs), u8(t.chainId))

export function decodeRawTransaction(b: Uint8Array): RawTransaction {
  const r = new Reader(b)
  const t: RawTransaction = {
    sender: r.addr(), sequenceNumber: r.u64(), payload: decodePayload(r),
    maxGasAmount: r.u64(), gasUnitPrice: r.u64(), expirationTimestampSecs: r.u64(), chainId: r.u8(),
  }
  r.end()
  return t
}

const hashPrefix = (domain: string) => sha3_256(utf8ToBytes(domain))
const RAW_WITH_DATA = hashPrefix('APTOS::RawTransactionWithData')
const TX_PREFIX = hashPrefix('APTOS::Transaction')

/** The fee-payer signing message (sender and fee payer sign the same bytes). */
export const feePayerSigningMessage = (rawTxn: Uint8Array, feePayer: string): Uint8Array =>
  concatBytes(RAW_WITH_DATA, u8(1) /* MultiAgentWithFeePayer */, rawTxn, uleb(0) /* no secondary signers */, addr(feePayer))

const ed25519Auth = (pub: Uint8Array, sig: Uint8Array) => concatBytes(u8(0), bytes(pub), bytes(sig))

/** SignedTransaction with TransactionAuthenticator::FeePayer. */
export function signedFeePayerTx(rawTxn: Uint8Array, sender: { pub: Uint8Array; sig: Uint8Array }, feePayer: string, payer: { pub: Uint8Array; sig: Uint8Array }): Uint8Array {
  return concatBytes(rawTxn, u8(3), ed25519Auth(sender.pub, sender.sig), uleb(0), uleb(0), addr(feePayer), ed25519Auth(payer.pub, payer.sig))
}

/** sha3_256(prefix("APTOS::Transaction") || 0x00 (UserTransaction) || bcs(SignedTransaction)). */
export const txHash = (signed: Uint8Array): string => '0x' + bytesToHex(sha3_256(concatBytes(TX_PREFIX, u8(0), signed)))

export const signMessage = (msg: Uint8Array, privateKey: Uint8Array) => ed25519.sign(msg, privateKey)

/** The primary fungible store of `owner` for `metadata`: an object address derived with scheme 0xFC. */
export const primaryStoreAddress = (owner: string, metadata: string): string =>
  addrHex(sha3_256(concatBytes(addr(owner), addr(metadata), u8(0xfc))))
