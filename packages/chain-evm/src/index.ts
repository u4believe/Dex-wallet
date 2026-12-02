import type { ChainAdapterFactory } from '@dex-wallet/core'
import { EvmSweeper } from './sweeper.js'
import type { DigestSigner } from './signer.js'
import { evmRelayerFromKey } from './signer.js'
import { EvmReader } from './reader.js'

export { EvmReader, type EvmReaderOptions } from './reader.js'
export { RpcTransport, type RpcTransportOptions, type RpcCall, toHex, fromHex } from '@dex-wallet/jsonrpc'
export { TRANSFER_TOPIC, selector, eventTopic } from './abi.js'
export { EvmSweeper, NATIVE_TOKEN_ADDRESS, type EvmSweeperOptions } from './sweeper.js'
export { InMemoryNonceStore, type NonceStore } from './nonce.js'
export { SweepSigner, SigningRefusedError, keyringRelayer, evmRelayerFromKey, signDigestWithKey, type DigestSigner, type SweepPolicy, type UserSigningRequest } from './signer.js'
export {
  SWEEPER_ADDRESS, SWEEP_DELEGATE_ADDRESS, CREATE2_FACTORY, create2Address, deploymentTx, delegationCode,
  encodeTransfer, encodeTransferWithAuthorization, encodePullWithPermit, encodeDelegateSweep,
} from './calldata.js'
export * from './tx.js'

const adapter: ChainAdapterFactory = {
  family: 'evm',
  createReader: (network, registry, opts) => new EvmReader(network, registry, opts),
  createSweeper: (o) => new EvmSweeper({
    network: o.network, registry: o.registry, keyring: o.keyring, treasury: o.treasury,
    ...(o.relayer ? { relayer: o.relayer as DigestSigner } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.extra ?? {}),
  }),
  relayerFromKey: (key) => evmRelayerFromKey(key),
}
export const evmAdapter: ChainAdapterFactory = Object.freeze(adapter)
