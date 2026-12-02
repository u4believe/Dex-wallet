import { ed25519 } from '@noble/curves/ed25519.js'
import { ConfigError, RelayerKey, assertTreasuryAddress, type Dwp1Keyring, type Secret } from '@dex-wallet/core'
import { PROGRAM, TOKEN_PROGRAMS, associatedTokenAddress, decodeV0, readU32le, readU64le, type DecodedMessage } from './message.js'

/**
 * Security requirement #1 for Solana: before either key signs, the exact
 * message bytes are decoded and every instruction is checked against a small
 * allowlist. Funds can only move to the treasury (or its ATA); rent can only go
 * back to the relayer; the relayer is always the fee payer.
 */

export class SigningRefusedError extends ConfigError {
  constructor(reason: string) {
    super(`Signer refused: ${reason}`)
    this.name = 'SigningRefusedError'
  }
}

/** A relayer signer over raw message bytes. Implement over a KMS/HSM; the guard runs first. */
export interface Ed25519MessageSigner {
  readonly address: string
  signMessage(message: Uint8Array): Promise<Uint8Array>
}

/** A relayer (fee payer) from your own key: a Phantom base58 export or a solana-keygen JSON array. */
export function solanaRelayerFromKey(key: string | Secret<string> | RelayerKey): Ed25519MessageSigner {
  const k = key instanceof RelayerKey ? key : RelayerKey.fromSecret('solana', key)
  if (k.family !== 'solana') throw new ConfigError(`a Solana relayer needs a solana key, got a ${k.family} key`)
  return { address: k.address, signMessage: async (m) => k.withKey((x) => ed25519.sign(m, x.privateKey)) }
}

export function keyringSolanaRelayer(keyring: Dwp1Keyring): Ed25519MessageSigner {
  return {
    address: keyring.relayerAddress('solana'),
    signMessage: async (m) => keyring.withRelayerKey('solana', (k) => ed25519.sign(m, k.privateKey)),
  }
}

export interface SolanaSweepPolicy {
  treasury: string
  /** Registry mints → owning token program (Token or Token-2022), read from chain. */
  mints: ReadonlyMap<string, string>
  maxComputeUnits?: number
  maxComputeUnitPriceMicroLamports?: bigint
}

export class SolanaSweepSigner {
  readonly #keyring: Dwp1Keyring
  readonly #relayer: Ed25519MessageSigner
  readonly treasury: string
  readonly #mints: ReadonlyMap<string, string>
  readonly #maxUnits: number
  readonly #maxPrice: bigint

  constructor(keyring: Dwp1Keyring, relayer: Ed25519MessageSigner, policy: SolanaSweepPolicy) {
    this.treasury = assertTreasuryAddress('solana', policy.treasury)
    if (this.treasury === relayer.address) throw new ConfigError('Treasury must not be the relayer address')
    for (const p of policy.mints.values()) if (!TOKEN_PROGRAMS.has(p)) throw new ConfigError('mint owner is not a token program')
    this.#keyring = keyring
    this.#relayer = relayer
    this.#mints = new Map(policy.mints)
    this.#maxUnits = policy.maxComputeUnits ?? 400_000
    this.#maxPrice = policy.maxComputeUnitPriceMicroLamports ?? 2_000_000n
  }

  get relayerAddress(): string {
    return this.#relayer.address
  }

  userAddress(userId: string): string {
    const a = this.#keyring.deriveAddress(userId, 'solana')
    if (a === this.treasury) throw new SigningRefusedError('treasury is this user\'s own deposit address')
    return a
  }

  /** Check, then sign with the relayer (fee payer) and the user. Returns signatures in account order. */
  async sign(userId: string, message: Uint8Array): Promise<Uint8Array[]> {
    const user = this.userAddress(userId)
    const m = decodeV0(message)
    this.check(m, user)
    const relayerSig = await this.#relayer.signMessage(message)
    const userSig = this.#keyring.withUserKey(userId, 'solana', (k) => {
      if (k.address !== user) throw new SigningRefusedError('derived key does not match the user address')
      return ed25519.sign(message, k.privateKey)
    })
    return [relayerSig, userSig]
  }

  /** Public for tests: throws SigningRefusedError on anything outside the allowlist. */
  check(m: DecodedMessage, user: string): void {
    const relayer = this.#relayer.address
    if (m.accountKeys[0] !== relayer) throw new SigningRefusedError('fee payer is not the relayer')
    if (m.numRequiredSignatures !== 2 || m.accountKeys[1] !== user) {
      throw new SigningRefusedError('signers must be exactly [relayer, user]')
    }
    if (m.instructions.length === 0) throw new SigningRefusedError('empty transaction')
    const treasuryAta = (mint: string) => associatedTokenAddress(this.treasury, mint, this.#mints.get(mint)!)

    for (const ins of m.instructions) {
      const a = ins.accounts
      const d = ins.data
      if (ins.programId === PROGRAM.computeBudget) {
        if (d[0] === 2 && d.length === 5) {
          if (readU32le(d, 1) > this.#maxUnits) throw new SigningRefusedError('compute unit limit above cap')
        } else if (d[0] === 3 && d.length === 9) {
          if (readU64le(d, 1) > this.#maxPrice) throw new SigningRefusedError('compute unit price above cap')
        } else throw new SigningRefusedError('compute budget instruction not allowlisted')
        continue
      }
      if (ins.programId === PROGRAM.system) {
        if (d.length !== 12 || readU32le(d, 0) !== 2) throw new SigningRefusedError('only system transfer is allowlisted')
        if (a[0] !== user) throw new SigningRefusedError('system transfer source is not the user')
        if (a[1] !== this.treasury) throw new SigningRefusedError('system transfer destination is not the treasury')
        continue
      }
      if (ins.programId === PROGRAM.ata) {
        if (d.length !== 1 || d[0] !== 1) throw new SigningRefusedError('only ATA createIdempotent is allowlisted')
        const [payer, ata, owner, mint, system, tokenProgram] = a
        if (payer !== relayer) throw new SigningRefusedError('ATA rent payer is not the relayer')
        if (owner !== this.treasury) throw new SigningRefusedError('ATA owner is not the treasury')
        if (!mint || !this.#mints.has(mint)) throw new SigningRefusedError('ATA mint is not a registry mint')
        if (tokenProgram !== this.#mints.get(mint) || system !== PROGRAM.system) throw new SigningRefusedError('ATA program accounts are wrong')
        if (ata !== treasuryAta(mint)) throw new SigningRefusedError('ATA address does not derive from the treasury')
        continue
      }
      if (TOKEN_PROGRAMS.has(ins.programId)) {
        if (d[0] === 12 && d.length === 10) {
          const [, mint, dest, authority] = a
          if (!mint || this.#mints.get(mint) !== ins.programId) throw new SigningRefusedError('transfer mint is not a registry mint for this program')
          if (authority !== user) throw new SigningRefusedError('transfer authority is not the user')
          if (dest !== treasuryAta(mint)) throw new SigningRefusedError('token transfer destination is not the treasury ATA')
          continue
        }
        if (d[0] === 9 && d.length === 1) {
          const [, dest, authority] = a
          if (authority !== user) throw new SigningRefusedError('close authority is not the user')
          if (dest !== relayer) throw new SigningRefusedError('reclaimed rent must go to the relayer')
          continue
        }
        throw new SigningRefusedError('token instruction not allowlisted')
      }
      throw new SigningRefusedError(`program ${ins.programId} is not allowlisted`)
    }
  }
}
