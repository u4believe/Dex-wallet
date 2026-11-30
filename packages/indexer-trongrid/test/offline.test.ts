import { describe, expect, test } from 'vitest'
import { Registry } from '@dex-wallet/core'
import { tronGridIndexer } from '../src/index.js'

const ADDR = 'TJDENsfBJs4RFETt1X1W8wMDc8M5XnJhCe'
const ADDR_HEX = '415a67fa7cc56bd6d043a98e17d329c1dc9e14753f'
const FROM_HEX = '41a614f803b6fd780986a42c78ec9c7f77e6ded13c' // TR7NHq… as a sender, for shape only
const row = (txID: string, blockNumber: number, amount: number, extra: Record<string, unknown> = {}) => ({
  txID, blockNumber, block_timestamp: 1_800_000_000_000, ret: [{ contractRet: 'SUCCESS' }],
  raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: FROM_HEX, to_address: ADDR_HEX, amount } } }] }, ...extra,
})

describe('tronGridIndexer (offline, recorded response shapes)', () => {
  test('one page per call; native TRX only; failed and non-transfer rows dropped; fromBlock honoured; cursor pages on', async () => {
    const calls: string[] = []
    const pages = [
      { data: [row('a1', 100, 5), row('a2', 101, 0), row('a3', 50, 9), { ...row('a4', 102, 7), ret: [{ contractRet: 'REVERT' }] },
        { ...row('a5', 103, 1), raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: {} } }] } }], meta: { fingerprint: 'FP1' } },
      { data: [row('b1', 200, 11)], meta: {} },
    ]
    const fetchMock = (async (u: string) => { calls.push(String(u)); return new Response(JSON.stringify(pages[calls.length - 1])) }) as unknown as typeof fetch
    const idx = tronGridIndexer({ registry: Registry.builtin(), fetch: fetchMock })
    const p1 = await idx.getIncoming!({ addresses: [ADDR], assetIds: ['tron:TRX'], fromBlock: 60n })
    expect(p1.transfers.map((t) => [t.txHash, t.amount, t.blockNumber, t.to])).toEqual([['a1', 5n, 100n, ADDR]])
    expect(p1.nextCursor).toBe('0:trx:FP1')
    expect(calls).toHaveLength(1) // exactly one provider request per call
    const p2 = await idx.getIncoming!({ addresses: [ADDR], assetIds: ['tron:TRX'], sinceCursor: p1.nextCursor })
    expect(p2.transfers.map((t) => t.txHash)).toEqual(['b1'])
    expect(calls[1]).toContain('fingerprint=FP1')
    expect(p2.nextCursor).toBeUndefined()
  })
})
