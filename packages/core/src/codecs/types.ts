export type Family = 'evm' | 'tron' | 'solana' | 'sui' | 'aptos'
export type Curve = 'secp256k1' | 'ed25519'

export type AddressValidation = { ok: true; address: string } | { ok: false; reason: string }

export interface ValidateOptions {
  /** EVM: reject all-lowercase / all-uppercase input (no EIP-55 checksum to verify). */
  requireChecksum?: boolean
  /** Solana: accept off-curve addresses (PDAs, e.g. a Squads vault). Never for derived addresses. */
  allowOffCurve?: boolean
}

/**
 * Everything that touches address bytes for one family. Core holds these in a
 * map keyed by family and never switches on the family name.
 */
export interface AddressCodec {
  readonly family: Family
  readonly curve: Curve
  /** SLIP-0044 coin type used in DWP-1 paths. */
  readonly coinType: number
  /** secp256k1 codecs accept a 33- or 65-byte public key; ed25519 codecs a 32-byte one. */
  publicKeyToAddress(publicKey: Uint8Array): string
  /** Returns the canonical form on success. Real checks, not a regex. */
  validateAddress(address: string, opts?: ValidateOptions): AddressValidation
}
