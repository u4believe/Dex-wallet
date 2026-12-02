import type { ChainAdapterFactory } from '@dex-wallet/core'
import { SolanaSweeper } from './sweeper.js'
import type { Ed25519MessageSigner } from './signer.js'
import { solanaRelayerFromKey } from './signer.js'
import { SolanaReader } from './reader.js'

export { SolanaReader, type SolanaReaderOptions, type TokenAccount } from './reader.js'
export { SolanaSweeper, type SolanaSweeperOptions } from './sweeper.js'
export { SolanaSweepSigner, SigningRefusedError, keyringSolanaRelayer, solanaRelayerFromKey, type Ed25519MessageSigner, type SolanaSweepPolicy } from './signer.js'
export {
  PROGRAM, TOKEN_PROGRAMS, associatedTokenAddress, findProgramAddress, createProgramAddress,
  compileV0, decodeV0, serializeTransaction, compactU16, describeInstruction, ix,
  type Instruction, type AccountMeta, type DecodedMessage, type DecodedInstruction,
} from './message.js'

const adapter: ChainAdapterFactory = {
  family: 'solana',
  createReader: (network, registry, opts) => new SolanaReader(network, registry, opts),
  createSweeper: (o) => new SolanaSweeper({
    network: o.network, registry: o.registry, keyring: o.keyring, treasury: o.treasury,
    ...(o.relayer ? { relayer: o.relayer as Ed25519MessageSigner } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.extra ?? {}),
  }),
  relayerFromKey: (key) => solanaRelayerFromKey(key),
}
export const solanaAdapter: ChainAdapterFactory = Object.freeze(adapter)
