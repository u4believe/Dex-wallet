# Relayers: who pays the gas

A relayer pays every fee of a sweep, so user addresses never need native coin. There is one relayer per chain family (EVM, Tron, Solana, Sui, Aptos); all EVM networks share the EVM relayer, but each network needs its own native coin.

## Default: derived from the master secret

With no `relayer` option, each family's relayer is derived from the master secret at `m/44'/coin'/account'/0'`, an index no user address can reach. If the master secret is a raw private key (a MetaMask export), that key's own address is the EVM relayer.

## Your own relayer key, per family

```ts
const kit = await createWalletKit({
  masterSecret,
  treasury: { evm: '0xSafe…', tron: 'T…', aptos: '0x…' },
  relayer: {
    evm:   { key: process.env.RELAYER_KEY_EVM! },    // your own key
    tron:  { key: process.env.RELAYER_KEY_TRON! },
    aptos: 'master',                                // or leave it out: derived from the master secret
  },
  networks,
})
```

Accepted key formats:

| Family | Format | Typical source |
| --- | --- | --- |
| EVM | 32-byte hex, with or without `0x` | MetaMask "Show private key" |
| Tron | 32-byte hex | TronLink export. A MetaMask key works too (same curve) |
| Solana | base58 64-byte secret key, or a JSON array of 64 numbers | Phantom export, `solana-keygen` keypair file |
| Sui | `suiprivkey1…` (Ed25519) or 32-byte hex | Sui wallet export, `sui keytool export` |
| Aptos | `ed25519-priv-0x…` or 32-byte hex | Petra export |

- Wrap the value in `new Secret(…)` if you want it redacted from every log and serialisation path. Error messages never contain it.
- Secp256k1 and Secp256r1 Sui keys are refused: the SDK's Sui relayer is Ed25519.
- The relayer must not be the treasury. This is checked at startup against the relayer actually in use.

## A signer object (KMS, HSM)

Instead of `{ key }`, pass an object that signs without exposing the key. Each chain package exports the interface it needs:

| Family | Interface | Methods |
| --- | --- | --- |
| EVM | `DigestSigner` (`@dex-wallet/chain-evm`) | `address`, `signDigest(digest)` → `{ yParity, r, s }` |
| Tron | `TronTxSigner` (`@dex-wallet/chain-tron`) | `address`, `signTxId(txIdHex)` → 65-byte hex |
| Solana | `Ed25519MessageSigner` (`@dex-wallet/chain-solana`) | `address`, `signMessage(message)` |
| Sui | `SuiDigestSigner` (`@dex-wallet/chain-sui`) | `address`, `publicKey`, `signDigest(digest)` |
| Aptos | `AptosMessageSigner` (`@dex-wallet/chain-aptos`) | `address`, `publicKey`, `signMessage(message)` |

The kit checks the shape and the address when it is created, so a mistake fails at startup, not mid-sweep. The helpers `evmRelayerFromKey`, `tronRelayerFromKey`, `solanaRelayerFromKey`, `suiRelayerFromKey` and `aptosRelayerFromKey` build these objects from a key.

Whatever the relayer, the signing guards still apply: it can only pay gas, create token accounts or delegate energy, and its transactions can only send funds to the treasury.

## Finding the addresses to fund

```bash
npx dex-wallet relayers                              # every family, offline: no config, no network
npx dex-wallet relayer-health --config config.json   # address, gas balance and status per network
```

In code: `kit.getRelayerAddresses()` and `await kit.getRelayerHealth()`. With `limits.relayer` set, the kit emits `relayer.low`, `relayer.critical` and `relayer.ok` events; at `critical` it stops sweeping on that network.

## CLI and signer service

The CLI and the signer service read relayer keys from the environment or a file descriptor, never from arguments or the config file:

| | CLI | Signer service |
| --- | --- | --- |
| Environment | `DEX_WALLET_RELAYER_EVM`, `_TRON`, `_SOLANA`, `_SUI`, `_APTOS` | `RELAYER_KEY_EVM`, `_TRON`, `_SOLANA`, `_SUI`, `_APTOS` |
| File descriptor | the same names ending in `_FD` | the same names ending in `_FD` |

## RPC API keys

Public Tron and Aptos endpoints are rate limited. Free keys:

- **TronGrid:** sign up at <https://www.trongrid.io/register> and create a key in the [dashboard](https://www.trongrid.io/dashboard) ([docs](https://developers.tron.network/reference/select-network)). Sent as the `TRON-PRO-API-KEY` header.
- **Aptos (Geomi, formerly Aptos Build):** create a key at <https://geomi.dev/> ([docs](https://aptos.dev/build/apis/aptos-labs-developer-portal)). Sent as `Authorization: Bearer …`.

Pass them per network: `sweeperOptions: { tron: { apiKey }, aptos: { apiKey } }`.
