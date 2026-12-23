# Liabilities endpoint

> What the developer's own API must return, and why the format is strict.

The liabilities endpoint is the developer's own API reporting the total owed to
users. It is the thing zkTLS actually attests. See `overview` for why this side,
not the asset side, needs proving.

## Required response shape

Return an **integer string in base units**:

```json
{ "totalOwedBaseUnits": "4210995000" }
```

## Not a decimal

```json
{ "totalOwed": "4210.995" }   // WRONG
```

Comparison operators work on the parsed field as returned. Integers remove any
ambiguity about how a decimal string compares or parses later. With
`disclosure: 'reveal'` the module rejects a non-integer figure.

Convert to base units on the server, before responding.

## Configuration

```ts
liabilities: {
  url:       'https://api.yourapp.com/internal/liabilities',
  method:    'GET',                                       // default GET
  headers:   { authorization: `Bearer ${TOKEN}` },
  parsePath: '$.totalOwedBaseUnits',
  decimals:  6,
}
```

- `url` must be `https://`.
- `parsePath` is a JSON path into the response body, starting with `$.`.
- `decimals` is what the endpoint reports in. For USDC/USDT base units, `6`.

## Use a dedicated token

The attestation records the request: URL, method, headers and body. Whether
header values are kept or blanked has **not** been confirmed against a live
attestor. Until you have checked a real attestation, assume the token could
become public if the attestation is published, and:

- use a token that can only read this one endpoint;
- use it for nothing else;
- rotate it if you publish attestations.

## Reachability

The attestor takes part in the TLS session with your endpoint. In Primus's proxy
mode the attestor connects to it directly, so the endpoint cannot sit on a
private network. Confirm which mode your runs use before locking the endpoint
down by IP.

## Scale alignment

Assets are summed on an 18-decimal scale. The target is scaled down to the
endpoint's decimals, rounding **down**, so rounding never works in the
developer's favour:

```ts
const target = assetsTotal / 10n ** BigInt(18 - liabilities.decimals)
```

If your endpoint reports in a different precision from your tokens, set
`decimals` to match the endpoint.

## Endpoint hygiene

- Keep it authenticated and stable.
- Return only the aggregate. No per-user data: anything extra widens what the
  attestor sees.
- Make it cheap. It is called on every proof run.
- Count only liabilities the treasury is meant to cover. Deposits not yet swept
  are still at user addresses, not in the treasury; see `caveats`.
