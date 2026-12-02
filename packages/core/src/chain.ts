import type { Family } from './codecs/types.js'
import type { Registry } from './registry/registry.js'
import type { Asset, Network } from './registry/types.js'
import type { OnChainAssetMetadata, RegistryReader } from './registry/verify.js'
import type { Dwp1Keyring } from './dwp1.js'
import type { Secret } from './secret.js'
import type { SweeperAdapter } from './sweep.js'

/**
 * Chain-facing types shared by every adapter. Types only: core does no I/O.
 * All amounts are bigint base units.
 */

export interface BlockRef {
  number: bigint
  hash: string
}

export interface Balance {
  networkId: string
  assetId: string
  address: string
  amount: bigint
  decimals: number
  /** The finality block the balance was read at. */
  block: BlockRef
}

export interface RawTransfer {
  networkId: string
  assetId: string
  from: string
  to: string
  amount: bigint
  txHash: string
  eventIndex: number
  blockNumber: bigint
  blockHash?: string
  timestamp?: number
}

export interface ScanTransfersParams {
  addresses: readonly string[]
  /** Registry asset ids. Omitted = every enabled asset on the network that has per-transfer coverage. */
  assetIds?: readonly string[]
  /** Opaque cursor from a previous call. Takes precedence over fromBlock. */
  sinceCursor?: string
  fromBlock?: bigint
  /** Clamped to the finality block. */
  toBlock?: bigint
  /** Soft cap on transfers returned; scanning stops at the next block boundary. */
  limit?: number
}

export interface ScanTransfersResult {
  transfers: RawTransfer[]
  /** Resume point. Always present, so a poller can hand it straight back. */
  nextCursor: string
  /** Last block fully scanned. */
  scannedTo: bigint
  /** True when the scan reached the finality block (or the requested toBlock). */
  reachedHead: boolean
  /**
   * Requested or enabled assets this mode cannot see per-transfer (EVM natives
   * in RPC-only mode: contract-originated native transfers emit no logs).
   * Stated explicitly rather than returning a silently incomplete list.
   */
  notCovered: string[]
}

/** A transfer INTO the treasury, as reconcile sees it on chain. */
export interface InboundTransfer {
  networkId: string
  assetId: string
  from: string
  amount: bigint
  txHash: string
  blockNumber: bigint
}

export interface ScanInboundParams {
  treasury: string
  /** Only transfers sent by these addresses (the derived deposit addresses of the candidate users). */
  senders: readonly string[]
  fromBlock: bigint
  toBlock?: bigint
  assetIds?: readonly string[]
}

export interface ChainReader extends RegistryReader {
  readonly network: Network
  getFinalizedBlock(): Promise<BlockRef>
  getBalances(addresses: readonly string[], opts?: { assetIds?: readonly string[] }): Promise<Balance[]>
  scanTransfers(p: ScanTransfersParams): Promise<ScanTransfersResult>
  readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata>
  /** Optional: transfers into the treasury from given senders, including native ones where the chain allows. */
  scanInbound?(p: ScanInboundParams): Promise<{ transfers: InboundTransfer[]; notCovered: string[]; scannedTo: bigint }>
  /** Optional: re-read one transfer by tx hash and event index (webhook hints are never trusted). */
  verifyTransfer?(txHash: string, eventIndex: number, hint?: { to: string; assetId: string }): Promise<VerifiedTransfer | undefined>
}

export interface ChainReaderOptions {
  /** Injected for tests and for runtimes without a global fetch. */
  fetch?: typeof fetch
  timeoutMs?: number
}

/** What createWalletKit hands a chain package to build a sweeper. */
export interface SweeperFactoryOptions {
  network: Network
  registry: Registry
  keyring: Dwp1Keyring
  /** Canonical treasury for this family. */
  treasury: string
  /** A family-specific relayer signer (KMS-backed), or undefined for the keyring relayer. */
  relayer?: unknown
  fetch?: typeof fetch
  /** Family-specific pass-through options (e.g. receiptPollMs, poolSize). */
  extra?: Record<string, unknown>
}

/** One per family package. The SDK looks these up from a map, never a switch. */
export interface ChainAdapterFactory {
  readonly family: Family
  createReader(network: Network, registry: Registry, opts?: ChainReaderOptions): ChainReader
  createSweeper(o: SweeperFactoryOptions): SweeperAdapter
  /** Build this family's relayer signer from a developer-supplied private key (see RelayerKey for formats). */
  relayerFromKey?(key: string | Secret<string>): RelayerSigner
}

/** The part every family's relayer signer shares. Each chain package defines the signing methods. */
export interface RelayerSigner {
  readonly address: string
}

// ---------------------------------------------------------------------------
// Indexers and webhooks (spec: "Deposit detection")
// ---------------------------------------------------------------------------

export interface WebhookRequest {
  headers: Record<string, string>
  /** The raw request body. Signatures are verified over these exact bytes, BEFORE any parsing. */
  rawBody: Uint8Array
}

/** Thrown when a webhook's signature does not verify. Map it to HTTP 401 and process nothing. */
export class WebhookSignatureError extends Error {
  readonly status = 401
  constructor(message = 'webhook signature does not verify') {
    super(message)
    this.name = 'WebhookSignatureError'
  }
}

export interface IndexerAdapter {
  readonly networkId: string
  /** Inbound transfers to `addresses`. `fromBlock` bounds a fresh scan; `sinceCursor` resumes one. */
  getIncoming?(p: { addresses: string[]; assetIds?: string[]; sinceCursor?: string; fromBlock?: bigint; limit?: number }): Promise<{ transfers: RawTransfer[]; nextCursor?: string }>
  subscribe?(p: { addresses: string[]; onTransfer: (t: RawTransfer) => void; onError: (e: Error) => void }): Promise<() => void>
  /** MUST verify the provider signature over `rawBody` before parsing; throw WebhookSignatureError otherwise. */
  parseWebhook?(req: WebhookRequest): Promise<RawTransfer[]>
}

export type DepositId = string // `${networkId}:${txHash}:${eventIndex}`

export interface DepositEvent {
  depositId: DepositId
  userId: string
  address: string
  networkId: string
  assetId: string
  /** From chain, never from the webhook body. Base units. */
  amount: bigint
  decimals: number
  from: string
  txHash: string
  blockNumber: bigint
  status: 'pending' | 'confirmed' | 'dropped'
  schemeId: 'DWP-1'
  observedAt: string
}

/** A single transfer re-read from chain, for webhook re-verification. */
export interface VerifiedTransfer {
  transfer: RawTransfer
  /** At or below the finality gate. Only finalized transfers are ever credited. */
  finalized: boolean
}
