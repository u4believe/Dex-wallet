# @dex-wallet/reserves

**Optional** reserve proofs for the dex-wallet SDK. An attestor ([Primus zkTLS](https://github.com/primus-labs/network-core-sdk)) confirms that your own liabilities endpoint reports no more than your treasury's on-chain stablecoins.

Install it only if you want it. Nothing in the wallet SDK depends on it, imports it or waits for it: it reads treasury balances and never signs, sweeps or touches a key.

```bash
npm install @dex-wallet/reserves @primuslabs/network-core-sdk
```

```ts
import { ReserveProofModule } from '@dex-wallet/reserves'

const reserves = new ReserveProofModule(kit, {
  assets: ['base:USDC', 'tron:USDT'],            // stablecoins only
  liabilities: {
    url: 'https://api.yourapp.com/internal/liabilities',   // returns { "totalOwedBaseUnits": "4210995000" }
    headers: { authorization: `Bearer ${process.env.LIABILITIES_TOKEN}` },
    parsePath: '$.totalOwedBaseUnits',
    decimals: 6,
  },
  attestation: { privateKey: process.env.ATTEST_KEY!, chainId: 8453, rpcUrl: 'https://mainnet.base.org' },   // Base mainnet
})

const proof = await reserves.prove()   // never throws: check proof.error, then proof.solvent
```

## Cost

Each proof pays a Primus fee on the attestation chain, read from Primus's task contract on 2026-12-23:

| Chain | Fee per proof | Plus |
|---|---|---|
| Base (`8453`, recommended) | 0.000035 ETH | one Base transaction's gas, well under a cent |
| BNB Chain (`56`) | 0.000175 BNB | one BNB Chain transaction's gas |

Fund the attestation key with about 0.001 ETH on Base, which covers about 25 proofs. It is a separate key that only pays these fees: never the master secret, a relayer or a treasury.

## Mainnet trial (about $0.25)

The wallet SDK is mainnet-only, and so is this trial: real treasury balances, a real attestor, the Base fee above.

1. Keep a few USDC in your Base treasury, for example 3 USDC.
2. Serve a test liabilities endpoint over https returning `{ "totalOwedBaseUnits": "1000000" }` (1 USDC, `decimals: 6`).
3. Run `prove()`. Expect `solvent: true`.
4. Change the endpoint to `"5000000"` (5 USDC) and run it again. Expect `solvent: false`.
5. Inspect both `proof.attestation` objects: check the `data` format and whether your endpoint token appears in the recorded request.

If either result is `error` instead, paste it into an issue: that is exactly the unverified part.

## Before you rely on it

- **Not verified against a live attestor yet.** The Primus calls match the 0.1.19 type definitions, but the package has no API documentation. Run one small mainnet trial first (below) and inspect the result.
- **Primus sends usage reports** to `api.padolabs.org` on mainnet chains and logs them to the console.
- **Use a dedicated read-only token** for the liabilities endpoint: the attestation records the request, and whether headers are blanked is unconfirmed.
- **A proof is not an audit.** It shows an attestor saw your endpoint report a figure at or below your treasury stablecoins at one moment.
- **Node only:** Primus builds a native addon (or uses WASM) and sets `global.WebSocket`.

Full docs, also served to coding agents over MCP: [`@dex-wallet/reserve-docs`](https://www.npmjs.com/package/@dex-wallet/reserve-docs), source in [`packages/reserve-docs/docs`](https://github.com/u4believe/Dex-wallet/tree/main/packages/reserve-docs/docs).
