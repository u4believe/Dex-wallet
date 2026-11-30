import { describe, expect, test } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bytesToHex } from '@noble/hashes/utils.js'
import { HDNodeWallet, Mnemonic, Wallet } from 'ethers'
import { TronWeb } from 'tronweb'
import { Keypair } from '@solana/web3.js'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { Account, Ed25519PrivateKey } from '@aptos-labs/ts-sdk'
import { Dwp1Keyring, FAMILIES, FingerprintMismatchError, type Family, Secret } from '../src/index.js'
import { GOLDEN_USER_IDS, TEST_MNEMONIC_NEVER_FUND, TEST_RAW_KEY_NEVER_FUND } from './fixtures.js'

const GOLDEN_PATH = fileURLToPath(new URL('./golden/dwp1-golden.json', import.meta.url))

/** Address from the chain's own official SDK, given our derived private key. */
const OFFICIAL: Record<Family, (sk: Uint8Array) => string | Promise<string>> = {
  evm: (sk) => new Wallet('0x' + bytesToHex(sk)).address,
  tron: (sk) => TronWeb.address.fromPrivateKey(bytesToHex(sk)) as string,
  solana: async (sk) => (await Keypair.fromSeed(sk)).publicKey.toBase58(),
  sui: (sk) => Ed25519Keypair.fromSecretKey(sk).toSuiAddress(),
  aptos: (sk) => Account.fromPrivateKey({ privateKey: new Ed25519PrivateKey(sk) }).accountAddress.toStringLong(),
}

const mnemonicKr = Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND)
const rawKr = Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND)

describe('cross-check against each chain\'s official SDK', () => {
  for (const [label, kr] of [['mnemonic', mnemonicKr], ['raw-key', rawKr]] as const) {
    for (const userId of GOLDEN_USER_IDS) {
      for (const family of FAMILIES) {
        test(`${label} ${family} ${userId}`, async () => {
          await kr.withUserKey(userId, family, async (k) => {
            expect(k.address).toBe(await OFFICIAL[family](Uint8Array.from(k.privateKey)))
          })
        })
      }
    }
    for (const family of FAMILIES) {
      test(`${label} relayer ${family}`, async () => {
        await kr.withRelayerKey(family, async (k) =>
          expect(k.address).toBe(await OFFICIAL[family](Uint8Array.from(k.privateKey))))
      })
    }
  }

  test('EVM BIP-39 + BIP-32 path independently reproduced by ethers', () => {
    const seed = Mnemonic.fromPhrase(TEST_MNEMONIC_NEVER_FUND).computeSeed()
    const root = HDNodeWallet.fromSeed(seed)
    for (const userId of GOLDEN_USER_IDS) {
      const path = mnemonicKr.userPath(userId, 'evm')
      expect(root.derivePath(path).address).toBe(mnemonicKr.deriveAddress(userId, 'evm'))
      expect(root.derivePath(mnemonicKr.userPath(userId, 'tron')).privateKey).toBe(
        mnemonicKr.withUserKey(userId, 'tron', (k) => '0x' + bytesToHex(k.privateKey)),
      )
    }
    expect(root.derivePath("m/44'/60'/0'/0'").address).toBe(mnemonicKr.relayerAddress('evm'))
  })

  test('raw-key input: EVM relayer is the pasted key itself, never a user key', () => {
    expect(rawKr.relayerAddress('evm')).toBe(new Wallet(TEST_RAW_KEY_NEVER_FUND).address)
    expect(rawKr.relayerPath('evm')).toBe('raw-key')
    for (const u of GOLDEN_USER_IDS) expect(rawKr.deriveAddress(u, 'evm')).not.toBe(rawKr.relayerAddress('evm'))
  })
})

describe('golden vectors (DWP-1)', () => {
  const build = () => ({
    WARNING: 'NEVER FUND ANY OF THESE ADDRESSES. The secrets are public test vectors.',
    schemeId: 'DWP-1',
    vectors: [
      { input: 'mnemonic', secret: TEST_MNEMONIC_NEVER_FUND, account: 0 },
      { input: 'mnemonic', secret: TEST_MNEMONIC_NEVER_FUND, account: 1 },
      { input: 'raw-key', secret: TEST_RAW_KEY_NEVER_FUND, account: 0 },
    ].map((v) => {
      const kr = Dwp1Keyring.fromMasterSecret(v.secret, { account: v.account })
      return {
        ...v,
        fingerprint: kr.fingerprint(),
        relayers: Object.fromEntries(FAMILIES.map((f) => [f, kr.relayerAddress(f)])),
        users: GOLDEN_USER_IDS.map((userId) => ({
          userId,
          indices: kr.userIndices(userId),
          paths: Object.fromEntries(FAMILIES.map((f) => [f, kr.userPath(userId, f)])),
          addresses: kr.deriveAddresses(userId, FAMILIES),
        })),
      }
    }),
  })

  test('match the committed file (generated in another process)', () => {
    const current = build()
    if (process.env.UPDATE_GOLDEN === '1' || !existsSync(GOLDEN_PATH)) {
      if (process.env.CI) throw new Error('Golden file missing in CI')
      writeFileSync(GOLDEN_PATH, JSON.stringify(current, null, 2) + '\n')
    }
    expect(current).toEqual(JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')))
  })
})

describe('scheme properties', () => {
  test('user paths are depth 6, system paths depth 4, all hardened', () => {
    const p = mnemonicKr.userPath('x', 'solana').split('/')
    expect(p).toHaveLength(7)
    expect(p.slice(1).every((s) => s.endsWith("'"))).toBe(true)
    expect(mnemonicKr.relayerPath('solana')).toBe("m/44'/501'/0'/0'")
  })

  test('Tron and EVM keys differ for the same user (separate coin types)', () => {
    const evmKey = mnemonicKr.withUserKey('u', 'evm', (k) => bytesToHex(k.privateKey))
    const tronKey = mnemonicKr.withUserKey('u', 'tron', (k) => bytesToHex(k.privateKey))
    expect(evmKey).not.toBe(tronKey)
  })

  test('account gives a disjoint address space; fingerprint is account-independent', () => {
    const a1 = Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND, { account: 1 })
    for (const f of FAMILIES) expect(a1.deriveAddress('u', f)).not.toBe(mnemonicKr.deriveAddress('u', f))
    expect(a1.fingerprint()).toBe(mnemonicKr.fingerprint())
  })

  test('passphrase changes everything', () => {
    const p = Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND, { passphrase: 'x' })
    expect(p.fingerprint()).not.toBe(mnemonicKr.fingerprint())
  })

  test('expectedFingerprint: match passes, mismatch throws', () => {
    const fp = mnemonicKr.fingerprint()
    expect(() => Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND, { expectedFingerprint: fp })).not.toThrow()
    expect(() => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND, { expectedFingerprint: fp })).toThrow(FingerprintMismatchError)
  })

  test('accepts a Secret<string> box', () => {
    const kr = Dwp1Keyring.fromMasterSecret(new Secret(TEST_MNEMONIC_NEVER_FUND))
    expect(kr.deriveAddress('u', 'evm')).toBe(mnemonicKr.deriveAddress('u', 'evm'))
  })

  test('mnemonic whitespace is normalised', () => {
    const messy = '  ' + TEST_MNEMONIC_NEVER_FUND.replace(/ /g, '   \n') + '\t'
    expect(Dwp1Keyring.fromMasterSecret(messy).fingerprint()).toBe(mnemonicKr.fingerprint())
  })

  test('rejects malformed master secrets', () => {
    expect(() => Dwp1Keyring.fromMasterSecret('0x1234')).toThrow(/32 bytes/)
    expect(() => Dwp1Keyring.fromMasterSecret('0x' + '00'.repeat(32))).toThrow(/valid secp256k1/)
    expect(() => Dwp1Keyring.fromMasterSecret('abandon '.repeat(11) + 'abandon')).toThrow(/checksum/)
    expect(() => Dwp1Keyring.fromMasterSecret('abandon '.repeat(14).trim())).toThrow(/12 or 24/)
    expect(() => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND, { passphrase: 'x' })).toThrow(/passphrase/)
    expect(() => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND, { account: -1 })).toThrow(/account/)
    expect(() => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND, { account: 2 ** 31 })).toThrow(/account/)
  })

  test('key material is wiped after the callback, sync and async', async () => {
    let leaked: Uint8Array | undefined
    mnemonicKr.withUserKey('u', 'evm', (k) => { leaked = k.privateKey })
    expect(leaked!.every((b) => b === 0)).toBe(true)
    let leaked2: Uint8Array | undefined
    await mnemonicKr.withUserKey('u', 'solana', async (k) => { leaked2 = k.privateKey; await Promise.resolve() })
    expect(leaked2!.every((b) => b === 0)).toBe(true)
    // derivation still works afterwards — wiping copies never touches the seed
    expect(mnemonicKr.deriveAddress('u', 'evm')).toMatch(/^0x/)
  })
})
