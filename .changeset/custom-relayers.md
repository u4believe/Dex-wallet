---
"@dex-wallet/core": minor
"@dex-wallet/sdk": minor
"@dex-wallet/chain-evm": minor
"@dex-wallet/chain-tron": minor
"@dex-wallet/chain-solana": minor
"@dex-wallet/chain-sui": minor
"@dex-wallet/chain-aptos": minor
"@dex-wallet/cli": minor
"@dex-wallet/signer-service": minor
---

Custom relayers: use your own relayer key, or a KMS/HSM signer, per chain family instead of the one derived from the master secret.

- `relayer: { evm: { key }, tron: 'master', … }` in `createWalletKit`. Keys are accepted in each wallet's usual export format (MetaMask/TronLink hex, Phantom base58 or a solana-keygen array, `suiprivkey1…`, `ed25519-priv-0x…`). Signer objects are checked when the kit is created.
- `RelayerKey` (core) and `evmRelayerFromKey`, `tronRelayerFromKey`, `solanaRelayerFromKey`, `suiRelayerFromKey`, `aptosRelayerFromKey` in the chain packages.
- The treasury-is-not-the-relayer check now covers custom relayers.
- CLI: `dex-wallet relayers` prints every family's relayer address offline; `DEX_WALLET_RELAYER_<FAMILY>` (or `_FD`) supplies your own key. Relayer keys are refused in the config file.
- Signer service: `RELAYER_KEY_<FAMILY>` (or `_FD`).
