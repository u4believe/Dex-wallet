/**
 * P2 gate, live: opt-in (`pnpm test:live`). Talks to real mainnet RPCs.
 * Override endpoints with ETH_RPC / BASE_RPC / ARB_RPC / BSC_RPC.
 * Only public contract addresses and one public exchange wallet are queried.
 */
import { describe, expect, test } from 'vitest'
import { Contract, JsonRpcProvider } from 'ethers'
import { Registry, formatUnits, verifyRegistry } from '@dex-wallet/core'
import { EvmReader } from '../src/index.js'

const LIVE = process.env.P2_LIVE === '1'
const RPC = {
  ethereum: process.env.ETH_RPC ?? 'https://ethereum-rpc.publicnode.com',
  base: process.env.BASE_RPC ?? 'https://mainnet.base.org',
  arbitrum: process.env.ARB_RPC ?? 'https://arb1.arbitrum.io/rpc',
  bsc: process.env.BSC_RPC ?? 'https://bsc-rpc.publicnode.com',
}
/** A long-lived, heavily funded public exchange wallet (Binance 8). Any funded address works. */
const HOLDER = process.env.P2_HOLDER ?? '0xF977814e90dA44bFA03b6295A0616a897441aceC'

const registry = Registry.builtin().configure({
  networks: Object.fromEntries(Object.entries(RPC).map(([id, url]) => [id, { rpc: [url] }])),
  assets: { 'bsc:USDT': { enabled: true } }, // Binance-Peg (bridged): opted in explicitly
  allowBridged: true,
})

describe.skipIf(!LIVE)('P2 gate — live mainnet', () => {
  test('verifyRegistry (strict) passes against chain for every enabled EVM token', async () => {
    const readers = registry.enabledNetworks().map((n) => new EvmReader(n, registry))
    // One reader per network: route by network id.
    const routed = {
      family: 'evm' as const,
      readAssetMetadata: (n: Parameters<EvmReader['readAssetMetadata']>[0], a: Parameters<EvmReader['readAssetMetadata']>[1]) =>
        readers.find((r) => r.network.id === n.id)!.readAssetMetadata(n, a),
    }
    const report = await verifyRegistry(registry, [routed])
    console.log('verified:', report.checked.join(', '))
    expect(report.checked).toEqual(expect.arrayContaining(['base:USDC', 'arbitrum:USDC', 'ethereum:USDT', 'bsc:USDT']))
  }, 60_000)

  test('unconfirmed (disabled) assets: report what chain says, for the human cross-check', async () => {
    const arb = new EvmReader(registry.getNetwork('arbitrum'), registry)
    const meta = await arb.readAssetMetadata(registry.getNetwork('arbitrum'), registry.getAsset('arbitrum:USDT'))
    console.log('arbitrum:USDT on chain:', meta)
    expect(meta.decimals).toBe(6)
  }, 30_000)

  for (const networkId of ['ethereum', 'base', 'arbitrum', 'bsc'] as const) {
    test(`${networkId}: balances at the finalized block match an independent client`, async () => {
      const r = new EvmReader(registry.getNetwork(networkId), registry)
      const balances = await r.getBalances([HOLDER])
      const provider = new JsonRpcProvider(RPC[networkId], registry.getNetwork(networkId).chainId, { staticNetwork: true })
      try {
        for (const b of balances) {
          const asset = registry.getAsset(b.assetId)
          const blockTag = Number(b.block.number)
          const independent =
            asset.kind === 'native'
              ? await provider.getBalance(HOLDER, blockTag)
              : await new Contract(asset.address!, ['function balanceOf(address) view returns (uint256)'], provider)
                  .getFunction('balanceOf')(HOLDER, { blockTag })
          console.log(`${b.assetId} @${b.block.number}: ${formatUnits(b.amount, b.decimals)}`)
          expect(b.amount).toBe(independent)
        }
        expect(balances.some((b) => b.amount > 0n)).toBe(true)
      } finally {
        provider.destroy()
      }
    }, 60_000)
  }
})
