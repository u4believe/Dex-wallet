import type { WalletKitError } from './errors.js'
import type { SweepStrategy } from './registry/types.js'

export type SkipReason =
  | 'dust' | 'below-profit-threshold' | 'rate-limited' | 'zero-balance' | 'awaiting-finality' | 'awaiting-resources'
  /** The relayer spend circuit breaker is open, or the relayer is at critical balance. */
  | 'circuit-open'
  /** Sweeping is switched off for this network, or no treasury is configured: deposits stay at the user's address. */
  | 'sweeping-off'

/**
 * One transaction a sweep would broadcast. Carries no transaction signature; for
 * 3009/2612/7702 the calldata embeds the user's typed-data authorisation, which
 * can only ever move funds to the treasury.
 */
export interface EvmPlannedTx {
  family: 'evm'
  role: 'relayer' | 'user'
  purpose: 'drip' | 'sweep'
  type: 2 | 4
  from: string
  to: string
  value: bigint
  data: string
  gasLimit: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  /** Type-4 only: the tx installs the delegate on the user account. */
  installsDelegation?: boolean
}

/** A Solana transaction: one message, relayer as fee payer, user co-signing. */
export interface SolanaPlannedTx {
  family: 'solana'
  feePayer: string
  signers: string[]
  /** Program + instruction name, in order, e.g. "ata:createIdempotent". */
  instructions: string[]
  computeUnitLimit: number
  computeUnitPriceMicroLamports: bigint
  /** Upper bound on the fee: 5000 lamports per signature plus the priority fee. */
  maxFeeLamports: bigint
}

/** One Tron transaction (Tron allows exactly one contract per transaction). */
export interface TronPlannedTx {
  family: 'tron'
  role: 'relayer' | 'user'
  purpose: 'activate' | 'delegate' | 'drip' | 'sweep' | 'undelegate'
  contractType: string
  owner: string
  to?: string
  /** Sun: TRX amount, or the staked TRX backing a delegation. 0 on a planned undelegation = "whatever is delegated at execution time". */
  value?: bigint
  resource?: 'ENERGY' | 'BANDWIDTH'
  feeLimit?: bigint
}

/** An Aptos fee-payer transaction: user is sender, relayer pays. */
export interface AptosPlannedTx {
  family: 'aptos'
  sender: string
  feePayer: string
  function: string
  maxGasAmount: bigint
  gasUnitPrice: bigint
}

/** A Sui sponsored transaction: user is sender, relayer supplies gas. */
export interface SuiPlannedTx {
  family: 'sui'
  sender: string
  gasOwner: string
  /** Command names in order, e.g. "MergeCoins", "TransferObjects". */
  commands: string[]
  /** Coin objects consumed (user side). */
  inputCoins: number
  gasBudget: bigint
  gasPrice: bigint
}

export type PlannedTx = EvmPlannedTx | SolanaPlannedTx | TronPlannedTx | AptosPlannedTx | SuiPlannedTx

export interface SweepPlan {
  userId: string
  networkId: string
  assetId: string
  strategy: SweepStrategy
  /** The user's derived deposit address. */
  from: string
  /** Always the configured treasury. */
  to: string
  /** What will leave the user address. */
  amount: bigint
  /** What the treasury should receive (less than `amount` only for native, net of fee). */
  expectedArrival: bigint
  txs: PlannedTx[]
  /** Upper bound on what the relayer spends (gas, L1 fee, drip value), in native base units. */
  maxRelayerCostNative: bigint
  /** Upper bound on the fee taken from the user's own native balance (native self-send). */
  maxUserFeeNative: bigint
  /** Present when the plan is to do nothing. */
  skip?: SkipReason
}

export interface SweepResult {
  userId: string
  assetId: string
  strategy: SweepStrategy
  /** Left the user address. */
  amountSwept: bigint
  /** Landed at treasury, measured from receipts. */
  amountArrived: bigint
  /** What the relayer spent: gas, L1 data fee and any drip value. */
  gasCostNative: bigint
  /** Fee paid from the user's own native balance (native self-send). */
  feePaidByUser: bigint
  /** Solana: rent recovered by closing the user's token account, credited to the relayer. */
  rentReclaimedNative?: bigint
  /** In broadcast order (drips, delegations, the sweep, undelegations). */
  txHashes: string[]
  /** The transaction that moved the funds to the treasury: the credit key, and what reconcile finds on chain. */
  sweepTxHash: string
  blockNumber: bigint
  finalized: boolean
}

export type SweepOutcome =
  | { status: 'swept'; userId: string; assetId: string; result: SweepResult }
  | { status: 'skipped'; userId: string; assetId: string; reason: SkipReason; plan?: SweepPlan }
  | { status: 'planned'; userId: string; assetId: string; plan: SweepPlan }
  | { status: 'failed'; userId: string; assetId: string; error: WalletKitError; retryable: boolean }

import type { SweepStrategy as _S } from './registry/types.js'
import type { ChainReader } from './chain.js'
import type { Network } from './registry/types.js'

/**
 * Runs after a sweep is planned and before anything is signed. Returning a
 * reason skips the sweep. This is where spend caps, rate limits and the
 * economic gate live, so a plan is computed once and checked once.
 */
export type SweepGuard = (plan: SweepPlan) => SkipReason | undefined | Promise<SkipReason | undefined>

export interface SweepOptions {
  dryRun?: boolean
  strategy?: _S
  guard?: SweepGuard
}

/** What every chain sweeper offers the orchestrator. Looked up by network, never switched on family. */
export interface SweeperAdapter {
  readonly network: Network
  readonly reader: ChainReader
  readonly relayerAddress: string
  readonly treasuryAddress: string
  sweep(userId: string, assetId: string, opts?: SweepOptions): Promise<SweepOutcome>
  waitForFinality(result: SweepResult): Promise<SweepResult>
  /** The relayer's native gas balance, base units. */
  relayerBalance(): Promise<bigint>
}

/** One credit, keyed for the developer's idempotent ledger write. */
export interface CreditEvent {
  /** Primary key for the credits table: the sweep's final transaction hash. */
  creditId: string
  userId: string
  networkId: string
  assetId: string
  /** Base units that arrived at the treasury. Never a float. */
  amount: bigint
  decimals: number
  /** How this credit was found: a live sweep, or recovered by reconcile after a crash. */
  source: 'sweep' | 'reconcile'
  result?: SweepResult
}

/** Optional price feed for the economic gate. Decimal strings, never floats. */
export interface PriceSource {
  /** USD price of one whole unit of `assetId`, e.g. "1.0001", or undefined if unknown. */
  usdPrice(assetId: string): Promise<string | undefined>
}
