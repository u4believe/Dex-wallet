# Opt-in architecture

> The mechanisms that keep this module genuinely optional. Enforced by structure and CI, not convention.

The wallet SDK's governing principle is that nothing is imposed on developers who
use it. The SDK must behave identically when reserve proofs are not enabled.

## 1. A separate package

The module is its own npm package, `@dex-wallet/reserves`. Installing
`@dex-wallet/sdk` does not install it. A developer who never adds it gets none of
its code.

## 2. Nothing depends on it, enforced in CI

`scripts/check-core-deps.mjs` fails the build if any other package lists
`@dex-wallet/reserves` or `@primuslabs/*` as a dependency, or imports either from
its source, including a bare `import '…'` or a dynamic `import('…')`.

## 3. Primus is an optional peer dependency, loaded lazily

`@primuslabs/network-core-sdk` is declared in `peerDependenciesMeta` as
`optional: true`, never in `dependencies`. The module resolves it with a dynamic
`import()` only when `prove()` runs. A static import would trigger its native
addon and its `global.WebSocket` assignment on every load.

If the package is absent, `prove()` returns an error result naming the install
command and stating that the wallet SDK does not need it.

## 4. Observer, never gate

This is the safety-critical one.

- The module receives a read-only `TreasuryReader`: the kit's
  `getTreasuryBalances()`. It **cannot** sign, sweep, move funds or read keys.
  The tests use a reader that fails if the module touches anything else.
- The wallet SDK does not call the module, wait for it, or know it exists.
- `prove()` never throws; failures come back as `error` on the returned proof.

**Reserve reporting must never sit between a developer and their own funds.** A
broken attestor, an unfunded attestation key or an unreachable liabilities
endpoint cannot delay, alter or fail a sweep.

## 5. Its own signing key

Primus task fees are paid by a separate `attestation.privateKey`. It is never the
master secret, a relayer or a treasury key, so a compromise of the proof pipeline
cannot reach funds.

## What this rules out

Patterns deliberately **not** used, because each would break the principle:

- Gating withdrawals or sweeps on proof freshness.
- Constructing the module automatically when Primus happens to be installed.
- A per-sweep hook inside the wallet SDK. Run proofs on a timer instead.
- Logging warnings when reserve proofs are not configured.
- Any `dependencies` entry for Primus.

A developer who never reads this page should see no sign the module exists.
