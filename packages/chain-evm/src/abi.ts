import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { RpcError, toChecksumAddress } from '@dex-wallet/core'

/** The handful of ABI shapes the read path needs. Hand-rolled to keep the dependency surface at @noble. */

export const selector = (signature: string): string => '0x' + bytesToHex(keccak_256(utf8ToBytes(signature)).slice(0, 4))
export const eventTopic = (signature: string): string => '0x' + bytesToHex(keccak_256(utf8ToBytes(signature)))

export const TRANSFER_TOPIC = eventTopic('Transfer(address,address,uint256)')
export const SEL = {
  balanceOf: selector('balanceOf(address)'),
  decimals: selector('decimals()'),
  symbol: selector('symbol()'),
  totalSupply: selector('totalSupply()'),
} as const

/** 0x-address → 32-byte left-padded word (no 0x). */
export const padAddress = (address: string): string => address.slice(2).toLowerCase().padStart(64, '0')
export const addressTopic = (address: string): string => '0x' + padAddress(address)

export const encodeBalanceOf = (owner: string): string => SEL.balanceOf + padAddress(owner)

const strip = (hex: string): string => {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex)) throw new RpcError('ABI: expected hex data')
  return hex.slice(2)
}

export function decodeUint256(hex: string): bigint {
  const h = strip(hex)
  if (h.length < 64) throw new RpcError('ABI: uint256 return shorter than 32 bytes (not a contract, or call reverted)')
  return BigInt('0x' + h.slice(0, 64))
}

export function decodeUint8(hex: string): number {
  const v = decodeUint256(hex)
  if (v > 255n) throw new RpcError('ABI: decimals() out of uint8 range')
  return Number(v)
}

/** A topic is a 32-byte word; the address is its low 20 bytes. */
export function topicToAddress(topic: string): string {
  const h = strip(topic)
  if (h.length !== 64) throw new RpcError('ABI: malformed address topic')
  if (!/^0{24}/.test(h)) throw new RpcError('ABI: address topic has dirty high bytes')
  return toChecksumAddress(h.slice(24))
}

/** ABI `string`, with the bytes32 fallback some old tokens (e.g. MKR) use. */
export function decodeString(hex: string): string {
  const h = strip(hex)
  if (h.length === 64) {
    const bytes = hexToBytes(h)
    const end = bytes.indexOf(0)
    return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end))
  }
  if (h.length < 128) throw new RpcError('ABI: string return too short')
  const offset = Number(BigInt('0x' + h.slice(0, 64)))
  const lenStart = offset * 2
  const len = Number(BigInt('0x' + h.slice(lenStart, lenStart + 64)))
  const data = h.slice(lenStart + 64, lenStart + 64 + len * 2)
  if (data.length !== len * 2) throw new RpcError('ABI: string length exceeds data')
  return new TextDecoder().decode(hexToBytes(data))
}
