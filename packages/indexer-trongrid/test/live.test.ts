/** Opt-in (`pnpm test:live`): TronGrid mainnet, public data only. */
import { describe, expect, test } from 'vitest'
import { Registry } from '@dex-wallet/core'
import { tronGridIndexer } from '../src/index.js'

describe.skipIf(process.env.INDEXER_LIVE !== '1')('TronGrid mainnet', () => {
  test('inbound native TRX history — the gap RPC-only mode reports as notCovered', async () => {
    const registry = Registry.builtin()
    const idx = tronGridIndexer({ registry })
    // A busy public exchange deposit wallet (Binance 7); any active address works.
    const addr = process.env.TRON_ADDR ?? 'TJDENsfBJs4RFETt1X1W8wMDc8M5XnJhCe'
    // One page per call; pace ourselves like a real caller would on a keyless tier.
    const transfers = []
    let cursor: string | undefined
    for (let page = 0; page < 6 && transfers.length === 0; page++) {
      const r = await idx.getIncoming!({ addresses: [addr], assetIds: ['tron:TRX'], limit: 50, ...(cursor ? { sinceCursor: cursor } : {}) })
      transfers.push(...r.transfers)
      cursor = r.nextCursor
      if (!cursor) break
      await new Promise((res) => setTimeout(res, 2_000))
    }
    console.log(`  ${transfers.length} inbound TRX transfers, first:`, transfers[0])
    expect(transfers.length).toBeGreaterThan(0)
    for (const t of transfers) {
      expect(t).toMatchObject({ networkId: 'tron', assetId: 'tron:TRX', to: addr })
      expect(t.amount).toBeGreaterThan(0n)
      expect(t.blockNumber).toBeGreaterThan(0n)
    }
  }, 60_000)
})
