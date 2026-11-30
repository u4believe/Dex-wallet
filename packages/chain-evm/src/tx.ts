import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { ConfigError } from '@dex-wallet/core'

// ---------------------------------------------------------------------------
// RLP
// ---------------------------------------------------------------------------

export type RlpInput = Uint8Array | RlpInput[]

const encodeLength = (len: number, offset: number): Uint8Array => {
  if (len < 56) return new Uint8Array([offset + len])
  const hex = len.toString(16)
  const lenBytes = hexToBytes(hex.length % 2 ? '0' + hex : hex)
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes)
}

export function rlpEncode(input: RlpInput): Uint8Array {
  if (input instanceof Uint8Array) {
    if (input.length === 1 && input[0]! < 0x80) return input
    return concatBytes(encodeLength(input.length, 0x80), input)
  }
  const body = concatBytes(...input.map(rlpEncode))
  return concatBytes(encodeLength(body.length, 0xc0), body)
}

/** Canonical minimal big-endian bytes; 0 → empty. */
export function quantity(n: bigint | number): Uint8Array {
  const v = BigInt(n)
  if (v < 0n) throw new ConfigError('RLP quantity must be non-negative')
  if (v === 0n) return new Uint8Array()
  const hex = v.toString(16)
  return hexToBytes(hex.length % 2 ? '0' + hex : hex)
}

export const hexData = (h: string): Uint8Array => {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(h)) throw new ConfigError('expected even-length 0x hex data')
  return hexToBytes(h.slice(2))
}

export const addressBytes = (a: string): Uint8Array => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new ConfigError('expected a 20-byte address')
  return hexToBytes(a.slice(2))
}

export const hex = (b: Uint8Array): string => '0x' + bytesToHex(b)
export const keccak = (b: Uint8Array): Uint8Array => keccak_256(b)
export const keccakHex = (b: Uint8Array): string => hex(keccak_256(b))
export const utf8 = utf8ToBytes

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

export interface Signature {
  r: bigint
  s: bigint
  yParity: 0 | 1
}

/** 65-byte r || s || v (v = 27/28): the layout the contracts' Sig.recover expects. */
export const signatureToRsv = (sig: Signature): string =>
  '0x' + sig.r.toString(16).padStart(64, '0') + sig.s.toString(16).padStart(64, '0') + (27 + sig.yParity).toString(16)

// ---------------------------------------------------------------------------
// EIP-1559 (type 2) and EIP-7702 (type 4)
// ---------------------------------------------------------------------------

export interface Authorization {
  chainId: bigint
  address: string
  nonce: bigint
}

export interface SignedAuthorization extends Authorization, Signature {}

export interface EvmTx {
  type: 2 | 4
  chainId: bigint
  nonce: bigint
  maxPriorityFeePerGas: bigint
  maxFeePerGas: bigint
  gasLimit: bigint
  to: string
  value: bigint
  data: string
  /** Type 4 only. */
  authorizationList?: SignedAuthorization[]
}

const sigFields = (s: Signature): Uint8Array[] => [quantity(s.yParity), quantity(s.r), quantity(s.s)]

function fields(tx: EvmTx): RlpInput[] {
  const base: RlpInput[] = [
    quantity(tx.chainId),
    quantity(tx.nonce),
    quantity(tx.maxPriorityFeePerGas),
    quantity(tx.maxFeePerGas),
    quantity(tx.gasLimit),
    addressBytes(tx.to),
    quantity(tx.value),
    hexData(tx.data),
    [], // access list: never used by sweeps
  ]
  if (tx.type === 4) {
    if (!tx.authorizationList || tx.authorizationList.length === 0) throw new ConfigError('type-4 tx needs an authorization list')
    base.push(tx.authorizationList.map((a) => [quantity(a.chainId), addressBytes(a.address), quantity(a.nonce), ...sigFields(a)]))
  } else if (tx.authorizationList) {
    throw new ConfigError('authorizationList is only valid on type-4 transactions')
  }
  return base
}

export const serializeUnsigned = (tx: EvmTx): Uint8Array => concatBytes(new Uint8Array([tx.type]), rlpEncode(fields(tx)))
export const txSigningHash = (tx: EvmTx): Uint8Array => keccak_256(serializeUnsigned(tx))
export const serializeSigned = (tx: EvmTx, sig: Signature): Uint8Array =>
  concatBytes(new Uint8Array([tx.type]), rlpEncode([...fields(tx), ...sigFields(sig)]))

/** EIP-7702: keccak(0x05 || rlp([chainId, address, nonce])). */
export const authorizationHash = (a: Authorization): Uint8Array =>
  keccak_256(concatBytes(new Uint8Array([0x05]), rlpEncode([quantity(a.chainId), addressBytes(a.address), quantity(a.nonce)])))

// ---------------------------------------------------------------------------
// EIP-712 — only the shapes sweeps use. Encoding is fixed-width words.
// ---------------------------------------------------------------------------

export interface Eip712Domain {
  name: string
  version: string
  chainId: bigint
  verifyingContract: string
}

type Word = { t: 'address'; v: string } | { t: 'uint'; v: bigint } | { t: 'bytes32'; v: string }

const word = (w: Word): Uint8Array => {
  if (w.t === 'address') return concatBytes(new Uint8Array(12), addressBytes(w.v))
  if (w.t === 'bytes32') {
    const b = hexData(w.v)
    if (b.length !== 32) throw new ConfigError('bytes32 must be 32 bytes')
    return b
  }
  if (w.v < 0n || w.v >= 1n << 256n) throw new ConfigError('uint256 out of range')
  return hexToBytes(w.v.toString(16).padStart(64, '0'))
}

export const typeHash = (type: string): Uint8Array => keccak_256(utf8ToBytes(type))

export const hashStruct = (type: string, values: Word[]): Uint8Array =>
  keccak_256(concatBytes(typeHash(type), ...values.map(word)))

const DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'

export const domainSeparator = (d: Eip712Domain): Uint8Array =>
  keccak_256(
    concatBytes(
      typeHash(DOMAIN_TYPE),
      keccak_256(utf8ToBytes(d.name)),
      keccak_256(utf8ToBytes(d.version)),
      word({ t: 'uint', v: d.chainId }),
      word({ t: 'address', v: d.verifyingContract }),
    ),
  )

export const typedDataDigest = (domainSep: Uint8Array, structHash: Uint8Array): Uint8Array =>
  keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), domainSep, structHash))

export const TYPES = {
  transferWithAuthorization:
    'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)',
  permit: 'Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)',
  sweeperAuthorization: 'SweepAuthorization(address token,address owner,address treasury,uint256 amount,uint256 deadline)',
  delegateSweep: 'Sweep(address token,address treasury,uint256 amount,uint256 deadline)',
} as const
