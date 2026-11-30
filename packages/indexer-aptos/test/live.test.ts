/** Opt-in (`pnpm test:live`): Aptos mainnet indexer, public data only. */
import { describe, expect, test } from 'vitest'
import { Registry } from '@dex-wallet/core'
import { aptosIndexer } from '../src/index.js'

describe.skipIf(process.env.INDEXER_LIVE !== '1')('Aptos indexer mainnet', () => {
  test('USDT deposits with sender, hash and version', async () => {
    const registry = Registry.builtin()
    // Discover a recent USDt recipient, then ask the adapter for its deposit history.
    const r0 = await fetch('https://api.mainnet.aptoslabs.com/v1/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      query: '{ fungible_asset_activities(where: {asset_type: {_eq: "0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b"}, type: {_eq: "0x1::fungible_asset::Deposit"}}, order_by: {transaction_version: desc}, limit: 1) { owner_address transaction_version } }',
    }) })
    const { owner_address, transaction_version } = ((await r0.json()) as { data: { fungible_asset_activities: Array<{ owner_address: string; transaction_version: number }> } }).data.fungible_asset_activities[0]!
    const idx = aptosIndexer({ registry })
    const r = await idx.getIncoming!({ addresses: [owner_address], assetIds: ['aptos:USDT'], fromBlock: BigInt(transaction_version) - 1_000n, limit: 5 })
    console.log('  first:', r.transfers[0])
    const t = r.transfers.find((x) => x.blockNumber === BigInt(transaction_version))!
    expect(t).toMatchObject({ assetId: 'aptos:USDT', networkId: 'aptos' })
    expect(t.txHash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(t.amount).toBeGreaterThan(0n)
    expect(t.from).toMatch(/^0x[0-9a-f]{64}$|^unknown$/)
  }, 60_000)
})
