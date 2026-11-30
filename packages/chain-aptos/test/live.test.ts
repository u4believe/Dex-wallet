/** Opt-in (`pnpm test:live`): strict registry verification against Aptos mainnet. Only public asset addresses are queried. */
import { describe, expect, test } from 'vitest'
import { Registry, verifyRegistry } from '@dex-wallet/core'
import { AptosReader } from '../src/index.js'

const LIVE = process.env.APTOS_LIVE === '1'
const API = process.env.APTOS_API ?? 'https://api.mainnet.aptoslabs.com/v1'

describe.skipIf(!LIVE)('Aptos mainnet', () => {
  test('chain_id matches; strict verifyRegistry passes for aptos:USDC and aptos:USDT', async () => {
    const registry = Registry.builtin().configure({ networks: { aptos: { rpc: [API] } } })
    const reader = new AptosReader(registry.getNetwork('aptos'), registry)
    const report = await verifyRegistry(registry, [reader])
    expect(report.checked).toEqual(['aptos:USDC', 'aptos:USDT'])
    const usdt = await reader.readAssetMetadata(registry.getNetwork('aptos'), registry.getAsset('aptos:USDT'))
    console.log('aptos:USDT on chain:', usdt)
    expect(usdt).toMatchObject({ decimals: 6, symbol: 'USDt' })
    expect(usdt.totalSupply! > 0n).toBe(true)
  }, 30_000)
})
