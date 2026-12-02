# @dex-wallet/chain-solana

## 0.2.0

### Minor Changes

- 0d2685f: Custom relayers: use your own relayer key, or a KMS/HSM signer, per chain family instead of the one derived from the master secret.

  - `relayer: { evm: { key }, tron: 'master', … }` in `createWalletKit`. Keys are accepted in each wallet's usual export format (MetaMask/TronLink hex, Phantom base58 or a solana-keygen array, `suiprivkey1…`, `ed25519-priv-0x…`). Signer objects are checked when the kit is created.
  - `RelayerKey` (core) and `evmRelayerFromKey`, `tronRelayerFromKey`, `solanaRelayerFromKey`, `suiRelayerFromKey`, `aptosRelayerFromKey` in the chain packages.
  - The treasury-is-not-the-relayer check now covers custom relayers.
  - CLI: `dex-wallet relayers` prints every family's relayer address offline; `DEX_WALLET_RELAYER_<FAMILY>` (or `_FD`) supplies your own key. Relayer keys are refused in the config file.
  - Signer service: `RELAYER_KEY_<FAMILY>` (or `_FD`).

### Patch Changes

- Updated dependencies [0d2685f]
  - @dex-wallet/core@0.2.0
  - @dex-wallet/jsonrpc@0.1.1

## 0.1.0

### Minor Changes

- 056cd34: Initial public release of the developer-controlled multi-chain wallet SDK (DWP-1 derivation,
  chain adapters for EVM, Solana, Tron, Sui and Aptos, orchestration, indexers, signer service, CLI).

### Patch Changes

- Updated dependencies [056cd34]
  - @dex-wallet/core@0.1.0
  - @dex-wallet/jsonrpc@0.1.0
