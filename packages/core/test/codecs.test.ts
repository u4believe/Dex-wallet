import { describe, expect, test } from 'vitest'
import { base58 } from '@scure/base'
import { ConfigError, assertTreasuryAddress, getCodec, isOnEd25519Curve, registerCodec, validateAddress } from '../src/index.js'

describe('EVM', () => {
  const good = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' // EIP-55 spec example
  test('valid checksum', () => expect(validateAddress('evm', good)).toEqual({ ok: true, address: good }))
  test('bad checksum rejected', () => {
    expect(validateAddress('evm', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD').ok).toBe(false)
  })
  test('lowercase accepted for parsing, canonicalised; rejected when checksum required', () => {
    expect(validateAddress('evm', good.toLowerCase())).toEqual({ ok: true, address: good })
    expect(validateAddress('evm', good.toLowerCase(), { requireChecksum: true }).ok).toBe(false)
    expect(() => assertTreasuryAddress('evm', good.toLowerCase())).toThrow(/checksum/)
    expect(assertTreasuryAddress('evm', good)).toBe(good)
  })
  test('zero address and wrong length rejected', () => {
    expect(validateAddress('evm', '0x' + '0'.repeat(40)).ok).toBe(false)
    expect(validateAddress('evm', '0x1234').ok).toBe(false)
  })
})

describe('Tron', () => {
  test('USDT contract is valid', () => expect(validateAddress('tron', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t').ok).toBe(true))
  test('one-character change breaks the checksum', () => {
    expect(validateAddress('tron', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u').ok).toBe(false)
  })
  test('non-T and wrong length rejected', () => {
    expect(validateAddress('tron', '1R7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t').ok).toBe(false)
    expect(validateAddress('tron', 'TR7NHqjeKQ').ok).toBe(false)
  })
})

describe('Solana', () => {
  const offCurve = (() => {
    for (let i = 0; i < 256; i++) {
      const b = new Uint8Array(32).fill(i)
      if (!isOnEd25519Curve(b)) return base58.encode(b)
    }
    throw new Error('no off-curve sample')
  })()
  test('on-curve key accepted', () => expect(validateAddress('solana', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v').ok).toBe(true))
  test('off-curve rejected for derived addresses, allowed for a PDA treasury (Squads vault)', () => {
    expect(validateAddress('solana', offCurve).ok).toBe(false)
    expect(validateAddress('solana', offCurve, { allowOffCurve: true }).ok).toBe(true)
    expect(assertTreasuryAddress('solana', offCurve)).toBe(offCurve)
  })
  test('wrong length rejected', () => expect(validateAddress('solana', base58.encode(new Uint8Array(31).fill(9))).ok).toBe(false))
})

describe('Sui and Aptos', () => {
  const full = '0x' + 'ab'.repeat(32)
  test('Sui requires full 32 bytes', () => {
    expect(validateAddress('sui', full.toUpperCase().replace('0X', '0x'))).toEqual({ ok: true, address: full })
    expect(validateAddress('sui', '0x2').ok).toBe(false)
  })
  test('Aptos accepts legacy short form, always emits 66 chars', () => {
    expect(validateAddress('aptos', '0x1')).toEqual({ ok: true, address: '0x' + '0'.repeat(63) + '1' })
    expect(validateAddress('aptos', full)).toEqual({ ok: true, address: full })
    expect(validateAddress('aptos', '0x' + 'a'.repeat(65)).ok).toBe(false)
  })
  test('derived Sui/Aptos addresses are 66 chars', () => {
    const pub = new Uint8Array(32).fill(3)
    expect(getCodec('sui').publicKeyToAddress(pub)).toHaveLength(66)
    expect(getCodec('aptos').publicKeyToAddress(pub)).toHaveLength(66)
  })
})

test('built-in codecs cannot be replaced', () => {
  expect(() => registerCodec(getCodec('evm'))).toThrow(ConfigError)
})
