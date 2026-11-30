/** Opt-in (`pnpm test:live`): registry verification against Solana mainnet. Only public mint addresses are queried. */
import { describe, expect, test } from 'vitest'
import { Registry, verifyRegistry } from '@dex-wallet/core'
import { PROGRAM, SolanaReader } from '../src/index.js'

const LIVE = process.env.SOLANA_LIVE === '1'
const RPC = process.env.SOL_RPC ?? 'https://api.mainnet-beta.solana.com'

describe.skipIf(!LIVE)('Solana mainnet', () => {
  const registry = Registry.builtin().configure({ networks: { solana: { rpc: [RPC] } } })
  const reader = new SolanaReader(registry.getNetwork('solana'), registry)

  test('genesis hash matches; strict verifyRegistry passes for solana:USDC and solana:USDT', async () => {
    const r = await verifyRegistry(registry, [reader])
    expect(r.checked).toEqual(['solana:USDC', 'solana:USDT'])
    expect(await reader.mintProgram(registry.getAsset('solana:USDC').address!)).toBe(PROGRAM.token)
  }, 30_000)

  test('solana:USDT (issuer-confirmed): classic Token program, 6 decimals', async () => {
    const meta = await reader.readAssetMetadata(registry.getNetwork('solana'), registry.getAsset('solana:USDT'))
    console.log('solana:USDT on chain:', meta)
    expect(meta.decimals).toBe(6)
    expect(meta.ownerProgram).toBe(PROGRAM.token)
  }, 30_000)
})
