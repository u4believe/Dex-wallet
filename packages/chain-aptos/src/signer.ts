import { ed25519 } from '@noble/curves/ed25519.js'
import { ConfigError, RelayerKey, assertTreasuryAddress, type Dwp1Keyring, type Secret } from '@dex-wallet/core'
import { decodeRawTransaction, feePayerSigningMessage, longAddr, signedFeePayerTx, type RawTransaction } from './tx.js'

/**
 * Security requirement #1 for Aptos. The raw transaction bytes are decoded and
 * checked before either key signs: the sender is the user, the payload is a
 * fungible-asset or APT transfer to the treasury, and the fee payer is the
 * relayer. Both sign the same fee-payer message.
 */

export class SigningRefusedError extends ConfigError {
  constructor(reason: string) {
    super(`Signer refused: ${reason}`)
    this.name = 'SigningRefusedError'
  }
}

/** A fee-payer signer. Implement over a KMS/HSM; the guard runs first. */
export interface AptosMessageSigner {
  readonly address: string
  readonly publicKey: Uint8Array
  signMessage(message: Uint8Array): Promise<Uint8Array>
}

/** A relayer (fee payer) from your own key: "ed25519-priv-0x…" (Petra export) or 32-byte hex. */
export function aptosRelayerFromKey(key: string | Secret<string> | RelayerKey): AptosMessageSigner {
  const k = key instanceof RelayerKey ? key : RelayerKey.fromSecret('aptos', key)
  if (k.family !== 'aptos') throw new ConfigError(`an Aptos relayer needs an aptos key, got a ${k.family} key`)
  return {
    address: k.address,
    publicKey: Uint8Array.from(k.publicKey),
    signMessage: async (m) => k.withKey((x) => ed25519.sign(m, x.privateKey)),
  }
}

export function keyringAptosRelayer(keyring: Dwp1Keyring): AptosMessageSigner {
  const publicKey = keyring.withRelayerKey('aptos', (k) => Uint8Array.from(k.publicKey))
  return {
    address: keyring.relayerAddress('aptos'),
    publicKey,
    signMessage: async (m) => keyring.withRelayerKey('aptos', (k) => ed25519.sign(m, k.privateKey)),
  }
}

export interface AptosSweepPolicy {
  treasury: string
  chainId: number
  /** Registry fungible-asset metadata objects on this network. */
  metadata: readonly string[]
  maxGasAmount?: bigint
  maxGasUnitPrice?: bigint
  maxExpirySeconds?: number
  now?: () => number
}

export class AptosSweepSigner {
  readonly #keyring: Dwp1Keyring
  readonly #relayer: AptosMessageSigner
  readonly treasury: string
  readonly #metadata: ReadonlySet<string>
  readonly #p: Required<Omit<AptosSweepPolicy, 'treasury' | 'metadata'>>

  constructor(keyring: Dwp1Keyring, relayer: AptosMessageSigner, policy: AptosSweepPolicy) {
    this.treasury = assertTreasuryAddress('aptos', policy.treasury)
    if (this.treasury === longAddr(relayer.address)) throw new ConfigError('Treasury must not be the relayer address')
    if (!Number.isInteger(policy.chainId) || policy.chainId < 1 || policy.chainId > 255) throw new ConfigError('Aptos chainId must be 1..255')
    this.#keyring = keyring
    this.#relayer = relayer
    this.#metadata = new Set(policy.metadata.map(longAddr))
    this.#p = {
      chainId: policy.chainId,
      maxGasAmount: policy.maxGasAmount ?? 20_000n,
      maxGasUnitPrice: policy.maxGasUnitPrice ?? 10_000n,
      maxExpirySeconds: policy.maxExpirySeconds ?? 600,
      now: policy.now ?? (() => Date.now()),
    }
  }

  get relayerAddress(): string {
    return longAddr(this.#relayer.address)
  }

  userAddress(userId: string): string {
    const a = longAddr(this.#keyring.deriveAddress(userId, 'aptos'))
    if (a === this.treasury) throw new SigningRefusedError('treasury is this user\'s own deposit address')
    return a
  }

  /** Check, then sign as sender (user) and fee payer (relayer). Returns the BCS SignedTransaction. */
  async sign(userId: string, rawTxn: Uint8Array): Promise<Uint8Array> {
    const user = this.userAddress(userId)
    this.check(decodeRawTransaction(rawTxn), user)
    const msg = feePayerSigningMessage(rawTxn, this.relayerAddress)
    const sender = this.#keyring.withUserKey(userId, 'aptos', (k) => {
      if (longAddr(k.address) !== user) throw new SigningRefusedError('derived key does not match the user address')
      return { pub: Uint8Array.from(k.publicKey), sig: ed25519.sign(msg, k.privateKey) }
    })
    const payer = { pub: this.#relayer.publicKey, sig: await this.#relayer.signMessage(msg) }
    return signedFeePayerTx(rawTxn, sender, this.relayerAddress, payer)
  }

  check(t: RawTransaction, user: string): void {
    if (longAddr(t.sender) !== user) throw new SigningRefusedError('sender is not the user')
    if (t.chainId !== this.#p.chainId) throw new SigningRefusedError(`chain_id ${t.chainId} is not ${this.#p.chainId}`)
    if (t.maxGasAmount > this.#p.maxGasAmount) throw new SigningRefusedError('max_gas_amount above cap')
    if (t.gasUnitPrice > this.#p.maxGasUnitPrice) throw new SigningRefusedError('gas_unit_price above cap')
    if (t.expirationTimestampSecs > BigInt(Math.floor(this.#p.now() / 1000) + this.#p.maxExpirySeconds)) {
      throw new SigningRefusedError('expiration too far in the future')
    }
    const p = t.payload
    if (longAddr(p.to) !== this.treasury) throw new SigningRefusedError('transfer recipient is not the treasury')
    if (p.amount <= 0n) throw new SigningRefusedError('amount must be positive')
    if (p.kind === 'faTransfer' && !this.#metadata.has(longAddr(p.metadata))) throw new SigningRefusedError('fungible asset is not a registry asset')
  }
}
