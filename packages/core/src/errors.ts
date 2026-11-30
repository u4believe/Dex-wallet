/**
 * Typed errors with stable machine-readable codes. Messages and details
 * must never contain secret material; a redaction test enforces this.
 */
export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'MASTER_SECRET_INVALID'
  | 'USER_ID_INVALID'
  | 'ADDRESS_INVALID'
  | 'FINGERPRINT_MISMATCH'
  | 'REGISTRY_INVALID'
  | 'REGISTRY_VERIFICATION_FAILED'
  | 'STRATEGY_UNAVAILABLE'
  | 'INSUFFICIENT_RELAYER_FUNDS'
  | 'NONCE_STALLED'
  | 'INDEXER_ERROR'
  | 'ADAPTER_MISSING'
  | 'RPC_ERROR'
  | 'CHAIN_ID_MISMATCH'
  | 'SWEEP_FAILED'

export class WalletKitError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = new.target.name
  }

  toJSON(): { name: string; code: ErrorCode; message: string } {
    return { name: this.name, code: this.code, message: this.message }
  }
}

export class ConfigError extends WalletKitError {
  constructor(message: string, code: ErrorCode = 'CONFIG_INVALID') {
    super(code, message)
  }
}

export class MasterSecretError extends ConfigError {
  constructor(message: string) {
    super(message, 'MASTER_SECRET_INVALID')
  }
}

export class UserIdError extends ConfigError {
  constructor(message: string) {
    super(message, 'USER_ID_INVALID')
  }
}

export class AddressError extends ConfigError {
  constructor(message: string) {
    super(message, 'ADDRESS_INVALID')
  }
}

export class FingerprintMismatchError extends WalletKitError {
  readonly expected: string
  readonly actual: string
  constructor(expected: string, actual: string) {
    super(
      'FINGERPRINT_MISMATCH',
      `Master secret fingerprint is ${actual}, expected ${expected}. ` +
        'The configured secret is not the one that generated your existing addresses.',
    )
    this.expected = expected
    this.actual = actual
  }
}

export class RegistryError extends WalletKitError {
  constructor(message: string) {
    super('REGISTRY_INVALID', message)
  }
}

export interface RegistryMismatch {
  assetId: string
  field: string
  expected: string
  actual: string
}

export class RegistryVerificationError extends WalletKitError {
  readonly mismatches: readonly RegistryMismatch[]
  constructor(mismatches: RegistryMismatch[]) {
    super(
      'REGISTRY_VERIFICATION_FAILED',
      `Registry does not match chain: ${mismatches
        .map((m) => `${m.assetId}.${m.field} expected ${m.expected}, got ${m.actual}`)
        .join('; ')}`,
    )
    this.mismatches = Object.freeze([...mismatches])
  }
}

export class StrategyUnavailableError extends WalletKitError {
  constructor(message: string) {
    super('STRATEGY_UNAVAILABLE', message)
  }
}

export class InsufficientRelayerFundsError extends WalletKitError {
  constructor(message: string) {
    super('INSUFFICIENT_RELAYER_FUNDS', message)
  }
}

export class NonceStalledError extends WalletKitError {
  constructor(message: string) {
    super('NONCE_STALLED', message)
  }
}

export class IndexerError extends WalletKitError {
  constructor(message: string) {
    super('INDEXER_ERROR', message)
  }
}

/**
 * Transport or node failure. Never carries the RPC URL: provider URLs routinely
 * embed API keys. Endpoints are referred to by index (`rpc[0]`).
 */
export class RpcError extends WalletKitError {
  readonly rpcCode: number | undefined
  readonly retryable: boolean
  constructor(message: string, opts: { rpcCode?: number; retryable?: boolean } = {}) {
    super('RPC_ERROR', message)
    this.rpcCode = opts.rpcCode
    this.retryable = opts.retryable ?? false
  }
}

export class ChainIdMismatchError extends WalletKitError {
  constructor(networkId: string, expected: number, actual: number) {
    super('CHAIN_ID_MISMATCH', `RPC for "${networkId}" reports chainId ${actual}, registry expects ${expected}`)
  }
}

/** A sweep transaction was broadcast and reverted, or never landed. */
export class SweepExecutionError extends WalletKitError {
  readonly txHash: string | undefined
  readonly retryable: boolean
  constructor(message: string, opts: { txHash?: string; retryable?: boolean } = {}) {
    super('SWEEP_FAILED', message)
    this.txHash = opts.txHash
    this.retryable = opts.retryable ?? true
  }
}
