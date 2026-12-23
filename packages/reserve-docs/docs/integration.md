# Integration

> The working code recipe, end to end.

## Minimal setup

```ts
import { createWalletKit } from '@dex-wallet/sdk'
import { ReserveProofModule } from '@dex-wallet/reserves'

const kit = await createWalletKit({ /* your usual config */ })

const reserves = new ReserveProofModule(kit, {
  assets: ['base:USDC', 'tron:USDT'],                 // stablecoins only
  liabilities: {
    url:       'https://api.yourapp.com/internal/liabilities',
    headers:   { authorization: `Bearer ${process.env.LIABILITIES_TOKEN}` },
    parsePath: '$.totalOwedBaseUnits',
    decimals:  6,
  },
  attestation: {
    privateKey: process.env.ATTEST_KEY!,               // NOT the master secret or a relayer/treasury key
    chainId:    8453,                                  // Base mainnet: about 0.000035 ETH per proof
    rpcUrl:     process.env.BASE_RPC!,
  },
  disclosure:    'condition',
  maxAgeSeconds: 3600,
})

const proof = await reserves.prove()
```

The kit is passed as the treasury reader. The module only calls
`kit.getTreasuryBalances()` and reads `kit.registry` to check the assets are
stablecoins. Every asset needs a treasury configured for its chain; a missing
one comes back as `error`.

## Use a separate signing key

`attestation.privateKey` pays Primus task fees and signs task submissions. It
must **not** be the master secret, a relayer key or a treasury key. Fund it with
just enough native coin on the attestation chain (ETH on Base). Keeping it
separate means a compromise of the proof pipeline cannot touch funds.

## Scheduling

Run it on a timer, and match `maxAgeSeconds` to the interval:

```ts
setInterval(() => { void reserves.prove().then(record) }, 60 * 60 * 1000)
```

Each run submits a Primus task and pays its fee. Concurrent `prove()` calls
share one run, so overlapping timers do not pay twice. There is no per-sweep
hook: the wallet SDK never calls this module.

## Disclosure modes

| Mode | What the attestation carries | When to use |
|---|---|---|
| `'condition'` (default) | Whether liabilities `<=` target | Normal case. The liability figure stays private. |
| `'hash'` | A SHA-256 of the figure | You want a commitment you can reveal later. |
| `'reveal'` | The plaintext figure | Only if the number is meant to be public. |

Primus comparison operators are `>`, `>=`, `=`, `!=`, `<`, `<=`, plus `STREQ`,
`STRNEQ`, `SHA256` and `REVEAL_STRING`. The module uses `<=`, `SHA256` and
`REVEAL_STRING` for the three modes.

## Reading the result

```ts
const proof = await reserves.prove()

if (proof.error) {
  // Reporting failed. The wallet is unaffected. Log it and move on.
} else if (proof.solvent) {
  // The attestor confirmed liabilities <= proof.target at proof.timestamp
}
```

`prove()` never throws. A failure returns a proof with `error` set and
`solvent: null`. Check `error` first.

You can read the asset side alone, without attesting anything or paying a fee:

```ts
const { assetsTotal, assets } = await reserves.assets()
```
