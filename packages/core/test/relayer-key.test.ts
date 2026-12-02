/**
 * Developer-supplied relayer keys: every accepted export format gives the right
 * address, malformed input is refused without echoing it, and the key never
 * leaks through serialisation.
 */
import { describe, expect, test } from 'vitest'
import { inspect } from 'node:util'
import { ed25519 } from '@noble/curves/ed25519.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { base58, base58check, bech32, hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { ConfigError, RelayerKey, Secret } from '../src/index.js'

// Hardhat / anvil account #0: a published test key. NEVER FUND.
const EVM_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const EVM_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1) // ed25519 test seed. NEVER FUND.
const PUB = ed25519.getPublicKey(SEED)

describe('secp256k1 families (EVM, Tron)', () => {
  test('a MetaMask-style key gives its known EVM address, with or without 0x', () => {
    expect(RelayerKey.fromSecret('evm', EVM_KEY).address).toBe(EVM_ADDR)
    expect(RelayerKey.fromSecret('evm', EVM_KEY.slice(2)).address).toBe(EVM_ADDR)
    expect(RelayerKey.fromSecret('evm', new Secret(`  ${EVM_KEY}\n`)).address).toBe(EVM_ADDR)
  })

  test('the same key on Tron is 0x41 + the EVM address bytes, base58check', () => {
    const tron = RelayerKey.fromSecret('tron', EVM_KEY.slice(2)).address
    const expected = base58check(sha256).encode(Uint8Array.from([0x41, ...hex.decode(EVM_ADDR.slice(2).toLowerCase())]))
    expect(tron).toBe(expected)
    expect(tron.startsWith('T')).toBe(true)
  })

  test('a zero key or the wrong length is refused', () => {
    expect(() => RelayerKey.fromSecret('evm', '0x' + '00'.repeat(32))).toThrow(ConfigError)
    expect(() => RelayerKey.fromSecret('evm', '0x' + '11'.repeat(31))).toThrow(ConfigError)
  })
})

describe('Solana', () => {
  const full = Uint8Array.from([...SEED, ...PUB])
  test('Phantom base58 export and solana-keygen JSON array give base58(pubkey)', () => {
    expect(RelayerKey.fromSecret('solana', base58.encode(full)).address).toBe(base58.encode(PUB))
    expect(RelayerKey.fromSecret('solana', JSON.stringify([...full])).address).toBe(base58.encode(PUB))
  })
  test('a secret key whose public half does not match its seed is refused', () => {
    const wrong = Uint8Array.from(full); wrong[63] = wrong[63]! ^ 1
    expect(() => RelayerKey.fromSecret('solana', base58.encode(wrong))).toThrow(/public half/)
    expect(() => RelayerKey.fromSecret('solana', '[1,2,3]')).toThrow(ConfigError)
  })
})

describe('Sui', () => {
  const sui = (flag: number) => bech32.encode('suiprivkey', bech32.toWords(Uint8Array.from([flag, ...SEED])))
  const expected = '0x' + hex.encode(blake2b(Uint8Array.from([0x00, ...PUB]), { dkLen: 32 }))
  test('"suiprivkey1…" (Ed25519) and 32-byte hex give blake2b(0x00 ‖ pubkey)', () => {
    expect(RelayerKey.fromSecret('sui', sui(0)).address).toBe(expected)
    expect(RelayerKey.fromSecret('sui', '0x' + hex.encode(SEED)).address).toBe(expected)
  })
  test('Secp256k1 / Secp256r1 Sui keys are refused with a clear reason', () => {
    expect(() => RelayerKey.fromSecret('sui', sui(1))).toThrow(/Secp256k1\/Secp256r1 Sui keys are not supported/)
    expect(() => RelayerKey.fromSecret('sui', sui(2))).toThrow(ConfigError)
  })
})

describe('Aptos', () => {
  const expected = '0x' + hex.encode(sha3_256(Uint8Array.from([...PUB, 0x00])))
  test('AIP-80 "ed25519-priv-0x…" (Petra export) and plain hex give sha3(pubkey ‖ 0x00)', () => {
    expect(RelayerKey.fromSecret('aptos', 'ed25519-priv-0x' + hex.encode(SEED)).address).toBe(expected)
    expect(RelayerKey.fromSecret('aptos', hex.encode(SEED)).address).toBe(expected)
  })
})

describe('handling', () => {
  test('errors never contain the input', () => {
    const secretish = 'definitely-not-a-key-' + 'ab'.repeat(20)
    for (const f of ['evm', 'tron', 'solana', 'sui', 'aptos'] as const) {
      let msg = ''
      try { RelayerKey.fromSecret(f, secretish) } catch (e) { msg = (e as Error).message }
      expect(msg).toMatch(/not a valid .* relayer private key/)
      expect(msg).not.toContain(secretish)
      expect(msg).not.toContain('abab')
    }
  })

  test('toString, JSON and inspect show only family and address', () => {
    const k = RelayerKey.fromSecret('evm', EVM_KEY)
    for (const s of [String(k), JSON.stringify(k), inspect(k)]) {
      expect(s).toContain(EVM_ADDR)
      expect(s).not.toContain(EVM_KEY.slice(2, 20))
    }
  })

  test('withKey hands out a copy and wipes it afterwards, also for async callbacks', async () => {
    const k = RelayerKey.fromSecret('evm', EVM_KEY)
    let copy: Uint8Array | undefined
    k.withKey((m) => { copy = m.privateKey; expect(hex.encode(m.privateKey)).toBe(EVM_KEY.slice(2)) })
    expect(copy!.every((b) => b === 0)).toBe(true)
    let copy2: Uint8Array | undefined
    await k.withKey(async (m) => { copy2 = m.privateKey; await new Promise((r) => setTimeout(r, 5)) })
    expect(copy2!.every((b) => b === 0)).toBe(true)
    // the key itself is intact until destroy()
    expect(k.withKey((m) => hex.encode(m.privateKey))).toBe(EVM_KEY.slice(2))
    k.destroy()
    expect(k.withKey((m) => m.privateKey.every((b) => b === 0))).toBe(true)
  })
})
