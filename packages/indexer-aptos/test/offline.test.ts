import { describe, expect, test } from 'vitest'
import { Registry } from '@dex-wallet/core'
import { aptosIndexer } from '../src/index.js'

const USDT = '0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b'
const OWNER = '0x' + 'ab'.repeat(32)
const SENDER = '0x' + 'cd'.repeat(32)

describe('aptosIndexer (offline, recorded response shapes)', () => {
  test('deposits mapped to registry assets, sender from the matching withdraw, hash by version, cursor = last version', async () => {
    const bodies: string[] = []
    const fetchMock = (async (u: string, init?: RequestInit) => {
      if (String(u).includes('/transactions/by_version/')) {
        const v = String(u).split('/').pop()
        return new Response(JSON.stringify({ hash: '0x' + v!.padStart(64, '0') }))
      }
      bodies.push(String(init?.body))
      const q = JSON.parse(String(init?.body)).query as string
      if (q.includes('Deposit')) return new Response(JSON.stringify({ data: { fungible_asset_activities: [
        { transaction_version: 900, event_index: 3, amount: 2_500_000, asset_type: USDT, owner_address: OWNER, transaction_timestamp: '2026-11-30T10:00:00' },
        { transaction_version: 901, event_index: 1, amount: 7, asset_type: '0x1::aptos_coin::AptosCoin', owner_address: OWNER, transaction_timestamp: '2026-11-30T10:00:01' },
      ] } }))
      return new Response(JSON.stringify({ data: { fungible_asset_activities: [
        { transaction_version: 900, event_index: 2, amount: 2_500_000, asset_type: USDT, owner_address: SENDER, transaction_timestamp: '2026-11-30T10:00:00' },
      ] } }))
    }) as unknown as typeof fetch
    const idx = aptosIndexer({ registry: Registry.builtin(), fetch: fetchMock })
    const r = await idx.getIncoming!({ addresses: [OWNER], fromBlock: 800n })
    expect(r.transfers.map((t) => [t.assetId, t.amount, t.from, t.blockNumber, t.eventIndex])).toEqual([
      ['aptos:USDT', 2_500_000n, SENDER, 900n, 3],
      ['aptos:APT', 7n, 'unknown', 901n, 1],
    ])
    expect(r.transfers[0]!.txHash).toBe('0x' + '900'.padStart(64, '0'))
    expect(r.nextCursor).toBe('901')
    expect(JSON.parse(bodies[0]!).variables).toMatchObject({ after: 799, owners: [OWNER] })
  })
})
