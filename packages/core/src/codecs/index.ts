import { evmCodec } from './evm.js'
import { tronCodec } from './tron.js'
import { aptosCodec, solanaCodec, suiCodec } from './ed25519-family.js'
import type { AddressCodec, AddressValidation, Family, ValidateOptions } from './types.js'
import { AddressError, ConfigError } from '../errors.js'

export * from './types.js'
export { evmCodec, toChecksumAddress } from './evm.js'
export { tronCodec } from './tron.js'
export { solanaCodec, suiCodec, aptosCodec, isOnEd25519Curve } from './ed25519-family.js'

/** Built-in codecs. New families register here via `registerCodec`, never via a switch. */
const codecs = new Map<Family, AddressCodec>(
  [evmCodec, tronCodec, solanaCodec, suiCodec, aptosCodec].map((c) => [c.family, c]),
)

export const FAMILIES: readonly Family[] = Object.freeze([...codecs.keys()])

export function getCodec(family: Family): AddressCodec {
  const codec = codecs.get(family)
  if (!codec) throw new ConfigError(`No address codec registered for family "${family}"`, 'ADAPTER_MISSING')
  return codec
}

export function listCodecs(): AddressCodec[] {
  return [...codecs.values()]
}

/** For out-of-tree family packages (Bitcoin, TON, ...). Refuses to replace a built-in. */
export function registerCodec(codec: AddressCodec): void {
  if (codecs.has(codec.family)) throw new ConfigError(`Codec for family "${codec.family}" already registered`)
  codecs.set(codec.family, Object.freeze(codec))
}

export function validateAddress(family: Family, address: string, opts?: ValidateOptions): AddressValidation {
  return getCodec(family).validateAddress(address, opts)
}

/**
 * Treasury rules from the security section: EVM must be EIP-55 checksummed
 * (all-lowercase rejected); Solana may be off-curve because a Squads vault is a PDA.
 * Returns the canonical form or throws.
 */
export function assertTreasuryAddress(family: Family, address: string): string {
  const res = getCodec(family).validateAddress(address, { requireChecksum: true, allowOffCurve: true })
  if (!res.ok) throw new AddressError(`Invalid ${family} treasury address: ${res.reason}`)
  return res.address
}
