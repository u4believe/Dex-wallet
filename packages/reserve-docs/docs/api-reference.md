# API reference

> Types and methods exported from @dex-wallet/reserves.

## ReserveProofModule

```ts
new ReserveProofModule(reader: TreasuryReader, cfg: ReserveProofConfig)
```

The constructor validates the configuration and throws `ConfigError` on a
mistake: a non-stablecoin asset, a non-https URL, a bad JSON path, decimals
outside 0–18, or a missing attestation chain or RPC URL.

### prove()

```ts
prove(): Promise<ReserveProof>
```

Runs one proof. **Never throws.** Failures return a proof with `error` set and
`solvent: null`. Concurrent calls share one run.

### assets()

```ts
assets(): Promise<{ assetsTotal: bigint; assets: Array<{ assetId: string; amount: bigint; decimals: number }> }>
```

Reads the configured treasury stablecoins without attesting anything. Throws if
an asset has no treasury balance.

## ReserveProofConfig

| Field | Type | Notes |
|---|---|---|
| `assets` | `string[]` | Registry asset ids, e.g. `'base:USDC'`. Stablecoins only |
| `liabilities` | `LiabilitiesSource` | See `liabilities-endpoint` |
| `attestation.privateKey` | `string \| Secret<string>` | Pays task fees. **Not** a wallet key |
| `attestation.chainId` | `number` | Primus task chain and fee chain: 8453 Base (about 0.000035 ETH per proof) or 56 BNB Chain (about 0.000175 BNB). Others refused. |
| `attestation.rpcUrl` | `string` | RPC for that chain |
| `attestation.timeoutMs` | `number` | Default 120 000 |
| `disclosure` | `'condition' \| 'hash' \| 'reveal'` | Default `'condition'` |
| `maxAgeSeconds` | `number` | Default 3600 |
| `stablecoins` | `string[]` | Accepted symbols. Default `['USDC', 'USDT']` |
| `loadPrimus` | `() => Promise<PrimusRuntime>` | Tests and custom runtimes |

## LiabilitiesSource

```ts
interface LiabilitiesSource {
  url: string                       // https://
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  parsePath: string                 // e.g. '$.totalOwedBaseUnits'
  decimals: number                  // 0–18
}
```

## TreasuryReader

The only wallet surface the module touches. `WalletKit` satisfies it.

```ts
interface TreasuryReader {
  getTreasuryBalances(): Promise<Balance[]>
  readonly registry?: Registry
}
```

## ReserveProof

```ts
interface ReserveProof {
  solvent: boolean | null       // null on error and for 'hash'
  assetsTotal: bigint           // 18-decimal scale
  target: bigint                // in the endpoint's decimals, rounded down
  liabilitiesTotal?: bigint     // 'reveal' only
  liabilitiesHash?: string      // 'hash' only
  assets: Array<{ assetId: string; amount: bigint; decimals: number }>
  attestation: unknown          // the attestor's raw attestation
  attestor?: string
  taskId?: string
  taskTxHash?: string
  reportTxHash?: string
  timestamp: number             // ms
  expiresAt: number             // ms
  error?: string
}
```

## Loader helpers

```ts
isPrimusAvailable(): Promise<boolean>   // never throws, never imports Primus
loadPrimus(): Promise<PrimusRuntime>    // throws PrimusNotInstalledError if absent
class PrimusNotInstalledError extends Error
```

## Underlying Primus calls (signatures checked, behaviour UNVERIFIED)

The module calls `@primuslabs/network-core-sdk` 0.1.19 as:

```
new PrimusNetwork()
init(signer, chainId)                 // signer: an ethers v5 Wallet from Primus's own ethers
submitTask({ address })               // → { taskId, taskTxHash, taskAttestors }
attest({ ...task, address, requests, responseResolves }, timeoutMs)
```

These signatures were checked against the type definitions published in 0.1.19.
Note that `init` takes a **signer**, not a private key, and that this package has
**no `appId` or `appSecret`**: those belong to a different Primus SDK.

**What is still UNVERIFIED:** the package has no API documentation, and these
calls have not been run against a live attestor. In particular, the module reads
the result from the attestation's `data` field as JSON, expecting
`{ "liabilities": "true" }` for a condition. If the real format differs, the
module returns `error: 'unrecognised attestation data format'` rather than
guessing. **Run the small mainnet trial in `checklist` (step 6) and inspect it
before relying on the results.**
