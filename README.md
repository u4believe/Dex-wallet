# dex-wallet — Developer-Controlled Multi-Chain Wallet SDK

Deterministic per-user deposit addresses on EVM, Tron, Solana, Sui and Aptos, derived from a secret only you hold. Built to the spec in `Developer-Controlled Multi-Chain Wallet SDK — Build Specification.md`.

> ## ⚠️ Custody notice
> This SDK is non-custodial **toward its authors**: we never see your keys, it makes no outbound calls to anything we run, and it ships no telemetry.
> It is **custodial toward your end users**: they hold no keys, and you can move every balance at will. Depending on jurisdiction, running it is a licensed activity (e.g. Nigeria SEC/CBN rules, FinCEN MSB plus state licensing in the US, MiCA CASP in the EU). Get legal advice before launch.
> **"Non-custodial SDK" does not mean "non-custodial product."**

> ## ⚠️ One secret, total loss
> One master secret controls every user address on every chain, and by default the relayer too. If it leaks, everything is gone at once. If you lose it, every user address is gone and nobody can recover it.

> ## ⚠️ No privacy
> Every sweep publicly links a user's deposit address to your treasury, and so to every other user's address. On-chain observers can enumerate your whole deposit flow.

## THE USERID IS THE ADDRESS

- **IF THE `userId` CHANGES, THE DEPOSIT ADDRESS CHANGES.**
- **USE AN IMMUTABLE INTERNAL ID: A UUID OR AN INTEGER PRIMARY KEY.**
- **NEVER USE AN EMAIL, USERNAME, PHONE NUMBER OR ANYTHING ELSE A USER CAN CHANGE.**
- Normalisation: NFC, trimmed, **not** case-folded, then UTF-8. Empty ids and ids over 256 bytes are rejected.
- Funds at an address from an old id are recoverable only if you still know the old id. Do not rotate ids.

## Relayers

A relayer per chain family pays every fee, so user addresses never need native coin. By default each is derived from the master secret. You can give your own key or a KMS signer per family instead:

```ts
createWalletKit({ ..., relayer: { evm: { key: process.env.RELAYER_KEY_EVM! }, tron: 'master' } })
```

`npx dex-wallet relayers` prints every relayer address to fund, offline. Key formats, signer interfaces, CLI variables and RPC API keys: [docs/relayers.md](docs/relayers.md).

## Optional: reserve proofs

[`@dex-wallet/reserves`](packages/reserves) lets you prove to users that your treasury's stablecoins cover what you owe them, using Primus zkTLS. It is a separate package: nothing in the wallet SDK depends on it, imports it or waits for it, and CI enforces that. It reads treasury balances and never signs or sweeps.

Not yet verified against a live attestor, and Primus sends usage reports on mainnet chains. Read the [docs](packages/reserve-docs/docs) first; coding agents can get the same docs over MCP with `npx -y @dex-wallet/reserve-docs`.

## Status

| Phase | State |
| --- | --- |
| **P0 — Derivation core** (`packages/core`) | Built. Automated gates green, see below |
| **P1 — Registry and resolver** (`packages/core`) | Built. EVM reader for `verifyRegistry` landed in P2; other families arrive with their adapters |
| **P2 — EVM read path** (`packages/chain-evm`) | Built. Local and live gates green, see below |
| **P3 — EVM sweeps** (`packages/chain-evm`, `packages/contracts`) | Built. Fork gate green on 7 networks, see below. Contracts **not deployed to any live chain** and **not audited** |
| **P4 — Solana** (`packages/chain-solana`) | Built. Validator gate green, see below |
| **P5 — Tron** (`packages/chain-tron`) | Built. Nile gate green, see below |
| **P6 — Sui and Aptos** (`packages/chain-sui`, `packages/chain-aptos`) | Built. Localnet gates green, see below |
| **P7 — Orchestration** (`packages/sdk`) | Built. Adversarial suite green, see below |
| **P8 — Integrator surface** | Built. Webhook and signer-service gates green; **npm provenance pending your repository and npm org** |

### P8 gate evidence

| Gate item | Result |
| --- | --- |
| **Webhook forgery and replay** (`packages/indexer-alchemy`, 5/5, end to end through the orchestrator on anvil) | A wrong key, a missing header, or a tampered body (signed bytes altered) → `WebhookSignatureError` before parsing. The same delivery ×3 → one `depositId`. A validly signed but stale delivery → dropped. An inflated amount → the chain amount. An unlisted token or a fabricated tx hash → nothing |
| **Signer service refuses a non-treasury destination** (`packages/signer-service`, 5/5) | Any request naming `treasury`, `to`, `destination` or `recipient` → 400, and the attacker address receives nothing. Bad or missing token → 401. A valid request sweeps to the treasury fixed in the service's own configuration |
| **Published packages carry npm provenance** | **Not yet verifiable.** Provenance is attested only when CI publishes (`.github/workflows/release.yml`, `id-token: write`). All 15 packages `pnpm pack` cleanly: `dist/`, LICENSE and `package.json` only, no sources or secrets |

### What P8 added

- **`createWalletKit()`** (`@dex-wallet/sdk`): the spec's config shape and method surface.
  - It is `async`: the registry is verified against chain (strict by default) before the kit is returned.
  - It throws with no treasury for an enabled family, on a fingerprint mismatch, for `gasCostBorneBy: 'platform'` without on-deposit crediting, and for `create2` (v2).
  - Chain packages are **optional peer dependencies** loaded on demand; a missing one gives a clear "not installed" error.
  - Logging is an allowlist.
- **Credit policies:**
  - `'on-sweep'` is the default.
  - `'on-deposit'` credits at the finality gate.
  - `'on-deposit'` with `creditBeforeFinality: true` **requires `onDropped` at the type level**. It is tested with a real reorg (`evm_snapshot`/`evm_revert`): pending, then dropped.
- **Reference signer service** (`@dex-wallet/signer-service`, bin `dex-wallet-signer`): the only process holding the secret. It reads it from an environment variable or a file descriptor (never argv), requires the fingerprint at boot, and exposes one operation, "sweep this user's asset". The main app uses `SignerClient` and holds no key material.
- **Indexers** (optional packages):
  - `indexer-alchemy`: EVM webhooks verified with HMAC-SHA256; `getIncoming`.
  - `indexer-helius`: Solana webhooks with auth-header verification; verified end to end on `solana-test-validator`, where the chain amount beat an inflated payload.
  - `indexer-trongrid`: native TRX inbound, closing the RPC-only gap; live-tested on mainnet, one page per call for rate limits.
  - `indexer-aptos`: fungible-asset deposits from the indexer GraphQL; live-tested on mainnet.
  - **Sui per-transfer scanning is built into `chain-sui`** over GraphQL; reconcile is verified on localnet.
  - `reconcile` falls back to a configured indexer wherever the chain reader reports `notCovered`.
- **`@dex-wallet/nonce-redis`:** a shared `NonceStore` (Redis lock plus counter) for several sweeper processes per relayer, with adapters for node-redis and ioredis. Tested against an in-memory model of the Redis commands, not a live Redis.
- **`@dex-wallet/cli`** (bin `dex-wallet`): `fingerprint`, `derive`, `verify-registry`, `sweep` (dry run unless `--execute`), `relayer-health`. It refuses secrets in argv and config files carrying a secret.
- **Examples:** `examples/express-deposit-api` (deposit addresses plus a raw-body webhook endpoint) and `examples/sweeper-worker` (watch loop, Postgres idempotent credits, crash recovery).
- **[`docs/credits-ledger.md`](docs/credits-ledger.md):** the idempotency contract for Postgres (verified on Postgres 16, including a uint256 amount), MySQL and KV stores.
- **Publishing:** LICENSE (Apache-2.0) in the root and every package; `publishConfig.provenance`; CI with a frozen lockfile, `--ignore-scripts`, the core-dependency rule, dependency review and `pnpm audit`; a changesets release workflow behind a protected `npm` environment.

**Not verified against the live vendor:** the Alchemy and Helius payload shapes follow their documented formats; confirm them with a captured real delivery before production. `alchemyIndexer.getIncoming` needs an Alchemy key to test.

### Publishing: what is needed

1. A GitHub repository. This directory is not a git repository yet.
2. Run `node scripts/set-repository.mjs https://github.com/<org>/<repo>`: npm provenance requires `repository.url` to match.
3. Own the `@dex-wallet` npm scope (or rename it), enforce 2FA on the org, and add an automation token as the `NPM_TOKEN` secret of a protected `npm` environment.
4. Merge a changeset: the release workflow publishes with `--provenance`. Then verify with `npm view @dex-wallet/core --json | jq .dist.attestations` or `npm audit signatures`.

### P7 gate evidence (`packages/sdk`, 15/15)

`npx vitest run` in `packages/sdk` runs the spec's adversarial suite against a local anvil chain acting as Base, with the test token at the real `base:USDC` address:

| Attack or fault | Result |
| --- | --- |
| Flood of dust deposits | Circuit breaker trips (`circuit.open`). Relayer spend stays under the hourly cap: each sweep's worst-case cost is reserved **before** signing |
| Sweep worth less than gas × multiple | Skipped (`below-profit-threshold`) when a price source is set; with none, `minAmount` alone gates |
| Relayer at critical balance | Sweeping stops (`circuit-open`); `relayer.critical` is emitted |
| Credit handler throws | Retried with backoff; the loop never advances past it; exactly one credit |
| Duplicate webhook delivery | Same `depositId`: exactly one credit |
| Forged webhook signature | `WebhookSignatureError` (→ 401), nothing processed; stale deliveries dropped |
| Webhook reporting an inflated amount | Re-read from chain: the chain amount is credited |
| Before the finality gate | No deposit event at all |
| Airdropped token whose `transfer` reverts | Never touched (only registry assets); the loop continues |
| Nonce gap (stuck relayer tx) | Resubmitted at the **same nonce** with a higher fee; the replacement is mined |
| A second sender moves the relayer's nonce | The next sweep refuses with `NonceStalledError` (one process per relayer, asserted loudly), then resyncs |
| Registry decimals disagree with chain | `verifyRegistry()` (strict) throws at startup |
| **Crash mid-sweep** (a real child process SIGKILLed after the drip, before the transfer) | A fresh process finishes the sweep from chain state and credits exactly once |
| **Crash after the sweep, before the credit** (SIGKILLed inside `onSweep`) | `reconcile` finds the sweep on chain and credits it exactly once; a second restart adds nothing |
| Secret in any emitted error or event | None |

Covered earlier: a sweep built with a non-treasury destination and an EIP-7702 authorization with `chainId: 0` (signer refuses, P3 tests); secret redaction of every error type (core).

**How a crash loses nothing without a database:** every credit is keyed on `sweepTxHash`, the transaction that paid the treasury. After a crash, `watch({ recovery })` runs `reconcile` over a lookback window. The treasury's on-chain inbounds from derived deposit addresses are the ledger, and the developer's `credits` table (`ON CONFLICT DO NOTHING`) absorbs re-deliveries.

**Limitations and deviations:**
- **"Treasury is a user's own address" cannot throw at construction.** The kit does not know the user ids then. The signer refuses it per user at sweep time (P3).
- **Pre-finality crediting (`creditBeforeFinality` with a required `onDropped`)** needs a push indexer, so it comes with the indexer packages in P8.
- **`reconcile` coverage by chain:**
  - EVM: tokens via logs, natives via a bounded block scan (`maxNativeScanBlocks`, default 10,000).
  - Solana: native and SPL.
  - Tron: TRC-20 only.
  - Sui and Aptos: wait for their indexer packages (P8). Until then they report `notCovered`, never a silently short list.
- **One sweeper process per relayer per network,** unless a shared `NonceStore` is supplied (a Redis reference arrives in P8).

### P6 gate evidence

**Sui (`pnpm test:localnet` in `packages/chain-sui`, 6/6)** runs against `sui start` with GraphQL, using a throwaway Postgres container for the indexer.
- **Gate:** 6 concurrent sweeps; then 6 more on the same gas coins (nothing was locked); then 12 concurrent sweeps on an 8-coin pool, where sweeps queue for a lease instead of sharing a coin. Every user held several coin objects, and half also had an address-balance deposit. All amounts arrived exactly, and every user ended at zero.
- **Also passing:** an address-balance-only deposit is swept via `0x2::coin::redeem_funds`; a native SUI full balance sweeps to zero (the sponsor pays gas); `verifyRegistry`; a re-run is a no-op; the wrong chain is refused.

**Aptos (`pnpm test:localnet` in `packages/chain-aptos`, 5/5)** runs against `aptos node run-localnet` (on ports 18080/18081).
- **USDC (fungible asset):** swept from a never-used address (sequence 0) with the relayer as fee payer. The user held zero APT throughout.
- **Five sweeps in parallel** with no relayer sequence contention.
- **Also passing:** a native APT full balance sweeps to zero; `verifyRegistry`; wrong-chain refusal.

**Offline:** BCS, signing messages, signatures and digests match `@mysten/sui` and `@aptos-labs/ts-sdk` byte for byte.

**`aptos:USDT` (added 2026-11-30):** Tether's native USD₮, a fungible asset at metadata object `0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b`. Checked against Tether's own list (https://tether.to/en/supported-protocols, "Fungible Asset via Aptos Blockchain") and against chain: Tether USD, symbol `USDt`, 6 decimals. Its on-chain symbol differs in case, so the record carries `onChainSymbol: 'USDt'`, and strict `verifyRegistry` passes against mainnet (`pnpm test:live` in `packages/chain-aptos`). It sweeps exactly like `aptos:USDC`: the same fungible-asset transfer, sponsored by the fee payer.

**Sui guard,** on top of the treasury-only rules: the gas payment must be exactly the leased pool coin; the sponsor's `GasCoin` may not appear in any command; `FundsWithdrawal` may draw only from the sender, never the sponsor; the only Move call allowed is `0x2::coin::redeem_funds` on a registry coin type.

**What changed relative to the spec:**
- **Sui transport is GraphQL.** Public Sui fullnodes no longer serve JSON-RPC.
- **Sui address balances.** Funds can sit in an address balance as well as in coin objects. Balances and sweeps cover both, because sweeping only coin objects would silently leave deposits behind.
- **Gas-pool correctness (two bugs found on localnet, both fixed).**
  - The coins produced by the pool's split are taken from the split's own effects, since an owned-objects listing can be stale right after a transaction.
  - A gas coin returns to the pool only after its transaction is checkpointed; otherwise a waiting sweep can simulate against a node that doesn't yet know the coin's new version.
- **Sui merges pay the relayer.** Merging deletes the user's coin objects, and their storage rebate goes to the sponsor, so a sweep can cost the relayer less than its gas (`gasCostNative` may be negative).
- **No per-transfer scanning on Sui or Aptos yet.** `scanTransfers` reports their assets as `notCovered` until the optional indexer packages are added (P8); credit-on-sweep, the default, doesn't need it.

**Test-only Move packages:** `test/move` in each package holds a 6-decimal `USDC` stand-in with an open mint, for localnet only. Their compiled publish payloads are cached (gitignored) after the first slow build.

### P5 status (`packages/chain-tron`)

**Built:**
- Protobuf transactions built locally, never by the node.
- A signing guard that decodes the exact `raw_data` before either key signs.
- A REST read path that reads "finalized" from the solidity node (irreversible), checks the chain identity via the genesis block id, and scans TRC-20 transfers via `eth_getLogs`.
- The sweeper, with three strategies:
  - **`tronEnergyDelegation`:** activate the account if needed, delegate energy (+ bandwidth), have the user send `transfer()`, then undelegate. Activation uses `AccountCreateContract`, so the user address never receives TRX. Undelegation always runs, even after a failed transfer, and a re-run reclaims any delegation a crash left behind.
  - **`tronDrip`:** fallback; the relayer sends TRX that the user burns for energy.
  - **`nativeSelfSend`:** for TRX itself.
- `stakeForResources()`: the one-off operator step that stakes relayer TRX.

**Offline (`pnpm test`):**
- `raw_data`, txID and signatures match TronWeb byte for byte for all six contract types.
- Every guard refusal has a test. The user key may only `transfer` to the treasury. The relayer may only activate, delegate (never locked, capped), undelegate, or drip (capped), and only to the user's own address.

**Gate (`pnpm test:network`): green on Nile, 5/5.** A fresh, never-activated address received 2 USDT, which were swept in 4 txs: activate → delegate ENERGY → `transfer()` → undelegate.
- A background poller saw the user's TRX balance stay at **0 throughout**. The user paid 0, and every delegation was reclaimed.
- A re-run was a no-op, and `scanTransfers` saw the deposit.
- The drip fallback, the native TRX sweep (full balance), `verifyRegistry` and wrong-network refusal also pass.

What Nile taught (all handled):
- **Bandwidth defers, never drips.** A second same-day deposit to the same address finds its free bandwidth (600 bytes/day) spent. If the relayer can't delegate bandwidth, the sweep is skipped as `awaiting-resources` and retried once the allowance regenerates. It never falls back to giving the user TRX: once energy staking is set up, the drip is reserved for relayers without an energy stake, as the spec says. Delegating bandwidth needs a large stake. Each delegation lends 1.5x one transfer's bandwidth (~518 bytes): ~320 TRX available on mainnet at that moment (1.62 bytes per staked TRX per day), ~820 TRX on Nile. **Chosen policy: defer.** Repeat same-day deposits wait for the free allowance and are then swept together in one transaction. If users need instant credit, credit on deposit (`scanTransfers`) and sweep later.
- **The treasury is not exclusive.** A stranger sent it 0.555555 USDT mid-test. Credits come only from the sweep's own receipt, never from treasury balance deltas.
- **Energy is estimated for the full transaction.** Mainnet USDT has `consume_user_resource_percent = 30`, with Tether's account covering the rest only while it has energy. Nile's test USDT is 0%. Delegating the full amount is correct either way.

To rerun:
1. Run `node scripts/nile-keys.mjs`. It creates the gitignored `.env.nile` (testnet-only keys) and prints the addresses.
2. Fund the **relayer** with ~2000 Nile TRX, and the **funder** with Nile TRX plus Nile USDT (`TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf`), from https://nileex.io/join/getJoinPage.
3. Run `pnpm test:network`. The first run stakes 500 TRX for energy and 100 TRX for bandwidth.

### P4 gate evidence (`packages/chain-solana`)

`pnpm test:validator` runs against a local `solana-test-validator` (Agave 4.4.2). The mint accounts are installed at the real USDC and USDT mint addresses, so the built-in registry is used unchanged.
- **A user's full SOL balance sweeps to zero.** The relayer is the fee payer, the user's account is deleted, and the treasury receives exactly the full amount.
- **Reclaimed rent is observable in the relayer balance.** Each USDC sweep runs in one transaction: create the treasury ATA idempotently, `transferChecked`, then close the user's ATA with its rent going to the relayer.
  - The first sweep pays the treasury ATA's rent once.
  - Every later sweep leaves the relayer net positive (rent reclaimed minus fee).
- **Squads-style treasuries work:** an off-curve (PDA) treasury receives USDC.
- **Wrong cluster is refused:** the genesis hash is asserted before any read is trusted.
- **Registry verification:** strict `verifyRegistry` throws when a mint's decimals disagree with chain.
- **Safe re-runs:** only finalized funds are swept, and an immediate re-run is a no-op.
- **`scanTransfers`:** sees both native and SPL deposits per transfer and resumes from its cursor. Unlike EVM in RPC-only mode, native deposits are covered, because Solana records lamport deltas per transaction.

`pnpm test` (offline) checks the PDA and ATA derivation and v0 message serialization against `@solana/web3.js`, and covers every signing-guard refusal. The guard decodes the exact message bytes before either key signs. It allows only compute-budget, system-transfer-to-treasury, ATA-create-for-treasury, `transferChecked`-to-treasury-ATA and close-with-rent-to-relayer, with caps on compute units and price. It also refuses legacy messages and lookup tables.

`pnpm test:live` (opt-in) runs strict `verifyRegistry` against mainnet: `solana:USDC` is 6 decimals under the classic Token program. Disabled `solana:USDT` is also classic Token with 6 decimals; its issuer confirmation is still pending.

Notes:
- **Shared transport:** `@dex-wallet/jsonrpc` was split out of `chain-evm`, so a Solana-only integrator never installs EVM code.
- **Durable nonces** (for sweeps queued past blockhash expiry) are not implemented yet. An expired sweep is reported as retryable, which is safe because an expired blockhash can never land.
- **Token-2022 accounts** are swept but not closed, because withheld transfer fees can block closing.

### P3 gate evidence

`pnpm test:fork` sweeps every (network, asset, strategy) pair in the registry on anvil forks of Ethereum, Base, Arbitrum, Optimism, Polygon, BSC and Monad. 32 of 33 pairs pass and one is correctly skipped (below). There are also 4 attack tests on real Base USDC. Every pair checks five things:
- The treasury balance changed by exactly `amountArrived`.
- The user's address holds no remaining token.
- The dry-run plan matches what was broadcast: same tx count, sender, target, type, selector and value; `gasUsed ≤ gasLimit`; relayer and user spend within the plan's bounds.
- A re-run is a no-op.
- Funds that aren't finalized yet are never swept.

7702 pairs also check that the delegation persists, that a later sweep uses a type-2 tx with no authorization, and that plain ETH deposits still arrive. One skip: `polygon:USDT` has no EIP-2612 `permit`, so the resolver correctly falls back to 7702 or gas-drip. Arc is untested: no public RPC was reachable.

`pnpm test` (offline) checks the transaction encodings, EIP-712 digests, calldata and CREATE2 addresses byte-for-byte against ethers. It also covers every signing-guard refusal: non-treasury destinations, non-allowlisted targets, unlimited permits, long validity windows, 7702 authorizations with chainId 0 or a foreign delegate, drips to non-user addresses, and treasury equal to a user address.

**Security: three deliberate deviations from the spec.** Each fixes a hole in the design as specified.
1. **Sweeper destination is signed.** The spec has `pullWithPermit` take the treasury as an unsigned parameter. A permit only names the Sweeper as spender, so a front-runner could redirect the funds to themselves. The owner now also signs `SweepAuthorization(token, owner, treasury, amount, deadline)`, and the contract verifies it. A front-run permit is tolerated (tested).
2. **SweepDelegate accepts the account's own signature.** "Only executes when invoked by the account itself" would make relayer-paid 7702 sweeps impossible. The delegate executes either on a self-call or with the account's EIP-712 signature, which binds chainId, the account, the treasury and the amount. It still has no owner, no admin, no storage and no upgrade path.
3. **SweepDelegate has `receive()`.** Without it, a delegated deposit address would reject every later plain-ETH deposit.

**Before mainnet:** have both contracts externally audited, the delegate above all. Deployment is one call each to the canonical CREATE2 factory (`deploymentTx('sweeper' | 'delegate')`), giving the same address on every chain: Sweeper `0xC2e9d89399315C1F6D435FB1B01cEd31a3471455`, SweepDelegate `0xa4241a81Aa7603D5d49080786a482060aF7174DD`. Any change to the contracts changes these addresses.

**Deployment constraint:** run exactly one sweeper process per relayer per network, because the relayer nonce is held in memory. Stuck-transaction replacement and the optional `NonceStore` come in P7.

### P2 gate evidence (`packages/chain-evm`)

`pnpm test` runs 21 tests against local anvil chains acting as Base, BSC and Ethereum. The test token is installed at the real registry contract addresses.
- Balances are invisible until the `finalized` block passes them, then exact. This includes 18-decimal `bsc:USDT` down to the last wei.
- A reader pointed at the wrong chain refuses to read (`eth_chainId` is asserted first).
- `scanTransfers` returns only registry-token ERC-20 Transfers to watched addresses. Poison-token airdrops, ERC-721-shaped logs and unwatched recipients are dropped. Native assets are listed in `notCovered`, never silently omitted.
- Cursor pagination has no gaps or duplicates. Unfinalized blocks are never scanned. Provider range limits trigger automatic halving.
- The transport contacts only configured hosts, fails over past dead endpoints, falls back when batching is refused, and never puts an RPC URL (which may hold an API key) in an error.

`pnpm test:live` is opt-in and talks to mainnet through public RPCs, which `ETH_RPC`, `BASE_RPC`, `ARB_RPC` and `BSC_RPC` override.
- Strict `verifyRegistry` passes for `base:USDC`, `arbitrum:USDC`, `ethereum:USDT` and `bsc:USDT`.
- On Ethereum, Base, Arbitrum and BSC, every balance of a funded public wallet at the finalized block equals what `ethers` independently returns at the same block.
- Note: `arbitrum:USDT` (disabled, unconfirmed) reports its on-chain symbol as `USD₮0`. Confirm it with Tether before enabling it, and pass a `symbolAliases` entry if it is kept.

Design notes:
- **Batching:** balance and metadata reads use JSON-RPC batches pinned to one block number, not a Multicall3 contract. This gives the same single-block consistency without depending on a contract deployed per chain.
- **Dependencies:** the ABI encoding and JSON-RPC client are hand-written, so `chain-evm` depends only on `core` and `@noble/hashes`.

### P0 gate evidence (`pnpm test` in `packages/core`)

- All SLIP-0010 spec vectors pass (ed25519, both spec seeds).
- Every golden address, for mnemonic and raw-key input, matches the chain's **official SDK** for the same private key: `ethers`, `tronweb`, `@solana/web3.js`, `@mysten/sui`, `@aptos-labs/ts-sdk`.
- `ethers` independently reproduces the full BIP-39 → BIP-32 EVM path.
- 1,000,000 user ids map to in-range hardened indices with no collision (`PROPERTY_N` overrides the count; `pnpm test:quick` uses 20k).
- NFC/NFD, emoji and combining characters normalise consistently.
- Redaction: no error, the keyring or `Secret<T>` serialises any secret material.
- `node scripts/check-core-deps.mjs`: `core` imports only `@noble/*` and `@scure/*`.

**Still a human step before P1 counts as done:** confirm `packages/core/test/golden/dwp1-golden.json` once, by hand, with `sui keytool` and the `aptos` CLI (the spec asks for the CLIs on those two), and run the issuer cross-check for every registry asset, recording `checkedAt`.

## Quick start

```ts
import { createWalletKit } from '@dex-wallet/sdk'   // + install the chain packages you enable, e.g. @dex-wallet/chain-evm

const kit = await createWalletKit({
  masterSecret: process.env.MASTER_SECRET!,          // env, fd or KMS — never argv
  expectedFingerprint: 'a91c3f04',                   // set this in production
  treasury: { evm: '0x…' },                          // optional: a family without one is never swept (deposits stay put)
  networks: { base: { rpc: [process.env.BASE_RPC!] } },
  limits: { relayerSpendPerHour: { base: 10n ** 17n }, sweepsPerAddressPerHour: 4 },
})

kit.getDepositAddresses(userId)                      // pure: safe in a request handler

const stop = await kit.watch({
  userIds,                                           // array or async iterable of immutable user ids
  onSweep: async (e) => creditIdempotently(e),       // see docs/credits-ledger.md
  onError: (e) => log(e),
  recovery: { lookbackBlocks: { base: 43_200n }, isCredited },
})
```

In production, run signing in the reference signer service (`@dex-wallet/signer-service`), so your application holds no secret at all.

**Sweeping is optional and switchable.**
- **No treasury on a family:** deposits there stay at each user's own address. There is never a fallback destination: not the relayer, not the master key.
- **With a treasury:** `kit.setSweeping('off' | 'on', { networkId? })` switches sweeping at any time, and `kit.withTreasury({...})` adds one later.
- **Crediting:** deposits that stay put need `creditPolicy: 'on-deposit'`.

See [`docs/sweeping-off.md`](docs/sweeping-off.md), including how to reach funds that stay at user addresses.

## Using `core`

```ts
import { Dwp1Keyring, Registry, assertTreasuryAddress } from '@dex-wallet/core'

const keyring = Dwp1Keyring.fromMasterSecret(process.env.MASTER_SECRET!, {
  expectedFingerprint: 'a91c3f04', // throws on mismatch: set this in production
  account: 0,                      // disjoint address space per app
})

keyring.deriveAddress(userId, 'evm')                 // one address for every EVM network
keyring.deriveAddresses(userId, ['evm', 'solana'])
keyring.relayerAddress('evm')                        // raw-key input: the pasted key's own address

const registry = Registry.builtin().configure({
  networks: { base: { rpc: [process.env.BASE_RPC!] } }, // absent means disabled; no default RPCs
  assets: { 'polygon:USDT': { enabled: true } },
  allowBridged: false,
})
```

Pass the master secret through an environment variable, a file descriptor or a KMS. **Never pass it on the command line**, where `ps` shows it to every process on the host. Node cannot reliably wipe a JS `string`, so a heap dump of the process exposes the secret. That is why the spec recommends a separate signer service.

## Registry notes

Every stablecoin address is cross-checked against its issuer's **own** published list, never an aggregator. `node scripts/issuer-crosscheck.mjs` fetches Circle's and Tether's pages, requires an exact match for every registry asset, and exits non-zero on any miss. A human reviews the report and records `source.checkedAt` by hand; the script never edits the registry. Last run: **2026-11-30**.

- **Issuer-confirmed (enabled):**
  - USDC on Ethereum L2s, Polygon, Monad, Solana, Sui and Aptos.
  - USDT on Ethereum, Tron, Solana and Aptos.
- **Not issued by Tether, so bridged and shipped disabled:**
  - **`bsc:USDT`** is Binance-Peg BSC-USD; Tether's BNB Smart Chain listing is XAU₮ only.
  - **`polygon:USDT`** is the Polygon PoS bridge token.
  - **`arbitrum:USDT`** is USDT0.
  - Enabling any of them needs `assets: { '<id>': { enabled: true } }` **and** `allowBridged: true`.
- **`base:USDT`** is absent: Tether publishes no Base address.
- **Decimals:** `bsc:USDT` has **18** decimals. `arc:USDC` is the **native** gas asset: 18 decimals natively, 6 through the ERC-20 facade.
- **On-chain symbols:** `aptos:USDT` reports `USDt` and `arbitrum:USDT` reports `USD₮0`. Records carry `onChainSymbol`, so strict verification matches.
- **Solana treasuries** may be off-curve (a Squads vault is a PDA); user deposit addresses must be on-curve.

## Licence

Apache-2.0 (spec decision 8). Add the full `LICENSE` text before publishing.
# Dex-wallet
