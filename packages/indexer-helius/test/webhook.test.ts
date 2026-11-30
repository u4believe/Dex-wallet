import { describe, expect, test } from 'vitest'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { Registry, WebhookSignatureError } from '@dex-wallet/core'
import { heliusIndexer } from '../src/index.js'

const AUTH = 'Bearer helius-test-' + 'a'.repeat(32)
const registry = Registry.builtin()
const USDC = registry.getAsset('solana:USDC').address!
const idx = heliusIndexer({ registry, authHeader: AUTH })
const body = JSON.stringify([{
  signature: '5h' + 'x'.repeat(86), slot: 312_000_000, timestamp: 1_800_000_000,
  tokenTransfers: [
    { fromUserAccount: 'Sender11111111111111111111111111111111111111', toUserAccount: 'Recv111111111111111111111111111111111111111', mint: USDC, tokenAmount: 12.5 },
    { fromUserAccount: 'x', toUserAccount: 'Recv111111111111111111111111111111111111111', mint: 'NotARegistryMint1111111111111111111111111111', tokenAmount: 1 },
  ],
  nativeTransfers: [{ fromUserAccount: 'Sender11111111111111111111111111111111111111', toUserAccount: 'Recv111111111111111111111111111111111111111', amount: 2_000_000_000 }],
}])
const req = (auth?: string) => ({ headers: (auth ? { authorization: auth } : {}) as Record<string, string>, rawBody: utf8ToBytes(body) })

describe('helius webhooks', () => {
  test('forgery: wrong or missing auth header → rejected before parsing', async () => {
    await expect(idx.parseWebhook!(req('Bearer wrong-' + 'a'.repeat(32)))).rejects.toBeInstanceOf(WebhookSignatureError)
    await expect(idx.parseWebhook!(req())).rejects.toBeInstanceOf(WebhookSignatureError)
    await expect(idx.parseWebhook!(req(AUTH + 'x'))).rejects.toBeInstanceOf(WebhookSignatureError)
  })
  test('parses registry assets only; UI amounts to exact base units (hints, re-read from chain later)', async () => {
    const out = await idx.parseWebhook!(req(AUTH))
    expect(out.map((t) => [t.assetId, t.amount, t.eventIndex])).toEqual([['solana:USDC', 12_500_000n, -1], ['solana:SOL', 2_000_000_000n, -1]])
  })
  test('short shared secrets are refused at construction', () => {
    expect(() => heliusIndexer({ registry, authHeader: 'short' })).toThrow(/32/)
  })
})
