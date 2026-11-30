import { describe, expect, test } from 'vitest'
import { inspect } from 'node:util'
import { bytesToHex } from '@noble/hashes/utils.js'
import { mnemonicToSeedSync } from '@scure/bip39'
import * as core from '../src/index.js'
import { TEST_MNEMONIC_NEVER_FUND, TEST_RAW_KEY_NEVER_FUND } from './fixtures.js'

const { Dwp1Keyring, Secret } = core

const FORBIDDEN = [
  TEST_MNEMONIC_NEVER_FUND,
  'abandon abandon',
  TEST_RAW_KEY_NEVER_FUND.slice(2),
  bytesToHex(mnemonicToSeedSync(TEST_MNEMONIC_NEVER_FUND)),
]

const serialisations = (v: unknown): string[] => {
  const out = [String(v), inspect(v, { depth: 10, showHidden: true }), `${v as string}`]
  try { out.push(JSON.stringify(v)) } catch { /* not serialisable is fine */ }
  if (v instanceof Error) out.push(v.stack ?? '', v.message)
  return out
}

const assertClean = (v: unknown) => {
  for (const s of serialisations(v)) for (const f of FORBIDDEN) expect(s).not.toContain(f)
}

describe('redaction', () => {
  test('Secret<T> never serialises its value', () => {
    const s = new Secret(TEST_MNEMONIC_NEVER_FUND)
    for (const out of serialisations(s)) expect(out.replace(/^"|"$/g, '')).toBe('[redacted]')
    expect(JSON.stringify({ s })).toBe('{"s":"[redacted]"}')
    expect(s.reveal((x) => x)).toBe(TEST_MNEMONIC_NEVER_FUND)
  })

  test('keyring serialises only scheme, fingerprint and account', () => {
    for (const secret of [TEST_MNEMONIC_NEVER_FUND, TEST_RAW_KEY_NEVER_FUND]) {
      const kr = Dwp1Keyring.fromMasterSecret(secret)
      assertClean(kr)
      expect(Object.keys(JSON.parse(JSON.stringify(kr)))).toEqual(['schemeId', 'fingerprint', 'account'])
    }
  })

  test('every error type, constructed with a secret in scope, is clean', () => {
    const secret = TEST_MNEMONIC_NEVER_FUND
    void secret
    const errors: Error[] = [
      new core.ConfigError('bad config'),
      new core.MasterSecretError('bad secret'),
      new core.UserIdError('bad id'),
      new core.AddressError('bad address'),
      new core.FingerprintMismatchError('aaaaaaaa', 'bbbbbbbb'),
      new core.RegistryError('bad registry'),
      new core.RegistryVerificationError([{ assetId: 'x:Y', field: 'decimals', expected: '6', actual: '18' }]),
      new core.StrategyUnavailableError('none'),
      new core.InsufficientRelayerFundsError('broke'),
      new core.NonceStalledError('stalled'),
      new core.IndexerError('down'),
      new core.RpcError('rpc[0] timed out', { retryable: true }),
      new core.ChainIdMismatchError('base', 8453, 1),
    ]
    for (const e of errors) {
      expect(e).toBeInstanceOf(core.WalletKitError)
      expect(typeof (e as core.WalletKitError).code).toBe('string')
      assertClean(e)
    }
  })

  test('errors thrown from real failure paths are clean', () => {
    const attempts: Array<() => unknown> = [
      () => Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND, { expectedFingerprint: '00000000' }),
      () => Dwp1Keyring.fromMasterSecret(TEST_MNEMONIC_NEVER_FUND.replace('about', 'abandon')),
      () => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND, { passphrase: 'x' }),
      () => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND, { account: -1 }),
      () => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND.slice(0, 40)),
      () => Dwp1Keyring.fromMasterSecret(TEST_RAW_KEY_NEVER_FUND).deriveAddress('', 'evm'),
    ]
    for (const attempt of attempts) {
      let caught: unknown
      try { attempt() } catch (e) { caught = e }
      expect(caught).toBeInstanceOf(core.WalletKitError)
      assertClean(caught)
    }
  })
})
