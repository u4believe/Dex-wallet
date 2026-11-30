import type { Asset, Network, SweepStrategy } from './types.js'

/**
 * Built-in registry. Data, not code branches.
 *
 * - No RPC endpoints ship here (trust invariant 1). The developer supplies them.
 * - `base:USDT` is deliberately absent: Tether publishes no Base address (checked 2026-11-30).
 * - Assets not on their issuer's own list are `bridged` and ship `enabled: false`.
 * - Every issuer-listed record carries `checkedAt` from `scripts/issuer-crosscheck.mjs`.
 */

const tag = { mode: 'tag', tag: 'finalized' } as const

const evm = (id: string, chainId: number, native: string, explorer?: string, features: Network['evm'] = {}): Network => ({
  id,
  family: 'evm',
  chainId,
  nativeAssetId: `${id}:${native}`,
  rpc: [],
  ...(explorer ? { explorer } : {}),
  finality: tag,
  enabled: true,
  evm: features,
})

export const BUILTIN_NETWORKS: readonly Network[] = [
  evm('ethereum', 1, 'ETH', 'https://etherscan.io', { eip7702: true }),
  evm('base', 8453, 'ETH', 'https://basescan.org', { eip7702: true, opStackL1Fee: true }),
  evm('arbitrum', 42161, 'ETH', 'https://arbiscan.io', { eip7702: true }),
  evm('optimism', 10, 'ETH', 'https://optimistic.etherscan.io', { eip7702: true, opStackL1Fee: true }),
  evm('polygon', 137, 'POL', 'https://polygonscan.com', { eip7702: true }),
  evm('bsc', 56, 'BNB', 'https://bscscan.com', { eip7702: true }),
  // 7702 not confirmed on Monad or Arc: gasDrip / native self-send only until it is.
  evm('monad', 143, 'MON'),
  evm('arc', 5042, 'USDC'),
  {
    id: 'solana', family: 'solana', nativeAssetId: 'solana:SOL', rpc: [],
    chainIdentity: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', // mainnet-beta genesis hash
    explorer: 'https://solscan.io', finality: { mode: 'commitment', commitment: 'finalized' }, enabled: true,
  },
  {
    id: 'tron', family: 'tron', nativeAssetId: 'tron:TRX', rpc: [],
    chainIdentity: '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc', // mainnet genesis block id
    explorer: 'https://tronscan.org', finality: { mode: 'confirmations', blocks: 19 }, enabled: true,
  },
  {
    id: 'sui', family: 'sui', nativeAssetId: 'sui:SUI', rpc: [],
    chainIdentity: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S', // mainnet chain identifier (genesis checkpoint digest)
    explorer: 'https://suiscan.xyz', finality: { mode: 'checkpoint' }, enabled: true,
  },
  {
    id: 'aptos', family: 'aptos', nativeAssetId: 'aptos:APT', rpc: [],
    chainIdentity: '1', // mainnet chain_id
    explorer: 'https://explorer.aptoslabs.com', finality: { mode: 'committed' }, enabled: true,
  },
]

const USDC_EVM: SweepStrategy[] = ['eip3009', 'eip2612', 'eip7702', 'gasDrip']
const USDT_7702: SweepStrategy[] = ['eip7702', 'gasDrip']
const USDT_PERMIT: SweepStrategy[] = ['eip2612', 'eip7702', 'gasDrip']
const NATIVE: SweepStrategy[] = ['nativeSelfSend']

const one = (decimals: number) => 10n ** BigInt(decimals)
// Issuer cross-check: `node scripts/issuer-crosscheck.mjs` (run 2026-11-30; a human reviewed the report).
const CHECKED = '2026-11-30'
const CIRCLE = { kind: 'issuer-docs', reference: 'https://developers.circle.com/stablecoins/usdc-contract-addresses', checkedAt: CHECKED } as const
const TETHER = { kind: 'issuer-docs', reference: 'https://tether.to/en/supported-protocols', checkedAt: CHECKED } as const
/** Not on the issuer's own list: a bridge or third-party token. Ships disabled; needs allowBridged. */
const NOT_ISSUER_LISTED = { kind: 'unconfirmed', reference: 'https://tether.to/en/supported-protocols', checkedAt: CHECKED } as const
const PROTOCOL = { kind: 'protocol' } as const

type A = Omit<Asset, 'id' | 'enabled' | 'issuance'> & Partial<Pick<Asset, 'enabled' | 'issuance'>>
const asset = (a: A): Asset => ({
  id: `${a.networkId}:${a.symbol}`,
  enabled: true,
  issuance: 'native',
  ...a,
})

const nativeAsset = (networkId: string, symbol: string, decimals: number, minAmount: bigint, strategies = NATIVE, address?: string): Asset =>
  asset({
    networkId, symbol, kind: 'native', decimals, source: PROTOCOL,
    sweep: { strategies, minAmount }, ...(address ? { address } : {}),
  })

export const BUILTIN_ASSETS: readonly Asset[] = [
  // ---- EVM tokens ----
  asset({ networkId: 'ethereum', symbol: 'USDT', kind: 'erc20', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6, source: TETHER, sweep: { strategies: USDT_7702, minAmount: one(6) } }),
  // 18 decimals — not 6. Special case 2.
  // NOT Tether-issued: this is Binance-Peg "BSC-USD", bridged by Binance. Tether's own page lists only XAU₮ on
  // BNB Smart Chain (checked 2026-11-30). So it is `bridged` and ships disabled; enabling it needs
  // `assets: { 'bsc:USDT': { enabled: true } }` plus `allowBridged: true` (spec special case 4).
  asset({ networkId: 'bsc', symbol: 'USDT', kind: 'erc20', address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18, issuance: 'bridged', enabled: false, source: NOT_ISSUER_LISTED, notes: 'Binance-Peg BSC-USD (bridged by Binance), not issued by Tether.', sweep: { strategies: USDT_7702, minAmount: one(18) } }),
  asset({ networkId: 'polygon', symbol: 'USDT', kind: 'erc20', address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6, issuance: 'bridged', source: NOT_ISSUER_LISTED, notes: 'Polygon PoS bridge token; not on Tether\'s own list.', enabled: false, sweep: { strategies: USDT_PERMIT, minAmount: one(6) } }),
  asset({ networkId: 'arbitrum', symbol: 'USDT', kind: 'erc20', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6, issuance: 'bridged', onChainSymbol: 'USD₮0', source: NOT_ISSUER_LISTED, notes: 'USDT0 (LayerZero OFT); not on Tether\'s own list.', enabled: false, sweep: { strategies: USDT_PERMIT, minAmount: one(6) } }),
  asset({ networkId: 'base', symbol: 'USDC', kind: 'erc20', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, source: CIRCLE, sweep: { strategies: USDC_EVM, minAmount: one(6) } }),
  asset({ networkId: 'arbitrum', symbol: 'USDC', kind: 'erc20', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6, source: CIRCLE, sweep: { strategies: USDC_EVM, minAmount: one(6) } }),
  asset({ networkId: 'polygon', symbol: 'USDC', kind: 'erc20', address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6, source: CIRCLE, sweep: { strategies: USDC_EVM, minAmount: one(6) } }),
  asset({ networkId: 'optimism', symbol: 'USDC', kind: 'erc20', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6, source: CIRCLE, sweep: { strategies: USDC_EVM, minAmount: one(6) } }),

  // Circle's own table: "Monad | 0x754704Bc…" (checked 2026-11-30); on chain: USDC, 6 dp, EIP-3009 supported.
  asset({ networkId: 'monad', symbol: 'USDC', kind: 'erc20', address: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', decimals: 6, source: CIRCLE, sweep: { strategies: USDC_EVM, minAmount: one(6) } }),

  // ---- EVM natives ----
  nativeAsset('ethereum', 'ETH', 18, 10n ** 15n),
  nativeAsset('base', 'ETH', 18, 10n ** 14n),
  nativeAsset('arbitrum', 'ETH', 18, 10n ** 14n),
  nativeAsset('optimism', 'ETH', 18, 10n ** 14n),
  nativeAsset('polygon', 'POL', 18, one(18)),
  nativeAsset('bsc', 'BNB', 18, 10n ** 15n),
  nativeAsset('monad', 'MON', 18, one(18)),
  // Special case 1: Arc's USDC *is* the native gas asset. The adapter boundary
  // uses the 18-decimal native representation exclusively.
  {
    ...nativeAsset('arc', 'USDC', 18, one(18)),
    source: { kind: 'protocol', reference: 'https://docs.arc.io' },
    notes: 'Native balance is 18 decimals; the ERC-20 facade reports 6. Adapters must use the native 18-decimal form only.',
  },

  // ---- Solana ----
  asset({ networkId: 'solana', symbol: 'USDC', kind: 'spl', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, source: CIRCLE, sweep: { strategies: ['solanaFeePayer'], minAmount: one(6) } }),
  asset({ networkId: 'solana', symbol: 'USDT', kind: 'spl', address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6, source: TETHER, sweep: { strategies: ['solanaFeePayer'], minAmount: one(6) } }),
  nativeAsset('solana', 'SOL', 9, 10n ** 7n, ['solanaFeePayer']),

  // ---- Tron ----
  asset({ networkId: 'tron', symbol: 'USDT', kind: 'trc20', address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6, source: TETHER, sweep: { strategies: ['tronEnergyDelegation', 'tronDrip'], minAmount: one(6) } }),
  nativeAsset('tron', 'TRX', 6, one(6)),

  // ---- Sui ----
  asset({ networkId: 'sui', symbol: 'USDC', kind: 'sui-coin', address: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', decimals: 6, source: CIRCLE, sweep: { strategies: ['suiSponsored'], minAmount: one(6) } }),
  nativeAsset('sui', 'SUI', 9, 10n ** 7n, ['suiSponsored'], '0x2::sui::SUI'),

  // ---- Aptos ----
  // Tether's native USD₮ on Aptos (a Fungible Asset). Address = the FA metadata object ("Object Asset ID"),
  // checked 2026-11-30 against https://tether.to/en/supported-protocols and against chain (Tether USD, USDt, 6 dp).
  asset({ networkId: 'aptos', symbol: 'USDT', kind: 'aptos-fa', address: '0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b', decimals: 6, onChainSymbol: 'USDt', source: TETHER, sweep: { strategies: ['aptosFeePayer'], minAmount: one(6) } }),
  asset({ networkId: 'aptos', symbol: 'USDC', kind: 'aptos-fa', address: '0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b', decimals: 6, source: CIRCLE, sweep: { strategies: ['aptosFeePayer'], minAmount: one(6) } }),
  nativeAsset('aptos', 'APT', 8, 10n ** 5n, ['aptosFeePayer'], '0x1::aptos_coin::AptosCoin'),
]
