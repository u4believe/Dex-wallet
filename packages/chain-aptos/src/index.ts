import type { ChainAdapterFactory } from '@dex-wallet/core'
import { AptosSweeper } from './sweeper.js'
import type { AptosMessageSigner } from './signer.js'
import { aptosRelayerFromKey } from './signer.js'
import { AptosReader } from './sweeper.js'

export { AptosReader, AptosSweeper, type AptosSweeperOptions } from './sweeper.js'
export { AptosSweepSigner, SigningRefusedError, keyringAptosRelayer, aptosRelayerFromKey, type AptosMessageSigner, type AptosSweepPolicy } from './signer.js'
export {
  encodeRawTransaction, decodeRawTransaction, feePayerSigningMessage, signedFeePayerTx, txHash, primaryStoreAddress,
  APT_METADATA, FRAMEWORK, type RawTransaction, type SweepPayload,
} from './tx.js'

const adapter: ChainAdapterFactory = {
  family: 'aptos',
  createReader: (network, registry, opts) => new AptosReader(network, registry, opts),
  createSweeper: (o) => new AptosSweeper({
    network: o.network, registry: o.registry, keyring: o.keyring, treasury: o.treasury,
    ...(o.relayer ? { relayer: o.relayer as AptosMessageSigner } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.extra ?? {}),
  }),
  relayerFromKey: (key) => aptosRelayerFromKey(key),
}
export const aptosAdapter: ChainAdapterFactory = Object.freeze(adapter)
