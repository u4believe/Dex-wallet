import type { ChainAdapterFactory } from '@dex-wallet/core'
import { SuiSweeper } from './sweeper.js'
import type { SuiDigestSigner } from './signer.js'
import { suiRelayerFromKey } from './signer.js'
import { SuiReader } from './sweeper.js'

export { SuiReader, SuiSweeper, SuiGraphQL, type SuiSweeperOptions } from './sweeper.js'
export { SuiSweepSigner, SigningRefusedError, keyringSuiRelayer, suiRelayerFromKey, type SuiDigestSigner, type SuiSweepPolicy } from './signer.js'
export { GasCoinPool, type PoolCoin } from './pool.js'
export {
  encodeTransactionData, decodeTransactionData, signingDigest, transactionDigest, serializeSignature, signEd25519,
  parseStructTag, structTagToString, normalizeCoinType, longAddr,
  type TransactionData, type CallArg, type Command, type Argument, type ObjectRef, type StructTag,
} from './tx.js'

const adapter: ChainAdapterFactory = {
  family: 'sui',
  createReader: (network, registry, opts) => new SuiReader(network, registry, opts),
  createSweeper: (o) => new SuiSweeper({
    network: o.network, registry: o.registry, keyring: o.keyring, treasury: o.treasury,
    ...(o.relayer ? { relayer: o.relayer as SuiDigestSigner } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.extra ?? {}),
  }),
  relayerFromKey: (key) => suiRelayerFromKey(key),
}
export const suiAdapter: ChainAdapterFactory = Object.freeze(adapter)
