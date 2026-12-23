# Overview

> What the reserve-proof module is, and the assets/liabilities inversion that makes it work.

`@dex-wallet/reserves` is an **optional** add-on to the dex-wallet SDK. It lets a
developer publish verifiable proof that their treasury's stablecoins cover what
they owe their users, using Primus zkTLS.

If a developer does not install it, nothing in the wallet SDK changes. It is a
separate npm package: no wallet package depends on it or imports it, and it is
not in the sweep path. CI enforces that.

## The problem it solves

The wallet SDK is developer-controlled by design: the developer holds the master
secret, every end user gets a derived deposit address, and deposits are swept to
a developer-chosen treasury. Every end user trusts that developer completely,
with no independent way to check solvency.

This module narrows that gap for developers who want it narrowed.

## The inversion

This differs from conventional exchange proof-of-reserves.

Conventional exchange PoR attests the **assets**, because they sit on private
books nobody outside can see.

Here it is the other way round:

| Side | Where it lives | Verifiable already? | Needs zkTLS? |
|---|---|---|---|
| **Assets** | Treasury addresses on-chain | Yes: anyone can read them | No |
| **Liabilities** | The developer's own app | No: the SDK has no database | **Yes** |

The SDK stores no database, so the record of what users are owed exists only
inside the developer's application. That claim is the unverifiable half, so
that is what gets attested.

## How a proof is produced

1. Read the configured treasury **stablecoin** balances (USDC, USDT) at finality,
   through the kit's read-only `getTreasuryBalances()`, and sum them on an
   18-decimal scale using each token's own decimals.
2. Scale that total down to the liabilities endpoint's decimals, rounding down.
   That is the comparison target.
3. Ask a Primus attestor to confirm the developer's liabilities endpoint reports
   a figure `<=` that target.
4. With the default disclosure, the attestation carries **only a boolean**. The
   liability figure stays private; the asset target was public anyway.

Only stablecoins count. Adding ETH or TRX to USDC on one scale would make the
total meaningless, so the module refuses non-stablecoin assets.

## What a proof does and does not mean

A valid proof means: *an attestor observed this endpoint return a figure at or
below the stated stablecoin total, at this timestamp.*

It does **not** mean the developer's books are honest. zkTLS proves the endpoint
said it, not that the accounting behind it is correct. The value is turning a
silent claim into a signed, timestamped, attributable one. That is a real
improvement and it is short of an audit. Say so in your own user-facing docs.

See also: `opt-in-architecture`, `integration`, `caveats`.
