import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { createBase58check } from '@scure/base'
import { ConfigError } from '@dex-wallet/core'

/**
 * Tron transactions, built locally as protobuf. Only the six contract types
 * sweeps use are supported. A node-built transaction is never signed: the
 * guard decodes the exact raw_data bytes before any key is touched.
 */

const b58c = createBase58check(sha256)

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/** Base58 T-address → 21 bytes (0x41 || 20). */
export function addr21(address: string): Uint8Array {
  const b = b58c.decode(address)
  if (b.length !== 21 || b[0] !== 0x41) throw new ConfigError('not a Tron address', 'ADDRESS_INVALID')
  return b
}
export const fromAddr21 = (b: Uint8Array): string => {
  if (b.length !== 21 || b[0] !== 0x41) throw new ConfigError('not a 21-byte Tron address')
  return b58c.encode(b)
}
/** Hex form the HTTP API uses: 41 + 20 bytes. */
export const hexAddr = (address: string) => bytesToHex(addr21(address))
/** The 20-byte form used inside ABI words. */
export const evmWordAddr = (address: string) => bytesToHex(addr21(address).subarray(1)).padStart(64, '0')

// ---------------------------------------------------------------------------
// Minimal protobuf
// ---------------------------------------------------------------------------

function varint(n: bigint): Uint8Array {
  if (n < 0n) throw new ConfigError('negative varint')
  const out: number[] = []
  let v = n
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return new Uint8Array(out)
}
const tag = (field: number, wire: 0 | 2) => varint(BigInt((field << 3) | wire))
/** proto3: default values are omitted. */
const fInt = (field: number, v: bigint | number | boolean) => {
  const n = typeof v === 'boolean' ? (v ? 1n : 0n) : BigInt(v)
  return n === 0n ? new Uint8Array() : concatBytes(tag(field, 0), varint(n))
}
const fBytes = (field: number, b: Uint8Array) => (b.length === 0 ? new Uint8Array() : concatBytes(tag(field, 2), varint(BigInt(b.length)), b))

export type ProtoField = { field: number; wire: 0; value: bigint } | { field: number; wire: 2; value: Uint8Array }

export function decodeProto(buf: Uint8Array): ProtoField[] {
  const out: ProtoField[] = []
  let at = 0
  const readVarint = (): bigint => {
    let v = 0n, shift = 0n
    for (let i = 0; i < 10; i++) {
      const b = buf[at++]
      if (b === undefined) throw new ConfigError('truncated varint')
      v |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return v
      shift += 7n
    }
    throw new ConfigError('varint too long')
  }
  while (at < buf.length) {
    const key = Number(readVarint())
    const field = key >> 3, wire = key & 7
    if (wire === 0) out.push({ field, wire: 0, value: readVarint() })
    else if (wire === 2) {
      const len = Number(readVarint())
      if (at + len > buf.length) throw new ConfigError('truncated length-delimited field')
      out.push({ field, wire: 2, value: buf.slice(at, at + len) })
      at += len
    } else throw new ConfigError(`unsupported protobuf wire type ${wire}`)
  }
  return out
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export const CONTRACT = {
  AccountCreateContract: 0,
  TransferContract: 1,
  TriggerSmartContract: 31,
  FreezeBalanceV2Contract: 54,
  DelegateResourceContract: 57,
  UnDelegateResourceContract: 58,
} as const
export type ContractName = keyof typeof CONTRACT
export const RESOURCE = { BANDWIDTH: 0, ENERGY: 1 } as const
export type ResourceName = keyof typeof RESOURCE

export type TronContract =
  | { type: 'AccountCreateContract'; owner: string; account: string }
  | { type: 'TransferContract'; owner: string; to: string; amount: bigint }
  | { type: 'TriggerSmartContract'; owner: string; contract: string; data: string; callValue?: bigint }
  | { type: 'FreezeBalanceV2Contract'; owner: string; amount: bigint; resource: ResourceName }
  | { type: 'DelegateResourceContract'; owner: string; receiver: string; balance: bigint; resource: ResourceName; lock?: boolean }
  | { type: 'UnDelegateResourceContract'; owner: string; receiver: string; balance: bigint; resource: ResourceName }

function encodeContractValue(c: TronContract): Uint8Array {
  switch (c.type) {
    case 'AccountCreateContract':
      return concatBytes(fBytes(1, addr21(c.owner)), fBytes(2, addr21(c.account)))
    case 'TransferContract':
      return concatBytes(fBytes(1, addr21(c.owner)), fBytes(2, addr21(c.to)), fInt(3, c.amount))
    case 'TriggerSmartContract':
      return concatBytes(fBytes(1, addr21(c.owner)), fBytes(2, addr21(c.contract)), fInt(3, c.callValue ?? 0n), fBytes(4, hexToBytes(c.data.replace(/^0x/, ''))))
    case 'FreezeBalanceV2Contract':
      return concatBytes(fBytes(1, addr21(c.owner)), fInt(2, c.amount), fInt(3, RESOURCE[c.resource]))
    case 'DelegateResourceContract':
      return concatBytes(fBytes(1, addr21(c.owner)), fInt(2, RESOURCE[c.resource]), fInt(3, c.balance), fBytes(4, addr21(c.receiver)), fInt(5, c.lock ?? false))
    case 'UnDelegateResourceContract':
      return concatBytes(fBytes(1, addr21(c.owner)), fInt(2, RESOURCE[c.resource]), fInt(3, c.balance), fBytes(4, addr21(c.receiver)))
  }
}

const field = (fs: ProtoField[], n: number) => fs.find((f) => f.field === n)
const bytesF = (fs: ProtoField[], n: number) => { const f = field(fs, n); return f?.wire === 2 ? f.value : new Uint8Array() }
const intF = (fs: ProtoField[], n: number) => { const f = field(fs, n); return f?.wire === 0 ? f.value : 0n }
const resourceName = (n: bigint): ResourceName => {
  if (n === 0n) return 'BANDWIDTH'
  if (n === 1n) return 'ENERGY'
  throw new ConfigError(`unsupported resource ${n}`)
}

function decodeContractValue(type: ContractName, value: Uint8Array): TronContract {
  const fs = decodeProto(value)
  const owner = fromAddr21(bytesF(fs, 1))
  switch (type) {
    case 'AccountCreateContract': return { type, owner, account: fromAddr21(bytesF(fs, 2)) }
    case 'TransferContract': return { type, owner, to: fromAddr21(bytesF(fs, 2)), amount: intF(fs, 3) }
    case 'TriggerSmartContract': {
      if (field(fs, 5) || field(fs, 6)) throw new ConfigError('TRC-10 call values are never signed')
      return { type, owner, contract: fromAddr21(bytesF(fs, 2)), callValue: intF(fs, 3), data: '0x' + bytesToHex(bytesF(fs, 4)) }
    }
    case 'FreezeBalanceV2Contract': return { type, owner, amount: intF(fs, 2), resource: resourceName(intF(fs, 3)) }
    case 'DelegateResourceContract': {
      if (intF(fs, 6) !== 0n) throw new ConfigError('lock periods are never signed')
      return { type, owner, resource: resourceName(intF(fs, 2)), balance: intF(fs, 3), receiver: fromAddr21(bytesF(fs, 4)), lock: intF(fs, 5) !== 0n }
    }
    case 'UnDelegateResourceContract':
      return { type, owner, resource: resourceName(intF(fs, 2)), balance: intF(fs, 3), receiver: fromAddr21(bytesF(fs, 4)) }
  }
}

// ---------------------------------------------------------------------------
// raw_data
// ---------------------------------------------------------------------------

export interface RefBlock {
  number: bigint
  /** 32-byte block id, hex. */
  blockId: string
  timestamp: bigint
}

export interface RawData {
  contract: TronContract
  refBlockBytes: string
  refBlockHash: string
  expiration: bigint
  timestamp: bigint
  feeLimit?: bigint
}

/** ref_block_bytes = block number bytes [6..8], ref_block_hash = block id bytes [8..16]. */
export function refFromBlock(b: RefBlock): { refBlockBytes: string; refBlockHash: string } {
  const num = b.number.toString(16).padStart(16, '0')
  return { refBlockBytes: num.slice(12, 16), refBlockHash: b.blockId.slice(16, 32) }
}

const typeUrl = (t: ContractName) => utf8ToBytes(`type.googleapis.com/protocol.${t}`)

export function encodeRawData(r: RawData): Uint8Array {
  const any = concatBytes(fBytes(1, typeUrl(r.contract.type)), fBytes(2, encodeContractValue(r.contract)))
  const contract = concatBytes(fInt(1, CONTRACT[r.contract.type]), fBytes(2, any))
  return concatBytes(
    fBytes(1, hexToBytes(r.refBlockBytes)),
    fBytes(4, hexToBytes(r.refBlockHash)),
    fInt(8, r.expiration),
    fBytes(11, contract),
    fInt(14, r.timestamp),
    fInt(18, r.feeLimit ?? 0n),
  )
}

const NAMES = Object.fromEntries(Object.entries(CONTRACT).map(([k, v]) => [v, k])) as Record<number, ContractName>

/** Strict decode: exactly one contract, no scripts/auths/data, a known type whose type_url matches. */
export function decodeRawData(bytes: Uint8Array): RawData {
  const fs = decodeProto(bytes)
  for (const f of fs) {
    if (![1, 3, 4, 8, 11, 14, 18].includes(f.field)) throw new ConfigError(`raw_data field ${f.field} is never signed`)
  }
  const contracts = fs.filter((f) => f.field === 11)
  if (contracts.length !== 1) throw new ConfigError('exactly one contract per transaction')
  const cfs = decodeProto(contracts[0]!.value as Uint8Array)
  for (const f of cfs) if (f.field !== 1 && f.field !== 2) throw new ConfigError('contract carries unsupported fields (permission id, provider)')
  const type = NAMES[Number(intF(cfs, 1))]
  if (!type) throw new ConfigError(`contract type ${intF(cfs, 1)} is not supported`)
  const any = decodeProto(bytesF(cfs, 2))
  if (bytesToHex(bytesF(any, 1)) !== bytesToHex(typeUrl(type))) throw new ConfigError('type_url does not match contract type')
  return {
    contract: decodeContractValue(type, bytesF(any, 2)),
    refBlockBytes: bytesToHex(bytesF(fs, 1)),
    refBlockHash: bytesToHex(bytesF(fs, 4)),
    expiration: intF(fs, 8),
    timestamp: intF(fs, 14),
    feeLimit: intF(fs, 18),
  }
}

export const txId = (rawData: Uint8Array): string => bytesToHex(sha256(rawData))

/** 65 bytes r || s || (recid + 27), as java-tron and TronWeb produce. */
export function signTxId(txIdHex: string, privateKey: Uint8Array): string {
  const rec = secp256k1.sign(hexToBytes(txIdHex), privateKey, { prehash: false, format: 'recovered', lowS: true })
  return bytesToHex(rec.subarray(1)) + (27 + rec[0]!).toString(16)
}

/** Serialized Transaction{ raw_data = 1, signature = 2 }, hex, for /wallet/broadcasthex. */
export const signedTxHex = (rawData: Uint8Array, signatures: string[]): string =>
  bytesToHex(concatBytes(fBytes(1, rawData), ...signatures.map((s) => fBytes(2, hexToBytes(s)))))

export const TRC20_TRANSFER = 'a9059cbb'
export const encodeTrc20Transfer = (to: string, amount: bigint) =>
  '0x' + TRC20_TRANSFER + evmWordAddr(to) + amount.toString(16).padStart(64, '0')
