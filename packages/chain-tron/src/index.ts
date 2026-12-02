import type { ChainAdapterFactory } from '@dex-wallet/core'
import { TronSweeper } from './sweeper.js'
import type { TronTxSigner } from './signer.js'
import { tronRelayerFromKey } from './signer.js'
import { TronReader } from './reader.js'

export { TronReader, type TronReaderOptions } from './reader.js'
export { TronSweeper, type TronSweeperOptions } from './sweeper.js'
export { TronSweepSigner, SigningRefusedError, keyringTronRelayer, tronRelayerFromKey, type TronTxSigner, type TronSweepPolicy } from './signer.js'
export {
  encodeRawData, decodeRawData, txId, signTxId, signedTxHex, refFromBlock, encodeTrc20Transfer, addr21, fromAddr21, hexAddr,
  CONTRACT, RESOURCE, type TronContract, type RawData, type RefBlock,
} from './tx.js'

const adapter: ChainAdapterFactory = {
  family: 'tron',
  createReader: (network, registry, opts) => new TronReader(network, registry, opts),
  createSweeper: (o) => new TronSweeper({
    network: o.network, registry: o.registry, keyring: o.keyring, treasury: o.treasury,
    ...(o.relayer ? { relayer: o.relayer as TronTxSigner } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.extra ?? {}),
  }),
  relayerFromKey: (key) => tronRelayerFromKey(key),
}
export const tronAdapter: ChainAdapterFactory = Object.freeze(adapter)
