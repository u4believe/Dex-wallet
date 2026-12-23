# On-chain registry

> Not shipped. Why publishing proofs on-chain is deferred, chain support, and the assetsTotal caveat.

**Version 0.1 keeps proofs off-chain.** The module returns the attestation; you
store or publish it yourself. An on-chain `ReserveAttestationRegistry` is planned
but not shipped, for two reasons:

1. It would be a third unaudited contract in this project.
2. It has not been compiled against Primus's real `IPrimusZKTLS` interface, and
   the `Attestation` struct has changed between versions.

## Chain support

Primus task contracts in `@primuslabs/network-core-sdk` 0.1.19 run on Base, BNB
Chain and HashKey, plus Base Sepolia and BNB testnet. That is where
`attestation.chainId` can point. Primus verifier contracts for on-chain checks
exist on several EVM chains.

| Wallet SDK chain family | On-chain verification of an attestation |
|---|---|
| EVM | Possible |
| Tron | Solidity-compatible; check against the deployed verifier set |
| Solana | **No Primus verifier** |
| Sui | **No Primus verifier** |
| Aptos | **No Primus verifier** |

Where there is no verifier, the attestor's signature is checked off-chain, in
your own service. That is a weaker guarantee.

## The assetsTotal caveat

A registry would take `assetsTotal` as a parameter rather than derive it,
because the treasury spans several chains and a single-chain contract cannot
read them all.

**That makes the asset figure a publisher claim, not a proven value.** The
attestation proves the liability side only. Anyone who wants a trustless asset
total should read the treasury addresses directly; they are public.

## If you build one yourself

- Verify the `Attestation` struct fields in the `@primuslabs/zktls-contracts`
  version you install before deploying.
- Keep an owner-controlled `setVerifier`: attestor registration has drifted
  between SDK and contract versions in at least one community project.
- Reject attestations from the future and older than your maximum age.
- Have it audited.
