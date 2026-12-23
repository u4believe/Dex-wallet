# Caveats and limitations

> Read before shipping. State these in your own user-facing docs too.

## Trust model

**This is not trustless.** Reserve proofs add an attestor network and its
assumptions to a stack otherwise built on public chain data.

A proof means *an attestor observed this*, not *this is true*.

Primus zkTLS runs in one of two modes:

- **MPC mode**: attestor and client jointly compute the TLS session keys, so the
  client cannot alter data before the attestor returns its key share.
- **Proxy mode**: the attestor sits between client and server and records the
  ciphertext; the client later proves it knows the plaintext. Faster, but it adds
  the assumption that the attestor is talking to the intended server.

## Primus sends usage reports

On mainnet chains, `@primuslabs/network-core-sdk` 0.1.19 sends event reports to
`api.padolabs.org`: the signing address, task transaction hash, attestor, chain
id and, on failure, error details. It also prints these reports and attestation
results with `console.log`. Testnets are skipped, but the wallet SDK is
mainnet-only, so in practice every proof is reported. There is no documented
way to turn this off.

The wallet SDK itself sends nothing to anyone. Reserve proofs are opt-in, and
this reporting comes from Primus, but tell your users if you enable them, and
expect the extra lines in your logs.

## An endpoint can still lie

zkTLS proves the liabilities endpoint *said* a number, not that the accounting
behind it is honest. A developer who under-reports produces a valid proof of a
false claim.

What it does buy: a silent claim becomes signed, timestamped and attributable.
That is worth having. It is not an audit and should not be marketed as one.

## Unswept deposits

The asset side counts **treasury** balances only. Deposits still at user
addresses, because they are waiting for finality or sweeping is off for that
chain, are not in the treasury. If the endpoint counts them as owed, an honest
developer can look insolvent. Either sweep before proving, or report only
liabilities the treasury is meant to cover, and say which you do.

## Stablecoins only

Only USDC and USDT (or the symbols you list in `stablecoins`) count. A depeg is
not detected: 1 USDT is counted as 1 USD.

## Point-in-time only

Each attestation is a snapshot with a timestamp. Solvency between proofs is
unproven. Pick `maxAgeSeconds` to match how stale a proof you are willing to
present as current.

## Node only

Primus builds a native addon (or falls back to WASM) and assigns
`global.WebSocket` on import. No edge runtimes, no serverless, no browser.

## Unverified behaviour

The Primus call signatures were checked against the 0.1.19 type definitions, but
the package has no API documentation and the calls have not been run against a
live attestor. See `api-reference`. Two things to confirm with the small mainnet
trial in `checklist` (step 6):

1. The attestation `data` format the module reads.
2. Whether request headers are recorded in the attestation. Until confirmed, use
   a dedicated read-only token for the liabilities endpoint.

## What it is not

It is not an encryption layer. TLS already encrypts the traffic. zkTLS adds the
ability to *prove to a third party what happened inside an encrypted session*:
attestation, not confidentiality.
