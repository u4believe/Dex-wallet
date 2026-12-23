# Integration checklist

> Ordered steps for wiring up reserve proofs, with the gotcha attached to each.

## 1. Decide whether you need it

Skip it entirely if you are not trying to prove treasury solvency to your users.
The wallet SDK is fully functional without it.

## 2. Install the module and Primus

```bash
npm install @dex-wallet/reserves @primuslabs/network-core-sdk
```

Needs Node 20+. Confirm your deploy target is a plain long-running Node process,
not edge or serverless.

## 3. Build the liabilities endpoint

Return an **integer string in base units**, not a decimal. HTTPS only.
Authenticated with a dedicated read-only token. Aggregate only, no per-user data.

## 4. Provision a separate attestation key

`attestation.privateKey` must not be the master secret, a relayer key or a
treasury key. Fund it with a little ETH on the attestation chain.

## 5. Construct the module

Pass your kit as the reader. List stablecoin assets only, each with a treasury
configured. Keep `disclosure: 'condition'` unless you want the figure public.

## 6. Run a small mainnet trial and inspect it

The wallet SDK supports mainnet assets only, so the trial runs on mainnet too:
`chainId: 8453` (Base). Each proof costs a Primus fee of about 0.000035 ETH plus
one Base transaction's gas. Fund the attestation key with about 0.001 ETH on Base.

1. Keep a few USDC in the Base treasury, for example 3 USDC.
2. Point `liabilities.url` at a test https endpoint returning
   `{ "totalOwedBaseUnits": "1000000" }` (1 USDC, `decimals: 6`).
3. `const proof = await reserves.prove(); console.log(proof)`. Expect `solvent: true`.
4. Change the endpoint to `"5000000"` (5 USDC) and prove again. Expect `solvent: false`.

Check `proof.error` first: `prove()` never throws, so `solvent: null` with an
error string is the failure to look for. Look at `proof.attestation`: confirm
the `data` format and whether your token appears in the recorded request.

## 7. Point it at the real endpoint and schedule it

Switch `liabilities.url` to the real endpoint. Run hourly on a timer, and match
`maxAgeSeconds` to the interval. Primus sends usage reports on mainnet chains,
so expect its log lines from the first trial on.

## 8. Write honest user-facing docs

State plainly that:

- a proof shows an attestor observed the endpoint, not that the books are audited
- only stablecoins in the treasury are counted
- proofs are point-in-time
- Primus, a third party, takes part and receives usage reports

## Pre-ship verification

- [ ] Mainnet trial run: `solvent: true` and `solvent: false` both seen, `data` format and recorded headers checked
- [ ] Primus absent → the wallet SDK installs and runs unchanged
- [ ] Primus absent → `prove()` returns `error`, does not throw
- [ ] Attestor unreachable → sweeps still complete
- [ ] Liabilities endpoint down → `prove()` returns `error`, does not throw
- [ ] Attestation key holds no funds beyond task fees
