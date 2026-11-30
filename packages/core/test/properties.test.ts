import { describe, expect, test } from 'vitest'
import fc from 'fast-check'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { Dwp1Keyring, FAMILIES, UserIdError, normalizeUserId, userIdToIndices } from '../src/index.js'
import { TEST_MNEMONIC_NEVER_FUND } from './fixtures.js'

const kr = Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND)
const pepper = hkdf(sha512, new Uint8Array(64).fill(7), utf8ToBytes('DWP-1/index-pepper'), utf8ToBytes('v1'), 32)

// Spec asks for ≥1M ids. Index mapping is where collisions originate (the
// remaining derivation is a keyed PRF over a distinct path), so 1M runs there;
// full address derivation runs on a smaller random sample.
const N_INDEX = Number(process.env.PROPERTY_N ?? 1_000_000)
const N_ADDR = Number(process.env.PROPERTY_ADDR_N ?? 300)

describe('userId normalisation', () => {
  test('NFC and NFD of the same string produce the same address', () => {
    const nfc = 'Amélie-café'.normalize('NFC')
    const nfd = nfc.normalize('NFD')
    expect(nfc).not.toBe(nfd)
    for (const f of FAMILIES) expect(kr.deriveAddress(nfc, f)).toBe(kr.deriveAddress(nfd, f))
  })

  test('emoji and combining characters are stable', () => {
    const ids = ['👩🏽‍💻', 'é̂̃', '用户-42', 'ZWJ‍test']
    for (const id of ids) expect(kr.deriveAddress(id, 'evm')).toBe(kr.deriveAddress(id.normalize('NFD'), 'evm'))
  })

  test('trimmed, but not case-folded', () => {
    expect(kr.deriveAddress('  abc\n', 'evm')).toBe(kr.deriveAddress('abc', 'evm'))
    expect(kr.deriveAddress('ABC', 'evm')).not.toBe(kr.deriveAddress('abc', 'evm'))
  })

  test('empty and >256-byte ids are rejected', () => {
    expect(() => normalizeUserId('')).toThrow(UserIdError)
    expect(() => normalizeUserId('   ')).toThrow(UserIdError)
    expect(() => normalizeUserId('a'.repeat(257))).toThrow(UserIdError)
    expect(() => normalizeUserId('é'.repeat(129))).toThrow(UserIdError) // 258 bytes
    expect(normalizeUserId('a'.repeat(256))).toHaveLength(256)
    expect(() => kr.deriveAddress('', 'evm')).toThrow(UserIdError)
  })
})

describe('index mapping', () => {
  test(`${N_INDEX.toLocaleString()} ids: in hardened range, no collisions`, () => {
    const seen = new Set<string>()
    for (let n = 0; n < N_INDEX; n++) {
      const [i1, i2, i3] = userIdToIndices(pepper, `user-${n}`)
      for (const i of [i1, i2, i3]) {
        if (!(Number.isInteger(i) && i >= 0 && i <= 0x7fffffff)) throw new Error(`index out of range for user-${n}`)
      }
      const key = `${i1}/${i2}/${i3}`
      if (seen.has(key)) throw new Error(`collision at user-${n}`)
      seen.add(key)
    }
    expect(seen.size).toBe(N_INDEX)
  }, 120_000)

  test('deterministic, and different peppers give unrelated indices', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 64 }).filter((s) => s.trim().length > 0), (id) => {
        expect(userIdToIndices(pepper, id)).toEqual(userIdToIndices(pepper, id))
        const other = userIdToIndices(new Uint8Array(32).fill(1), id)
        expect(other).not.toEqual(userIdToIndices(pepper, id))
      }),
      { numRuns: 2000 },
    )
  })
})

describe('address derivation', () => {
  test('deterministic and collision-free over random unicode ids', () => {
    const seen = new Map<string, string>()
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 }), (raw) => {
        let id: string
        try {
          id = new TextDecoder().decode(normalizeUserId(raw))
        } catch {
          return // empty after trim / too long: rejected by contract
        }
        const a = kr.deriveAddresses(id, FAMILIES)
        expect(kr.deriveAddresses(raw, FAMILIES)).toEqual(a)
        for (const f of FAMILIES) {
          const prev = seen.get(a[f])
          if (prev !== undefined && prev !== id) throw new Error(`address collision ${f}`)
          seen.set(a[f], id)
        }
      }),
      { numRuns: N_ADDR },
    )
  }, 120_000)

  test('derivation never consults a clock or randomness', () => {
    const realNow = Date.now
    const realRandom = Math.random
    Date.now = () => { throw new Error('clock used') }
    Math.random = () => { throw new Error('randomness used') }
    try {
      for (const f of FAMILIES) kr.deriveAddress('pure', f)
    } finally {
      Date.now = realNow
      Math.random = realRandom
    }
  })
})
