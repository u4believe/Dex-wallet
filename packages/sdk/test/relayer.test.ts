/**
 * Custom relayers: a developer's own key (or signer object) pays the gas instead
 * of the relayer derived from the master secret.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { Contract, Wallet, parseEther } from 'ethers'
import { ConfigError, Dwp1Keyring, Registry, Secret } from '@dex-wallet/core'
import { evmRelayerFromKey } from '@dex-wallet/chain-evm'
import { createWalletKit } from '../src/index.js'
import { installToken, startAnvil, type Anvil } from '../../chain-evm/test/anvil.js'

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' // NEVER FUND
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const OWN = Wallet.createRandom()       // the developer's own relayer key
const OWN2 = Wallet.createRandom()
const TREASURY = Wallet.createRandom().address
const USDC = Registry.builtin().getAsset('base:USDC').address!
let a: Anvil
let usdc: Contract
const base = () => ({ masterSecret: MNEMONIC, networks: { base: { rpc: [a.url] } }, treasury: { evm: TREASURY }, sweeperOptions: { base: { receiptPollMs: 50 } } })
const eth = (addr: string) => a.provider.getBalance(addr)
const fund = async (id: string, amount: bigint) => { await (await usdc.getFunction('mint')(kr.deriveAddress(id, 'evm'), amount)).wait() }

beforeAll(async () => {
  a = await startAnvil(8453)
  usdc = await installToken(a, USDC, 'USDC', 6)
  await fund('supply', 1n) // strict registry verification wants a live token
  await a.setBalanceFor(OWN.address, parseEther('1'))
  await a.setBalanceFor(OWN2.address, parseEther('1'))
  await a.setBalanceFor(kr.relayerAddress('evm'), parseEther('1'))
  await a.finalize()
}, 120_000)
afterAll(async () => { await a?.stop() })

describe('custom relayer', () => {
  test('{ key }: your own key pays for the sweep; the derived relayer is untouched', async () => {
    const kit = await createWalletKit({ ...base(), relayer: { evm: { key: new Secret(OWN.privateKey) } } })
    expect(kit.getRelayerAddresses()).toEqual({ evm: OWN.address })
    expect((await kit.getRelayerHealth()).map((h) => h.address)).toEqual([OWN.address])
    await fund('own-key', 3_000_000n)
    await a.finalize()
    const derivedBefore = await eth(kr.relayerAddress('evm'))
    const ownBefore = await eth(OWN.address)
    const [o] = await kit.sweep('own-key', { assetId: 'base:USDC' })
    expect(o!.status).toBe('swept')
    expect(await usdc.getFunction('balanceOf')(TREASURY)).toBe(3_000_000n)
    expect(await eth(OWN.address)).toBeLessThan(ownBefore)                // the own key paid
    expect(await eth(kr.relayerAddress('evm'))).toBe(derivedBefore)      // the derived relayer did not
  })

  test('a signer object (evmRelayerFromKey, or your KMS signer) works the same way', async () => {
    const kit = await createWalletKit({ ...base(), relayer: { evm: evmRelayerFromKey(OWN2.privateKey) } })
    expect(kit.getRelayerAddresses()).toEqual({ evm: OWN2.address })
    await fund('own-signer', 2_000_000n)
    await a.finalize()
    const before = await eth(OWN2.address)
    expect((await kit.sweep('own-signer', { assetId: 'base:USDC' }))[0]!.status).toBe('swept')
    expect(await eth(OWN2.address)).toBeLessThan(before)
  })

  test("'master' and an omitted family both mean the derived relayer", async () => {
    for (const relayer of ['master' as const, { evm: 'master' as const }, { tron: { key: OWN.privateKey } }]) {
      const kit = await createWalletKit({ ...base(), relayer })
      expect(kit.getRelayerAddresses()).toEqual({ evm: kr.relayerAddress('evm') })
    }
  })

  test('mistakes fail when the kit is created, not mid-sweep', async () => {
    await expect(createWalletKit({ ...base(), relayer: { evm: { key: 'not-a-key' } } })).rejects.toThrow(/not a valid evm relayer private key/)
    // a Solana-shaped signer given for EVM
    await expect(createWalletKit({ ...base(), relayer: { evm: { address: OWN.address, signMessage: async () => new Uint8Array(64) } as never } }))
      .rejects.toThrow(/relayer.evm is not a evm relayer signer: missing signDigest/)
    await expect(createWalletKit({ ...base(), relayer: { evm: { address: 'nope', signDigest: async () => ({}) } as never } }))
      .rejects.toThrow(/relayer.evm.address is not a valid evm address/)
    await expect(createWalletKit({ ...base(), relayer: { cosmos: 'master' } as never })).rejects.toThrow(/Unknown family "cosmos" in relayer/)
  })

  test('the treasury may not be the custom relayer either', async () => {
    await expect(createWalletKit({ ...base(), treasury: { evm: OWN.address }, relayer: { evm: { key: OWN.privateKey } } }))
      .rejects.toBeInstanceOf(ConfigError)
    await expect(createWalletKit({ ...base(), treasury: { evm: kr.relayerAddress('evm') } })).rejects.toThrow(/must not be the relayer/)
  })
})
