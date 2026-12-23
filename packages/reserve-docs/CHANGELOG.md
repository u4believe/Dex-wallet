# @dex-wallet/reserve-docs

## 0.1.0

### Minor Changes

- 868793d: New, optional: reserve proofs.

  - `@dex-wallet/reserves`: `ReserveProofModule` proves, through a Primus zkTLS attestor, that your liabilities endpoint reports no more than the stablecoins in your treasury. It reads the kit's treasury balances and never signs, sweeps or touches a key. `prove()` never throws. Primus (`@primuslabs/network-core-sdk`) is an optional peer dependency loaded only when a proof runs. Not yet verified against a live attestor; Primus sends usage reports on mainnet chains.
  - `@dex-wallet/reserve-docs`: an MCP server that serves the module's documentation to coding agents (`npx -y @dex-wallet/reserve-docs`).
  - No changes to any existing package. CI now fails if any other package depends on or imports the reserve-proof module or Primus.
