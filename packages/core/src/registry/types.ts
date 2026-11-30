import type { Family } from '../codecs/types.js'

export type SweepStrategy =
  // EVM, in resolver order
  | 'eip3009'
  | 'eip2612'
  | 'eip7702'
  | 'gasDrip'
  // native assets on any family: send balance minus fee
  | 'nativeSelfSend'
  // Tron
  | 'tronEnergyDelegation'
  | 'tronDrip'
  // sponsorship-native families
  | 'solanaFeePayer'
  | 'suiSponsored'
  | 'aptosFeePayer'

export type Finality =
  | { mode: 'tag'; tag: 'finalized' | 'safe' }
  | { mode: 'confirmations'; blocks: number }
  | { mode: 'commitment'; commitment: 'finalized' }
  | { mode: 'checkpoint' }
  | { mode: 'committed' }

export interface Network {
  id: string
  family: Family
  /** EVM only. */
  chainId?: number
  nativeAssetId: string
  /** Failover order. Developer-supplied; the built-in registry ships none. */
  rpc: readonly string[]
  explorer?: string
  finality: Finality
  enabled: boolean
  /**
   * Non-EVM chain identity, asserted against the RPC before any read is trusted:
   * Solana genesis hash, Sui chain identifier, Aptos chain id.
   */
  chainIdentity?: string
  /** EVM-only capability flags. Data, so a new network never needs a code change. */
  evm?: EvmFeatures
}

export interface EvmFeatures {
  /** EIP-7702 delegation is live (post-Pectra). */
  eip7702?: boolean
  /** OP-stack: an L1 data fee is charged on top of L2 gas (GasPriceOracle predeploy). */
  opStackL1Fee?: boolean
}

export type AssetKind = 'native' | 'erc20' | 'trc20' | 'spl' | 'sui-coin' | 'aptos-fa'
export type Issuance = 'native' | 'bridged' | 'omnichain'

/** Where an address came from, and when a human last checked it against the issuer. */
export interface AssetSource {
  kind: 'issuer-docs' | 'explorer' | 'unconfirmed' | 'protocol'
  reference?: string
  /** ISO date the issuer cross-check script was last run by a human. */
  checkedAt?: string
}

export interface Asset {
  /** `<network>:<symbol>`. Stable forever once published. */
  id: string
  symbol: string
  networkId: string
  kind: AssetKind
  /** Contract, mint, coin type or FA metadata object. Absent for EVM/Tron/Solana natives. */
  address?: string
  decimals: number
  issuance: Issuance
  sweep: { strategies: readonly SweepStrategy[]; minAmount: bigint }
  enabled: boolean
  source: AssetSource
  /** Adapter-boundary notes that must be honoured (e.g. Arc's 18 vs 6 decimals). */
  notes?: string
  /** The issuer's on-chain symbol when it differs from the registry symbol (e.g. "USDt"). Used by verifyRegistry. */
  onChainSymbol?: string
}
