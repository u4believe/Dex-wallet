# Developer-Controlled Multi-Chain Wallet SDK — Build Specification

|  |  |  |
| --- | --- | --- |
|  |  |  |
|  |  |  |

Nov 29, 2026 · @Believe

A build spec for an SDK that gives any developer deterministic per-user deposit addresses across EVM, Tron, Solana, Sui and Aptos, derived from a private key the developer alone holds, with sponsored-gas sweeping into a treasury of their choice and no database of its own.

## Verdict: yes, with one compromise and one relabel

Yes. The design works, you can never reach the developer's funds, and the SDK itself needs no database. Two caveats are load-bearing and belong in the README, not in a footnote.

**Why you can never touch it.** Addresses are a pure function of the developer's own secret. The SDK derives, signs and broadcasts inside their runtime, makes no outbound call to any service you run, and ships no telemetry. You hold no key material, no mapping table and no recovery path. A developer who loses their secret loses every user address, and you cannot help them — that is the correct and intended property.

**Why no database is needed.** Three things normally force one, and each is removable:

| What usually needs a DB | How it is removed |
| --- | --- |
| `userId` → address mapping | Deterministic derivation. Pure function of the master secret; recomputed on demand, never stored. |
| "Which deposits have I already seen?" | Sweeping is driven by current on-chain balance, not by deposit history. If balance > threshold, sweep. Idempotent by construction. |
| Duplicate-credit prevention | A unique key (`depositId`, or the sweep transaction hash) in the developer's own balances table, which they already run. |

The chain is the ledger. The treasury's inbound transaction history, where every sender is a deterministically derivable user address, is a complete and auditable record of every deposit ever taken.

**The compromise.** Two things are not DB-free. Relayer nonce ordering needs a lock when more than one sweeper process runs — an in-process mutex if you keep a single sweeper, an optional `NonceStore` if you do not. And the reverse lookup, address → `userId`, is not invertible by design; resolving it means deriving over a known list of user ids, which the developer has anyway.

**The relabel.** "Decentralized" is true about you. It is not true about the developer's end users. They hold no keys, and the developer can move every balance at will. That is custody, plainly. Depending on jurisdiction, operating it is a licensed activity — Nigeria's SEC digital-asset rules and CBN guidance, FinCEN MSB registration plus state licensing in the US, MiCA CASP authorisation in the EU. I am not a lawyer; put this in front of one before you launch, and put a plain custody notice in the SDK's README so no integrator misreads "non-custodial SDK" as "non-custodial product".

**The irreducible risk.** One secret controls every user address and the relayer. Compromise means total loss across every chain at once. Everything in the security section exists to narrow that blast radius; none of it removes the single point of failure.

&#91;embedded content: the money path · 4 stages, 2 keys\]

The only thing that leaves the chain is the credit at the bottom, and that lands in a table the developer already owns.

## Trust model: eight invariants the build must satisfy

These are testable properties, not principles. Each one should have a test that fails the build if it regresses.

1. **No outbound call to any host the developer did not configure.** No analytics, no error reporting, no version check, no default RPC pointing at infrastructure you operate. Enforce it: run the test suite with DNS resolution blocked except to configured endpoints, and fail on any other lookup.
2. **The master secret has exactly one entry point and is never serialised.** Wrap it in a `Secret<T>` box whose `toString`, `toJSON` and Node `inspect` all return `[redacted]`. No log line, error message or stack trace may contain it.
3. **Derivation is a pure function.** `(masterSecret, userId, network) -> address`, with no clock, no randomness and no I/O. Version the path scheme (`DWP-1`) so any future change is explicit and opt-in, never silent — a silent change would strand funds at old addresses.
4. **The SDK persists nothing.** No files, no cache directory, no implicit store. Any in-memory cache is opt-in and bounded.
5. **Signing happens in the developer's process or their KMS.** The SDK never sends a signing request anywhere.
6. **Every mutating operation is idempotent against chain state.** Kill the sweeper mid-sweep, re-run it, and the end state is correct. Preconditions are read from chain, never from local bookkeeping.
7. **No implicit treasury.** If a treasury address is missing for an enabled chain family, construction throws. There is never a fallback address, not even in tests.
8. **Verifiable distribution.** Open source, reproducible build, published npm provenance, so an integrator can confirm the installed artifact matches the git tag.

### Three keys, three roles — keep them separate

| Role | What it does | Recommended custody |
| --- | --- | --- |
| Master derivation secret | Derives every user address. Never needs to hold a balance. | Offline-generated, injected at runtime, ideally never on a developer laptop |
| Relayer | Pays gas, submits sweeps. Holds small hot balances. | Hot key or KMS. Defaults to the master key; separating it is strongly preferred |
| Treasury | Receives everything swept. | Multisig (Safe on EVM, Squads on Solana). Receive-only. Its key is never passed to the SDK |

The SDK must accept a treasury address with no corresponding key, and must never require one. If a developer configures auto-refill of the relayer from treasury, that is a separate opt-in that takes its own signer.

### What the trust model does not cover

It does not make the product non-custodial for end users. It does not protect against a compromised developer machine, a malicious dependency in the host application reading process memory, or a developer who simply takes the funds. Those are outside what an SDK can promise, and the README should say so rather than imply otherwise.

## Key derivation: DWP-1

One secret produces every address on every chain, by hardened derivation only. This is the section to get right first; everything else can be rewritten later, addresses cannot.

### Ingesting the master secret

Two accepted input forms. Both end at a 64-byte seed.

**A — BIP-39 mnemonic** (12 or 24 words, optional passphrase):

```
seed64 = PBKDF2-HMAC-SHA512(NFKD(mnemonic), "mnemonic" || passphrase, 2048 iterations, 64 bytes)
```

**B — raw 32-byte secp256k1 private key** (`0x`-prefixed hex), which is what you described a developer pasting in:

```
seed64 = HKDF-SHA512(ikm = key32, salt = "DWP-1/master-seed", info = "v1", length = 64)
```

The HKDF step matters. It means the pasted key is never itself a user signing key, so a developer can paste a key that already holds funds elsewhere without those funds entering the user address space. The pasted key keeps one job of its own: its EVM address becomes the default relayer, which is the behaviour you asked for and also the practical one — the developer recognises the address and can fund it from the wallet they already use.

### The index pepper

```
pepper32 = HKDF-SHA512(ikm = seed64, salt = "DWP-1/index-pepper", info = "v1", length = 32)
```

The `userId` to path mapping is keyed by this pepper rather than being a bare hash. Two consequences worth having: nobody can enumerate or confirm which address belongs to which `userId` without the secret, and two developers who happen to use the same user ids get unrelated addresses.

### Mapping a userId to path indices

```
h      = HMAC-SHA512(key = pepper32, message = "u|" || utf8(userId))
n96    = big-endian integer of h[0..12]        // 96 bits
i1     = (n96 >> 62) & 0x7FFFFFFF
i2     = (n96 >> 31) & 0x7FFFFFFF
i3     =  n96        & 0x7FFFFFFF
```

Three 31-bit hardened levels give 93 bits of address space. Collision probability is about `N² / 2⁹⁴`: around 5 × 10⁻¹⁵ at ten million users. Two 31-bit levels would have been 62 bits and about 1 in 90,000 at that scale, which is not good enough for money. Use three.

### Paths

Every level is hardened, on both curves. This is deliberate and costs the xpub watch-only mode — see the note below.

| Purpose | Path | Depth |
| --- | --- | --- |
| User deposit address | `m / 44' / coin' / account' / i1' / i2' / i3'` | 6 |
| Relayer (derived) | `m / 44' / coin' / account' / 0'` | 4 |
| Reserved for future system accounts | `m / 44' / coin' / account' / 1'` | 4 |

User paths are depth 6 and system paths depth 4, so the two spaces cannot collide regardless of index values.

| Chain family | Curve | `coin` | Derivation standard |
| --- | --- | --- | --- |
| EVM (all networks share one address) | secp256k1 | 60 | BIP-32, hardened |
| Tron | secp256k1 | 195 | BIP-32, hardened |
| Solana | ed25519 | 501 | SLIP-0010 |
| Sui | ed25519 | 784 | SLIP-0010 |
| Aptos | ed25519 | 637 | SLIP-0010 |

`account` defaults to 0 and is configurable. It is the clean way to run several apps from one secret: different `account`, completely disjoint address space, no extra key management.

Note that Tron gets its own coin type rather than reusing the EVM key. Reusing it would be convenient and would mean one compromise reaches both; separate keys cost nothing.

### Why hardened everywhere, and what replaces watch-only

Non-hardened final levels would let the developer export an xpub to a read-only indexer service that generates deposit addresses without holding the secret. That is a real convenience, and it carries a sharp edge: with BIP-32, an xpub plus **any single** non-hardened child private key lets an attacker recover the parent private key, and from there every user key under it. Since this SDK already needs the secret in process to sign sweeps, the convenience buys little and the exposure is total.

So: hardened only, no xpub export. A read-only service that needs addresses gets them a safer way — `deriveAddressBatch(userIds[])` run once in the privileged process, and the resulting address list handed over. Addresses leak nothing.

### The userId contract — state this in capitals in the README

The `userId` is the address. If it changes, the address changes.

- Normalised as NFC, trimmed, **not** case-folded, then taken as raw UTF-8 bytes.
- Must be immutable and unique for the lifetime of the account: an internal UUID or integer primary key.
- Must **never** be an email address, username, phone number or anything else a user can change. A user who changes their email would otherwise be assigned a new deposit address, and deposits already in flight to the old one would land somewhere the developer is no longer watching.
- Empty rejected; longer than 256 bytes rejected.

Funds at an address derived from an old `userId` are never lost — deriving with that old id recovers the key — but recovering them requires knowing the old id. A developer who rotates user ids must keep the history. The supported answer is: do not rotate.

### Scheme identity and a secret fingerprint

Tag the scheme `DWP-1` and return it from every address call, so a mismatch is detectable rather than silent. Also expose a non-secret fingerprint:

```
fingerprint = first 4 bytes of HMAC-SHA256(key = pepper32, message = "fingerprint")
```

This lets a developer assert in CI or at boot that the configured secret is the same one that generated their existing addresses. A swapped environment variable then fails loudly on startup instead of quietly issuing a fresh set of deposit addresses nobody is watching. Make `expectedFingerprint` a supported config field and throw on mismatch.

### Libraries

Audited, zero-dependency, maintained: `@scure/bip32`, `@scure/bip39`, `@noble/curves` (secp256k1, ed25519), `@noble/hashes` (sha256, sha512, hmac, hkdf, keccak\_256, sha3\_256, blake2b), `@scure/base` (base58, bech32).

SLIP-0010 for ed25519 is not in `@scure/bip32`. Implement it in core rather than adding a dependency — it is roughly thirty lines (HMAC-SHA512 with the key `ed25519 seed`, then hardened-only child derivation) and the SLIP-0010 specification ships its own test vectors, which must be committed as tests.

## Address encoding, per family

Five encodings from two curves. Each adapter implements `publicKeyToAddress` and `validateAddress`, and nothing else touches bytes.

**EVM** — one address, valid on every EVM network in the registry:

```
pub65  = 0x04 || X || Y                    (uncompressed secp256k1)
addr20 = keccak256(pub65[1..65])[12..32]
address = "0x" + hex(addr20), EIP-55 mixed-case checksum applied
```

**Tron** — same shape as EVM, different envelope:

```
addr20   = keccak256(pub65[1..65])[12..32]   (from the Tron-coin key, not the EVM one)
payload  = 0x41 || addr20
checksum = sha256(sha256(payload))[0..4]
address  = base58(payload || checksum)       -> 34 chars, always starts with "T"
```

**Solana**:

```
address = base58(pub32)
```

**Sui**:

```
address = "0x" + hex(blake2b256(0x00 || pub32))     // 0x00 = the ed25519 scheme flag
```

**Aptos**:

```
address = "0x" + hex(sha3_256(pub32 || 0x00))       // 0x00 = single-signer ed25519
```

Always emit the full 66-character form for Sui and Aptos. Accept the legacy zero-trimmed form when parsing an Aptos address a developer supplies, per AIP-40, but never produce it.

### Validation rules

`validateAddress` is called on every treasury address at construction and on every derived address before it is used as a sweep source or destination. It must do real work, not a regex:

| Family | Checks |
| --- | --- |
| EVM | 20 bytes; if the input is mixed-case, the EIP-55 checksum must verify; reject the zero address |
| Tron | base58check checksum verifies; first byte is `0x41`; 21-byte payload |
| Solana | decodes to exactly 32 bytes; the point is a valid ed25519 public key on the curve |
| Sui, Aptos | 32 bytes of hex after `0x` |

### Token account addresses

Two families hold token balances somewhere other than the wallet address, and the sweeper needs these derivations:

- **Solana**: the SPL balance lives in an Associated Token Account, `findProgramAddress([owner, TOKEN_PROGRAM_ID, mint], ASSOCIATED_TOKEN_PROGRAM_ID)`. USDC and USDT on Solana are classic SPL Token program mints, not Token-2022 — the adapter must read the mint's owner program rather than assuming, because a future registry addition may well be Token-2022 and the ATA derivation differs.
- **Aptos**: USDC is a Fungible Asset, not a legacy `Coin`. The balance lives in a primary fungible store, a derived object address from the owner and the metadata object. Read it through the framework view function rather than deriving by hand.
- **Sui** holds coins as owned objects, so there is no single token address: the adapter lists objects by coin type. This matters for sweeping, covered later.
- **EVM and Tron** hold token balances in the token contract's own mapping, keyed by the wallet address. Nothing extra to derive.

## Chain and asset registry

The registry is data, not code branches. Adding a network later must mean adding a record, never editing the sweeper.

### Schema

```ts
type Family = 'evm' | 'tron' | 'solana' | 'sui' | 'aptos'

interface Network {
  id: string                 // 'base', 'bsc', 'arc'
  family: Family
  chainId?: number           // EVM only
  nativeAssetId: string      // 'base:ETH'
  rpc: string[]              // failover order; developer-supplied
  explorer?: string
  finality: { mode: 'tag'; tag: 'finalized' | 'safe' } | { mode: 'confirmations'; blocks: number }
  enabled: boolean
}

interface Asset {
  id: string                 // '<network>:<symbol>' — 'base:USDC', 'bsc:USDT'
  symbol: string
  networkId: string
  kind: 'native' | 'erc20' | 'trc20' | 'spl' | 'sui-coin' | 'aptos-fa'
  address?: string           // contract, mint, coin type or FA metadata object
  decimals: number
  issuance: 'native' | 'bridged' | 'omnichain'
  sweep: { strategies: SweepStrategy[]; minAmount: bigint }
  enabled: boolean
}
```

Asset ids are `<network>:<symbol>`. They are the key everywhere — config, events, the developer's ledger — so they are stable forever once published.

### Enable and disable semantics

`isEnabled(assetId)` resolves as `network.enabled && asset.enabled`. Disabling a network disables every asset under it, by resolution rather than by mutating records, so re-enabling restores the previous per-asset state.

Two rules that matter:

- Disabling a network **never** abandons funds. Derivation is pure and independent of the registry, so addresses still derive and a re-enable can sweep whatever arrived in the meantime. `deriveAddress` must not consult `enabled` at all.
- `getDepositAddresses(userId)` omits a family only when every network in that family is disabled. A developer running EVM only gets exactly one address back, not five with nulls.

Config is frozen after construction. Changing the enabled set returns a new kit instance (`kit.withNetworks({...})`) rather than mutating a live one, so a half-applied config can never be observed mid-sweep.

### Extension API

```ts
registry.extend({
  networks: [defineNetwork({ id: 'avalanche', family: 'evm', chainId: 43114, /* ... */ })],
  assets:   [defineAsset({ id: 'avalanche:USDC', /* ... */ })],
})
```

A new chain *family* — Bitcoin, Stellar, TON — is a new package implementing the `ChainAdapter` interface, registered the same way. Core must contain no `switch` on family name; adapters are looked up from a map.

### Networks

| Network | id | Family | Chain ID | Native | Finality source |
| --- | --- | --- | --- | --- | --- |
| Ethereum | `ethereum` | evm | 1 | ETH | `finalized` tag |
| Base | `base` | evm | 8453 | ETH | `finalized` tag |
| Arbitrum One | `arbitrum` | evm | 42161 | ETH | `finalized` tag |
| Optimism | `optimism` | evm | 10 | ETH | `finalized` tag |
| Polygon PoS | `polygon` | evm | 137 | POL | `finalized` tag |
| BNB Smart Chain | `bsc` | evm | 56 | BNB | `finalized` tag |
| Monad | `monad` | evm | 143 | MON | `finalized` tag |
| Arc | `arc` | evm | 5042 | USDC | `finalized` tag |
| Solana | `solana` | solana | — | SOL | `finalized` commitment |
| Tron | `tron` | tron | — | TRX | 19 blocks |
| Sui | `sui` | sui | — | SUI | checkpoint finality |
| Aptos | `aptos` | aptos | — | APT | committed version |

Monad mainnet is chain ID 143, live since 24 November 2025 ([Monad](https://monad.xyz/about)). Arc mainnet is chain ID 5042, live since 16 September 2026, with USDC as the native gas token ([Arc docs](https://docs.arc.io)).

### Assets — EVM

| Asset id | Contract | Dec | Issuance | Source status |
| --- | --- | --- | --- | --- |
| `ethereum:USDT` | `0xdAC17F958D2ee523a2206206994597C13D831ec7` | 6 | native | Verified on explorer |
| `bsc:USDT` | `0x55d398326f99059fF775485246999027B3197955` | **18** | native | Verified on explorer |
| `polygon:USDT` | `0xc2132D05D31c914a87C6611C10748AEb04B58e8F` | 6 | native | **Confirm with issuer** |
| `arbitrum:USDT` | `0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9` | 6 | native | **Confirm with issuer** |
| `base:USDT` | bridged candidate `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2` | 6 | bridged? | **Blocked — see below** |
| `base:USDC` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 6 | native | Circle docs |
| `arbitrum:USDC` | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` | 6 | native | Circle docs |
| `polygon:USDC` | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` | 6 | native | Circle docs |
| `optimism:USDC` | `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` | 6 | native | Circle docs |
| `monad:USDC` | — | 6 | ? | **Blocked — not confirmed** |
| `arc:USDC` | native gas asset, no contract | 18 native / 6 facade | native | Arc docs — special case below |
| `ethereum:ETH`, `base:ETH`, `arbitrum:ETH`, `optimism:ETH` | native | 18 | native | — |
| `polygon:POL` | native | 18 | native | — |
| `bsc:BNB` | native | 18 | native | — |
| `monad:MON` | native | 18 | native | — |

### Assets — Solana, Tron, Sui, Aptos

| Asset id | Mint / coin type / metadata | Dec | Source status |
| --- | --- | --- | --- |
| `solana:USDC` | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | 6 | Circle docs |
| `solana:USDT` | `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB` | 6 | **Confirm with issuer** |
| `solana:SOL` | native | 9 | — |
| `tron:USDT` | `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` | 6 | Verified on TronScan |
| `tron:TRX` | native | 6 | — |
| `sui:USDC` | `0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC` | 6 | Circle docs |
| `sui:SUI` | `0x2::sui::SUI` | 9 | — |
| `aptos:USDC` | `0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b` | 6 | Circle docs |
| `aptos:APT` | `0x1::aptos_coin::AptosCoin` | 8 | — |

### Five special cases that will cause bugs if missed

1. **Arc's USDC is the native asset.** It pays gas and it is what `eth_getBalance` returns. Model it as `kind: 'native'`, not `erc20`. Two consequences: the only sponsorship route is a gas drip, and that drip is denominated in the same asset being swept, which makes the economic threshold trivially computable. Note the decimals trap — 18 as the native balance, 6 through the ERC-20 facade. Pick one representation at the adapter boundary and convert once, with a test.
2. **BSC USDT has 18 decimals**, not 6. A hardcoded 6 anywhere is a twelve-order-of-magnitude error. Decimals come from the registry and are asserted against chain at startup; never inferred from a symbol.
3. **Base USDT and Monad USDC are blocked** until confirmed against the issuer. The Base candidate above appears on explorers as a *bridged* Tether, which is a different asset with different risk from native USDT. Do not ship either until a human has checked Tether's and Circle's own published lists.
4. **Bridged assets need an explicit opt-in.** `issuance: 'bridged'` assets refuse to enable unless the developer passes `allowBridged: true`. Bridged tokens carry bridge risk and are sometimes deprecated by the issuer; an integrator should make that choice knowingly.
5. **BNB is not BEP-20.** BEP-20 is the token standard on BNB Smart Chain; native BNB is not a BEP-20 token. The registry says network `bsc`, native asset `bsc:BNB`, and `bsc:USDT` is the BEP-20 one. Keep the naming straight in the docs or integrators will send to the wrong place.

### Verification — mandatory, two layers

**At startup**, `verifyRegistry({ mode: 'strict' | 'warn' })` reads every enabled asset from chain and asserts the registry matches: `symbol()`, `decimals()` and a non-zero `totalSupply()` by multicall on EVM; the mint account's decimals and owner program on Solana; `triggerConstantContract` on Tron; `getCoinMetadata` on Sui; the FA metadata view on Aptos. In `strict` mode a mismatch throws before the process serves traffic. Default to `strict` and document why.

**Before any asset is added**, a human runs a cross-check script against the issuers' own published lists — [Circle's USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) and [Tether's transparency page](https://tether.to/en/transparency) — and records the date checked in the registry record. A third-party aggregator is not an acceptable source for an address that will receive money.

## Deposit detection

Separate two questions that get conflated, because they have very different costs:

- **How much is sitting at this address right now?** One RPC call, no history, no state. Cheap on every chain.
- **Which individual transfers arrived?** Log scanning, or an indexer. On EVM, native-asset transfers sent from a contract do not emit logs at all, so answering this properly needs trace access.

Sweeping only needs the first question. Per-transfer crediting needs the second. That asymmetry is the whole reason the zero-database design holds, and it drives the credit policy in the next section.

### Two modes

**RPC-only (default).** No external service, nothing persisted. `getBalances(userId)` reads native balance and token balances at the network's finality block. `scanTransfers` does `eth_getLogs` filtered on the `Transfer` topic with the user address as `to`, over a caller-supplied block range. For native assets in this mode there is no per-transfer view — be explicit about that in the docs rather than quietly returning an incomplete list.

**Indexer adapter (opt-in).** A pluggable interface for real-time push and for per-transfer native detection. One adapter per network, supplied by the developer:

```ts
interface RawTransfer {
  networkId: string; assetId: string
  from: string; to: string; amount: bigint
  txHash: string; eventIndex: number
  blockNumber: bigint; blockHash?: string; timestamp?: number
}

interface IndexerAdapter {
  readonly networkId: string
  getIncoming(p: {
    addresses: string[]; assetIds?: string[]
    sinceCursor?: string; limit?: number
  }): Promise<{ transfers: RawTransfer[]; nextCursor?: string }>

  subscribe?(p: {
    addresses: string[]
    onTransfer: (t: RawTransfer) => void
    onError: (e: Error) => void
  }): Promise<() => void>

  // MUST verify the provider signature over the raw bytes before parsing
  parseWebhook?(req: { headers: Record<string, string>; rawBody: Uint8Array }): Promise<RawTransfer[]>
}
```

Ship `RpcIndexer` for all five families in v1. Add Alchemy (EVM plus Solana), Helius (Solana), TronGrid, Sui fullnode and the Aptos GraphQL indexer as separate optional packages, so nobody installs an SDK that depends on a vendor they do not use.

### Finality gate per network

Crediting happens at finality, not at a block count guess. Prefer the chain's own finality signal where one exists.

| Network | Gate | Note |
| --- | --- | --- |
| Ethereum, Base, Arbitrum, Optimism, Polygon, BSC, Monad, Arc | `finalized` block tag | The honest default |
| Arbitrum, Optimism specifically | `finalized` tracks **L1** finalisation | That is 10 to 20 minutes. `safe` is much faster and weaker; expose it as an explicit per-network override with the risk documented, never as the default |
| Solana | `finalized` commitment | About 32 slots |
| Tron | 19 blocks | Super-representative irreversibility, roughly a minute |
| Sui | Checkpoint inclusion | Certified effects are final; no reorg window |
| Aptos | Committed version | BFT, no reorgs |

### The deposit event

```ts
type DepositId = string   // `${networkId}:${txHash}:${eventIndex}`

interface DepositEvent {
  depositId: DepositId
  userId: string
  address: string            // the user's derived address
  networkId: string
  assetId: string            // 'base:USDC'
  amount: bigint             // base units, never a float
  decimals: number
  from: string
  txHash: string
  blockNumber: bigint
  status: 'pending' | 'confirmed' | 'dropped'
  schemeId: 'DWP-1'
  observedAt: string         // ISO 8601
}
```

Amounts are `bigint` base units throughout the whole SDK. No `number`, no decimal strings, no floating point anywhere near money. Formatting to a human string happens at the edge, once, in a helper.

### Reorgs

At the finality gate there is nothing to handle. A developer who opts into pre-finality crediting for faster UX gets a three-state lifecycle instead: `pending`, then `confirmed`, or else `dropped`. Make this safe at the type level — enabling `creditBeforeFinality` should make the `onDropped` handler a required field, so a developer physically cannot opt into fast credits without writing the reversal path. The default is off.

### Webhook rules — four, all mandatory

1. **Verify the signature over raw bytes**, before any JSON parsing, using the provider's documented scheme. Failure returns 401 and processes nothing.
2. **Treat the payload as a hint, never as truth.** Re-read the transaction from RPC and take the amount, asset and recipient from chain. A webhook body is attacker-supplied data until proven otherwise, and payload-trusting integrations are how this class of system gets drained.
3. **The webhook is not the credit path.** It enqueues a verification job, which then runs the same confirmed-deposit path as polling. One code path to audit, not two.
4. **Reject stale deliveries** outside a configured timestamp window. Replays are already harmless because `depositId` is idempotent, but a bounded window keeps the queue clean.

## Credit policy: why credit-on-sweep is the answer

Two policies, and the choice decides whether you need a database.

|  | Credit on deposit | Credit on sweep (default) |
| --- | --- | --- |
| Trigger | Finalised inbound transfer at the user's address | Finalised inbound at the treasury, from the user's address |
| Needs per-transfer detection | Yes — log scanning, and traces for native assets | No — the sweep result carries everything |
| Speed to credit | Faster by one sweep cycle | Slower by one sweep cycle |
| Idempotency key | `depositId` | Sweep transaction hash |
| Native EVM deposits | Needs an indexer with trace support | Works with no indexer |
| SDK state required | None, but detection is harder | None |

Credit-on-sweep wins because the sweep is something the SDK initiated for a known `userId`. There is no lookup problem at all — the result already knows whose money it was:

```ts
interface SweepResult {
  userId: string
  assetId: string
  strategy: SweepStrategy
  amountSwept: bigint      // left the user address
  amountArrived: bigint    // landed at treasury
  gasCostNative: bigint    // what the relayer spent
  txHashes: string[]       // a drip strategy produces two
  finalized: boolean
}
```

So the credit path is: sweep succeeds, transaction finalises, credit `amountArrived` against `userId`, keyed on the sweep transaction hash. The treasury's own inbound history is then a complete, on-chain, independently auditable record of every deposit the platform ever took. That is as close to "the chain is the database" as this problem allows.

### Who pays the network fee on native deposits

For token sweeps using a sponsored strategy, the relayer pays gas in the native asset and the full token amount arrives: `amountArrived == amountSwept`. Clean.

For native-asset sweeps the fee comes out of the asset being swept, so `amountArrived < amountSwept`. Two options, and this needs to be a deliberate config choice rather than an accident:

- `gasCostBorneBy: 'user'` (default) — credit `amountArrived`. The user bears the network fee on native deposits, which is normal and needs no deposit detection.
- `gasCostBorneBy: 'platform'` — credit the gross deposited amount. This requires deposit detection to be enabled, because the gross figure is only visible at the user's address.

### The idempotency contract

The SDK hands the developer an event with a unique id. The developer's job is one atomic statement that is safe to retry forever. Document exactly this pattern, because the alternative a developer reaches for — read balance, add, write balance — double-credits under retry:

```sql
create table credits (
  credit_id  text primary key,          -- the sweep tx hash, or depositId
  user_id    text        not null,
  asset_id   text        not null,
  amount     numeric(78,0) not null,    -- base units as an integer, uint256 range
  created_at timestamptz not null default now()
);

-- atomic, and a no-op on every retry
begin;
with ins as (
  insert into credits (credit_id, user_id, asset_id, amount)
  values ($1, $2, $3, $4)
  on conflict (credit_id) do nothing
  returning 1
)
update balances b
   set amount = b.amount + $4
  from ins
 where b.user_id = $2 and b.asset_id = $3;
commit;
```

The `from ins` is the whole trick: if the insert conflicted, `ins` is empty and the update touches no rows. `numeric(78,0)`, not `bigint` or `decimal(18,8)` — a uint256 does not fit in a 64-bit integer, and a decimal column invites rounding.

The SDK should ship this as a documented reference implementation for Postgres, MySQL and a KV store, and should not provide a database adapter of its own. Storage is the developer's domain; the SDK's job is to emit a stable id.

### Reconciliation

`reconcile({ userIds, networkId, fromBlock, toBlock })` compares two independently derived figures: the sum of treasury inbounds whose sender is one of the derived addresses for `userIds`, and the sum the developer has credited. Both sides come from sources the developer controls — chain and their own ledger — so a discrepancy is actionable rather than mysterious.

This is also the only place a reverse address lookup is needed, for an unexpected inbound. It is not invertible by design, so resolve it by deriving over the candidate `userId` set, which in a reconciliation context is small. Do not attempt to precompute a full address index for a large user base: ten million users across five families is fifty million derivations, which is tens of minutes of CPU, not a boot step.

## Sweeping and gas sponsorship

Three of the five families support fee sponsorship natively and are straightforward. EVM does not, and Tron does not. Nearly all the difficulty lives in those two.

**One rule above all others: never batch two users into one transaction.** Shared-transaction sweeps destroy the attribution that credit-on-sweep depends on. Concurrency goes at the orchestration layer, one user per transaction.

### EVM strategy resolver

Resolved per `(network, asset)` at first use, cached in memory for the process lifetime, and always by static call — never by trying a transaction and seeing if it reverts. First match wins:

1. **`eip3009`** — `transferWithAuthorization`. The user signs an EIP-712 authorization; the relayer submits it and pays. One transaction, zero native needed at the user address, funds go straight to treasury. USDC supports this on its native deployments. Detect by static-calling `authorizationState(address,bytes32)`. Then **read `DOMAIN_SEPARATOR()` from the token and compare it against the locally computed EIP-712 domain** before signing — USDC's version string differs between chains, and a mismatched domain produces a signature that silently fails to validate. The authorization nonce is 32 random bytes, consumed on-chain, so replay protection needs no local state.
2. **`eip2612`** — `permit` plus a `Sweeper` contract. The user signs a permit naming the Sweeper as spender; the relayer calls `Sweeper.pullWithPermit(...)`, which runs `permit` then `transferFrom(user -> treasury)` in one transaction. Detect by static-calling `nonces(address)` and `DOMAIN_SEPARATOR()`. The Sweeper must be minimal, immutable, non-upgradeable, must take the treasury as a call parameter rather than storing it, and must never hold a balance — it moves funds owner-to-treasury in a single call. Deploy it through the canonical deterministic CREATE2 factory so its address is identical on every chain.
3. **`eip7702`** — delegation. The user signs an authorisation; the relayer submits a type-4 transaction carrying it plus a batched call that moves tokens and native to treasury. One transaction, zero native at the user address, and it works for **any** token including USDT, which is the reason it is in this list. Live on Ethereum, Base, Arbitrum, Optimism, Polygon and BNB Smart Chain since the post-Pectra rollouts; not confirmed on Monad or Arc.
4. **`gasDrip`** — the universal fallback. The relayer sends the user address exactly enough native to cover gas, the user signs the transfer, two transactions in total. Needed wherever none of the above applies.

For native assets there is no strategy question and **no drip is needed**: compute `amount = balance - gasLimit * maxFeePerGas` and self-send that to treasury. If the result is non-positive the deposit is dust; skip it. Dripping native in order to sweep native is a round trip that only loses money.

### Two EIP-7702 rules that are not optional

- **The authorisation `chainId` must be the real chain id, never 0.** A zero-chainId authorisation is valid on every 7702 chain simultaneously and is replayable by anyone who sees it. For a system holding user deposits across six EVM chains, that single field is the difference between working software and a total loss.
- **The delegation persists after the transaction.** Leaving it installed makes later sweeps cheaper, which is the right default, but it means the delegate contract is permanently callable code on a funded address. So the delegate must only execute when invoked by the account itself, and must have no owner, no admin and no upgrade path. Treat it as the highest-risk contract in the system and audit it as such.

### Per-asset mapping

| Asset | Primary | Fallback |
| --- | --- | --- |
| `base:USDC`, `arbitrum:USDC`, `polygon:USDC`, `optimism:USDC` | `eip3009` | `eip2612` → `eip7702` → `gasDrip` |
| `ethereum:USDT`, `bsc:USDT` | `eip7702` | `gasDrip` |
| `polygon:USDT`, `arbitrum:USDT` | detect `eip2612` | `eip7702` → `gasDrip` |
| `monad:USDC` | detect once the address is confirmed | `gasDrip` |
| All native assets, including `arc:USDC` | self-send, net of gas | — |

Arc deserves one note: because USDC is both the asset and the gas token, its sweep is a native self-send and the economic threshold is directly comparable — sweep when balance exceeds gas cost by the configured multiple, in the same unit, no price feed needed.

### CREATE2 forwarder mode — the alternative worth knowing about

Instead of an EOA per user, each user gets a counterfactual CREATE2 address. Sweeping means the relayer deploys a minimal forwarder at that address whose constructor moves the full native and token balances to treasury and self-destructs within the same transaction, which still works post-Cancun because EIP-6780 preserves that case.

| For | Against |
| --- | --- |
| Full sponsorship for every asset, USDT included | Each sweep costs a deployment, roughly 60 to 100k gas, more than a transfer |
| No per-user private key ever exists or enters memory | Deposit addresses are contracts, and some exchanges refuse withdrawals to contract addresses — a real product problem for a deposit system |
| No gas drip, no 7702 dependency, no permit feature detection | Address derivation depends on a factory being deployed at the same address on every chain |

Ship EOA mode in v1. Put forwarder mode behind `addressMode: 'eoa' | 'create2'` as v2, because the exchange-withdrawal objection needs testing against the actual exchanges your users deposit from before it becomes the default.

### Tron

Tron has no fee-payer primitive, so sponsorship means giving the user address resources.

**Energy delegation (preferred).** The relayer stakes TRX once via `FreezeBalanceV2`, then per sweep: `DelegateResourceContract` to the user address, user signs the TRC-20 transfer which consumes the delegated energy, then `UnDelegateResourceContract`. Three transactions, but the relayer's TRX is *staked, not spent* — at volume this is far cheaper than burning TRX, which runs around 13 TRX per USDT transfer. Set `lock: false` on the delegation so undelegation is immediate.

The transfer also consumes bandwidth. Each account has a small free daily allowance that covers roughly one transaction, so delegate bandwidth alongside energy rather than relying on it.

**TRX drip (fallback).** Send TRX, let the user address burn it as fee. Simple, and the right choice only before staking is set up.

Native TRX sweeps need neither: send `balance - estimatedFee`.

### Solana

The cleanest of the five. The relayer is the transaction's `feePayer`; the transaction carries both the relayer's and the user's signatures. One transaction, full sponsorship, and because the relayer pays, the user's entire SOL balance is sweepable to zero.

Three details that matter in production:

- Create the treasury's associated token account idempotently, then transfer, then `closeAccount` on the user's ATA with the reclaimed rent going to the relayer. That recovers about 0.002 SOL per sweep, which meaningfully offsets cost at volume.
- Set a compute unit price. Without a priority fee, sweeps can simply never land during congestion.
- Use versioned transactions and a `finalized` blockhash. If sweeps are queued long enough for blockhash expiry to bite, use a durable nonce account owned by the relayer.

### Sui

Native sponsored transactions. The relayer supplies `GasData` with its own gas coins as payment and itself as owner; the user signs the `TransactionData`, the relayer signs the same bytes as sponsor, and both signatures go up together. Because the sponsor pays, the user's full SUI balance is transferable.

Sui's object model adds two requirements. A USDC balance may be spread across many `Coin<USDC>` objects, so a sweep lists coins by type, merges them, and transfers — paginating for addresses holding many coins. And **a sponsored transaction locks the sponsor's gas coins**: concurrent sweeps must either use distinct gas coins or serialise, or the relayer's objects get locked for an epoch. Build a small gas-coin pool in the Sui adapter and lease from it; this is the trap that bites every Sui sponsorship implementation once.

### Aptos

Fee payer transactions: sender is the user, `fee_payer_address` is the relayer, both sign, the relayer pays. One transaction.

USDC on Aptos is a Fungible Asset, so transfers go through `0x1::primary_fungible_store::transfer`, not the legacy coin module. The primary store is created automatically for the recipient.

One pleasant consequence of Aptos's design: a sponsored transaction consumes the **sender's** sequence number, not the fee payer's. So there is no relayer nonce contention on Aptos and sweeps parallelise freely.

### Dust, griefing and the circuit breaker

An attacker who sends a thousand one-cent deposits can make the sweeper spend far more in gas than it collects. Three layers, all required:

- **`minAmount` per asset**, in base units, in the registry. A hard floor regardless of prices.
- **An economic gate**: skip unless `valueUSD(amount) >= gasCostUSD * minProfitMultiple`, default multiple 3. The price source is a pluggable optional interface; with none configured, fall back to `minAmount` alone rather than guessing a price.
- **A relayer spend cap per hour, per network**, which halts sweeping and raises an alert when breached. This is the control that matters, because the attack runs while nobody is watching. Without it, a dust flood drains the relayer overnight and the first anyone knows is a failed sweep the next morning.

Rate-limit sweeps per address per hour as well, so a single address cannot drive the loop.

## Relayer

By default the relayer is the pasted key's own address, which is what you asked for and also the least surprising thing for an integrator — they can see the address, fund it from the wallet they already use, and watch it on an explorer. Families with a different curve get a derived relayer at `m/44'/coin'/account'/0'`, since a secp256k1 key has no ed25519 equivalent.

```ts
relayer: 'master'                                  // default
// or
relayer: {
  evm:    { signer: kmsSigner },                   // KMS-backed, recommended
  tron:   { privateKey: process.env.TRON_RELAYER },
  solana: 'master',
}
```

### What the relayer must hold, per family

| Family | Holds | Note |
| --- | --- | --- |
| EVM | Native gas on every enabled network, separately | Six enabled networks means six balances to keep topped up |
| Arc | USDC, which is the gas token | Funding and sweeping are the same asset |
| Tron | Staked TRX for energy, plus a little liquid TRX | Staked, not spent — size it to peak concurrency, not to volume |
| Solana | SOL, partly recovered from closed token accounts | Needs a priority-fee budget too |
| Sui | A pool of several SUI gas coins | Coin count, not just balance — see the locking note in the sweep section |
| Aptos | APT | No sequence-number contention as fee payer |

### Nonce handling without a database

| Family | Mechanism | Parallel-safe |
| --- | --- | --- |
| EVM | Sequential nonce per network | No — needs serialisation |
| Tron | Reference block, no nonce | Yes |
| Solana | Recent blockhash, no nonce | Yes |
| Sui | Gas object ownership | No — needs a gas-coin lease |
| Aptos | Sender's sequence number; fee payer consumes none | Yes |

EVM is the only real problem. The design:

- One in-process queue per `(network, relayer)`, nonce seeded from `eth_getTransactionCount(relayer, 'pending')` and incremented locally. Correct and database-free **as long as exactly one sweeper process runs per relayer per network.** Make that a documented deployment constraint, and assert it loudly — a second process silently producing conflicting nonces is a miserable bug to find.
- Expose an optional `NonceStore` interface for developers who must run several processes, with a Redis reference implementation in a separate package. This is the one place the zero-database claim bends, and the docs should say so plainly rather than pretend otherwise.
- Handle stuck transactions: track the submitted nonce, and if it is not mined within a configured number of blocks, resubmit the same nonce with a higher fee. Never skip a nonce — one gap stalls every subsequent sweep on that network until it is filled.

### Health and circuit breaking

```ts
interface RelayerHealth {
  networkId: string
  address: string
  gasBalance: bigint
  estimatedSweepsRemaining: number
  tron?: { energyAvailable: number; stakedTrx: bigint }
  sui?: { gasCoinCount: number; gasTotal: bigint }
  status: 'ok' | 'low' | 'critical'
  spentLastHour: bigint
}
```

`getRelayerHealth()` returns one of these per enabled network. Emit `relayer.low` and `relayer.critical` events at configurable thresholds, and stop sweeping at `critical` rather than burning through retries on transactions that cannot pay. Combined with the hourly spend cap from the dust section, this is what keeps an unattended sweeper from doing damage.

Auto-refill from treasury is off by default and takes its own signer when enabled. The treasury should be a multisig whose key never touches the SDK, which means auto-refill and good treasury hygiene are in tension — let the developer choose, and default to the safe side.

### The Signer interface, and the one mitigation worth building

```ts
interface Signer {
  readonly address: string
  signTransaction(payload: Uint8Array): Promise<Uint8Array>
  signMessage?(digest: Uint8Array): Promise<Uint8Array>
}
```

The relayer can be a KMS or HSM signer, and should be. **User keys cannot**, because they are derived rather than stored, so the master seed is necessarily in process memory whenever a sweep is signed. That is the irreducible exposure named at the top of this document.

There is one mitigation that genuinely helps, and it is worth building into the SDK's recommended topology: run derivation and sweep signing in a **separate minimal signer service** whose only API is "sign a sweep for `userId` on `network` for `asset`", and which hard-codes the treasury as the only possible destination. The main application then holds no secret at all, and a compromise of the application cannot redirect user funds — the worst it can do is make the signer sweep money to the treasury, which is where it was going anyway. Ship this as a reference deployment, a small HTTP or gRPC service in the repo, not just a paragraph of advice.

## Public API

One factory, one frozen config object, and methods split cleanly into pure derivation and everything that touches the network. A developer should be able to read this surface once and know what is safe to call in a request handler.

```ts
const kit = createWalletKit({
  // identity
  masterSecret: process.env.MASTER_SECRET!,     // mnemonic or 0x-hex key
  expectedFingerprint: 'a91c3f04',              // throws on mismatch; set this in production
  account: 0,                                   // address-space separation for multi-app

  // destinations — required for every enabled family, no defaults
  treasury: {
    evm:    '0x...',
    tron:   'T...',
    solana: '...',
    sui:    '0x...',
    aptos:  '0x...',
  },

  relayer: 'master',

  // what is on
  networks: {
    ethereum: { rpc: [process.env.ETH_RPC!] },
    base:     { rpc: [process.env.BASE_RPC!] },
    solana:   { rpc: [process.env.SOL_RPC!] },
    // absent means disabled
  },
  assets: { 'base:USDT': { enabled: false } },  // per-asset override within an enabled network
  allowBridged: false,

  // behaviour
  creditPolicy: 'on-sweep',                     // 'on-sweep' | 'on-deposit'
  gasCostBorneBy: 'user',                       // 'user' | 'platform'
  addressMode: 'eoa',                           // 'eoa' | 'create2' (v2)
  registryVerification: 'strict',               // 'strict' | 'warn' | 'off'

  limits: {
    minProfitMultiple: 3,
    relayerSpendPerHour: { base: 10n ** 17n },
    sweepsPerAddressPerHour: 4,
  },

  indexers: { base: alchemyIndexer({ key: process.env.ALCHEMY_KEY! }) },
  priceSource,                                  // optional; without it, minAmount alone gates
  logger,                                       // never receives secret material
})
```

### Pure — synchronous, no I/O, safe anywhere

```ts
kit.getDepositAddresses(userId): Record<Family, string>
kit.getDepositAddress(userId, networkId): string
kit.deriveAddressBatch(userIds: string[]): Array<{ userId: string; addresses: Record<Family, string> }>
kit.getRelayerAddresses(): Record<Family, string>
kit.fingerprint(): string
```

### Read

```ts
kit.getBalances(userId, opts?: { networkIds?: string[] }): Promise<Balance[]>
kit.getTreasuryBalances(): Promise<Balance[]>
kit.scanTransfers(p: { addresses: string[]; assetIds?: string[]; sinceCursor?: string }): Promise<{ transfers: RawTransfer[]; nextCursor?: string }>
kit.getRelayerHealth(): Promise<RelayerHealth[]>
kit.verifyRegistry(): Promise<RegistryReport>
```

### Sweep

```ts
kit.estimateSweep(userId, assetId): Promise<SweepPlan>
kit.sweep(userId, opts?: { networkId?: string; assetId?: string; dryRun?: boolean }): Promise<SweepOutcome[]>
kit.sweepAll(p: { userIds: string[]; concurrency?: number; dryRun?: boolean }): AsyncIterable<SweepOutcome>
```

Bulk sweeping never throws per address. It yields a discriminated union, so one unavailable RPC or one dust balance does not abort a run over ten thousand users:

```ts
type SweepOutcome =
  | { status: 'swept';   userId: string; assetId: string; result: SweepResult }
  | { status: 'skipped'; userId: string; assetId: string; reason: 'dust' | 'below-profit-threshold' | 'rate-limited' | 'zero-balance' }
  | { status: 'failed';  userId: string; assetId: string; error: SweepError; retryable: boolean }
```

`dryRun` returns the complete plan — chosen strategy, gas estimate, the amounts that would move, and the transactions that would be broadcast — without sending anything. For a system that moves other people's money this is not a convenience; it is how an integrator convinces themselves the thing works before pointing it at mainnet. Make it a first-class path with its own tests, not an afterthought.

### Watch and reconcile

```ts
kit.watch(p: {
  userIds: string[] | (() => AsyncIterable<string>)
  onDeposit?: (e: DepositEvent) => Promise<void>
  onSweep?:   (r: SweepResult) => Promise<void>
  onDropped?: (e: DepositEvent) => Promise<void>   // required when creditPolicy is 'on-deposit'
  onError:    (e: Error) => void
  intervalMs?: number
}): Promise<() => Promise<void>>

kit.handleWebhook(networkId: string, req: { headers: Record<string, string>; rawBody: Uint8Array }): Promise<DepositEvent[]>
kit.reconcile(p: { userIds: string[]; networkId: string; fromBlock: bigint; toBlock: bigint }): Promise<ReconcileReport>
```

Handlers are awaited and retried with backoff. If a handler throws, the SDK must not advance past that event — the developer's credit write failing is exactly the case where silently continuing loses money.

### Errors

Typed classes, each with a stable machine-readable `code`, and none of them ever carrying secret material in the message or the stack: `ConfigError`, `FingerprintMismatchError`, `RegistryVerificationError`, `StrategyUnavailableError`, `InsufficientRelayerFundsError`, `NonceStalledError`, `IndexerError`. Add a redaction test that constructs every error type with a known secret in scope and asserts the serialised form does not contain it.

## Packages and publishing

pnpm workspaces, changesets for releases, Foundry for the contracts.

```
packages/
  core/              derivation, registry, types, errors — no network code at all
  chain-evm/
  chain-tron/
  chain-solana/
  chain-sui/
  chain-aptos/
  contracts/         Sweeper.sol, SweepDelegate.sol, Forwarder.sol + factory (Foundry)
  indexer-alchemy/
  indexer-helius/
  indexer-trongrid/
  nonce-redis/
  signer-service/    the reference minimal signer from the relayer section
  sdk/               createWalletKit; the package integrators install
  cli/               derive, verify-registry, sweep --dry-run, relayer-health
examples/
  express-deposit-api/
  sweeper-worker/
```

Five rules that keep this publishable rather than merely working:

1. **`core` imports nothing that does I/O.** Only `@noble/*` and `@scure/*`. Enforce it with a dependency rule in CI, not a convention — derivation code that can reach the network is derivation code that can leak a key.
2. **Chain adapters are optional peer dependencies of `sdk`.** An integrator who only wants EVM should not install `@solana/web3.js` and the Sui and Aptos clients. That is several megabytes and a much wider supply-chain surface for no benefit.
3. **A derivation change is always a major version, and bumps the scheme id.** `DWP-1` to `DWP-2` never happens silently. Addresses are the one thing in this system that cannot be migrated after funds are in flight.
4. **`bigint` for every amount, in every public type.** No `number`, no decimal strings. A single `number` in a money path is a rounding bug waiting for a large deposit.
5. **Publish with provenance.** `npm publish --provenance`, 2FA enforced on the org, a committed lockfile, and `--ignore-scripts` in CI installs. An integrator should be able to verify the published tarball came from the tagged commit, which is also what makes the trust claim in the second section checkable rather than rhetorical.

Target Node 20+, dual ESM and CJS through an `exports` map, no top-level `await`. TypeScript strict with `noUncheckedIndexedAccess`, and no `any` anywhere in a public type.

On licensing: Apache-2.0 is the right default for infrastructure of this kind, because the explicit patent grant is what makes companies comfortable depending on it. MIT is fine if adoption is the only goal. BUSL would let you stop a competitor offering it as a hosted service, but it also stops exactly the adoption an SDK needs, and for a library whose selling point is "you can verify we cannot touch your keys", a non-open licence works against the pitch.

## Security requirements

The trust invariants in the second section are about what the SDK owes its integrators. These are about not losing money.

### The three that matter most

1. **Assert the destination in the signing path.** Before any signature is produced, assert that the recipient equals the configured treasury for that family. Not in the planner — in the signer, as the last thing before the key is used. Every realistic path to mass theft in this architecture ends with a sweep signed to an attacker's address, and this one check closes all of them at once. In the reference signer service, the treasury is hard-coded and cannot be overridden by the caller.
2. **Allowlist the contracts the sweeper may call.** Only registry token addresses, the `Sweeper`, and the 7702 delegate. Check the calldata target before signing. This is defence in depth against a corrupted or tampered registry, which is otherwise a complete bypass of everything else.
3. **Require checksummed EVM addresses in config, and reject all-lowercase.** A typo or a clipboard-swapping malware substitution in a treasury address is the most boring way to lose everything, and the EIP-55 checksum catches it for free. Same idea on Tron: base58check already does it, so just verify rather than trust.

### Scoping signed authorisations

- **EIP-2612 permits** use the exact amount and a short deadline, five minutes or so. Never `type(uint256).max`, never a distant deadline. A permit is a bearer instrument until it expires.
- **EIP-3009 authorisations** use a narrow `validAfter`/`validBefore` window and a random 32-byte nonce.
- **EIP-7702 authorisations** carry the real chain id, as stated earlier. The delegate executes only when the account calls itself, has no owner, no admin and no upgrade path.
- Verify the EIP-712 domain against the token's own `DOMAIN_SEPARATOR()` before signing anything, every time a new token is added.

### Poison tokens and unlisted assets

Anyone can send any token to any address. The sweeper must sweep **only** registry assets, and an indexer or webhook must never be able to introduce an asset that is not in the registry. Unlisted balances are reported, never acted on. This also means an airdropped malicious token with a reverting `transfer` cannot wedge the sweep loop, because the loop never touches it.

### Secret handling

- Never pass the master secret as a command-line argument — it is visible in `ps` to every process on the host. Accept it from an environment variable, a file descriptor, or a KMS, and document that order of preference.
- Hold key material in `Uint8Array` and overwrite it after use. Be honest in the docs that Node cannot reliably zero a `string`, and that the config entry point necessarily receives one, so a heap dump of the process is game over. That is a reason to run the signer service separately, not a reason to pretend otherwise.
- Logging uses a redaction **allowlist** — only named fields are logged — rather than a denylist that a new field can slip past.

### What this system does not give you: privacy

Every sweep publicly links a user deposit address to the treasury, and every user's address to every other user's, through that shared destination. On-chain observers can enumerate the platform's entire deposit flow. Nothing here is private, and the README should say so, because integrators in some markets will assume otherwise and that assumption can put their users at risk.

### Before mainnet

The contracts need an external audit, and the 7702 delegate needs it most — it is permanently installed code executing with a funded account's authority. Ship a written threat model in the repository alongside it, and run dependency review plus a lockfile audit in CI on every pull request.

## Testing

### Derivation — get this independently confirmed before anything else is built

Commit a golden vector file: one fixed test mnemonic marked in capitals as never to be funded, three sample `userId` values, and the expected address on all five families for each. Then confirm those addresses **once, by hand, against each chain's own official SDK** — `ethers` for EVM, `tronweb` for Tron, `@solana/web3.js` for Solana, `sui keytool` for Sui, the `aptos` CLI for Aptos. Not against a wallet UI: a wallet will not derive a custom hardened path, and agreeing with your own implementation proves nothing.

Also commit the SLIP-0010 specification's own test vectors as unit tests for the ed25519 derivation.

Property tests, over at least a million generated `userId` values: derivation is deterministic across runs and processes; no two ids collide; every path index stays within the hardened range; and unicode ids normalise consistently — include emoji, combining characters, and the same string in NFC and NFD, which must produce the same address.

### Chains

| Family | Environment |
| --- | --- |
| EVM | Anvil forks of each enabled network, pinned to a fixed block so results are deterministic |
| Solana | `solana-test-validator` |
| Sui | Sui localnet |
| Aptos | Aptos localnet |
| Tron | `tron-quickstart` in Docker, then Nile testnet |

For each EVM strategy: fund a derived address with the token on a fork, run the sweep, assert the treasury balance moved by the exact expected amount and that the user address holds no remaining token. Run it for every `(network, asset, strategy)` pair in the registry, not just one representative case — the differences between USDC deployments are exactly where this breaks.

### Adversarial suite — each of these is a test, not a review item

| Attack or fault | Expected behaviour |
| --- | --- |
| Flood of dust deposits | Circuit breaker trips, relayer spend stays under the hourly cap |
| Duplicate webhook delivery | Exactly one credit |
| Forged webhook signature | Rejected, nothing processed |
| Webhook reporting an inflated amount | On-chain re-verification wins; the chain amount is credited |
| Reorg before the finality gate | No deposit event emitted at all |
| Airdropped token whose `transfer` reverts | Ignored; sweep loop continues |
| Nonce gap on an EVM relayer | Stall detected, same nonce resubmitted at a higher fee |
| Treasury configured as a user's own derived address | Construction throws |
| Sweep built with a non-treasury destination | Signer refuses before signing |
| Registry decimals disagreeing with chain | `strict` mode throws at startup |
| EIP-7702 authorisation with `chainId: 0` | Throws when the authorisation is constructed |
| Master secret present in any serialised error | Redaction test fails the build |

### Before mainnet

Run the complete loop on testnets — Sepolia, Base Sepolia, Solana devnet, Nile, Sui testnet, Aptos testnet — for at least a week, with deposits arriving at irregular intervals and the sweeper restarted mid-run several times. The restarts are the point: crash-and-resume is where idempotency claims get tested honestly, and a system that only works when it stays up has not been tested at all.

## Build order

Nine phases. Each one has a condition that must hold before the next starts; a coding agent should treat these as gates, not suggestions.

1. **P0 — Derivation core.** The `core` package: DWP-1, HKDF ingestion, BIP-32 and SLIP-0010, the index mapping, the fingerprint, address encoding for all five families, `validateAddress`. *Gate:* golden vectors independently confirmed against each chain's official SDK; SLIP-0010 spec vectors pass; property tests over a million ids pass; `core` has no I/O dependency. **Nothing else begins until this gate is met** — every later phase assumes these addresses are correct, and correcting them after funds arrive is not possible.
2. **P1 — Registry and resolver.** Schema, the enable/disable cascade, the extend API, `verifyRegistry` against chain. *Gate:* disabling a network hides its assets and leaves derivation untouched; a deliberately wrong decimals entry throws in `strict` mode.
3. **P2 — EVM read path.** Balances, `scanTransfers`, the finality gate, address validation at the boundary. *Gate:* balances match a block explorer for a funded address on three networks, including one with a non-6-decimal token.
4. **P3 — EVM sweeps.** Build them in this order: native self-send, then `gasDrip` for tokens, then `eip3009`, then `eip2612` with the Sweeper contract, then `eip7702`. Start with the drip even though it is the worst strategy — it is universal, it needs no feature detection and no contract deployment, and it gets the whole pipeline end-to-end testable in days rather than weeks. Optimise after it works. *Gate:* fork tests green for every `(network, asset, strategy)` pair in the registry; `dryRun` output matches what execution actually does, asserted by comparing the plan to the receipts.
5. **P4 — Solana.** Fee-payer sponsorship, idempotent treasury ATA creation, closing the user ATA with rent to the relayer, priority fees. *Gate:* a user's full SOL balance sweeps to zero; reclaimed rent is observable in the relayer balance.
6. **P5 — Tron.** Energy staking and the three-step delegate, transfer, undelegate; bandwidth delegation; TRX drip as fallback. *Gate:* a USDT sweep completes on Nile with the user address holding zero TRX throughout.
7. **P6 — Sui and Aptos.** Sponsored transactions on both, Sui coin merging and the relayer gas-coin pool, Aptos fungible-asset transfers. *Gate:* several concurrent Sui sweeps complete without locking the relayer's gas objects.
8. **P7 — Orchestration.** The watch loop, credit-on-sweep, the idempotency contract, the EVM nonce queue, relayer health, the spend circuit breaker, `reconcile`. *Gate:* the full adversarial suite is green, including the crash-and-resume test with the sweeper killed mid-sweep.
9. **P8 — Everything an integrator touches.** Indexer adapters, the reference signer service, the CLI, the two examples, the README with the custody notice, and publishing. *Gate:* webhook forgery and replay tests green; the signer service refuses a non-treasury destination; published packages carry npm provenance.

P4 through P6 are independent of each other and can run in parallel once P0 to P2 are done. P3 is the long pole, so if work is being split, start it first and run Solana alongside it — Solana is the quickest family to get fully working and gives you a complete end-to-end demo early, which is worth a lot when the EVM work is still in pieces.

## Open decisions and accepted risks

### Decisions that change the build

| # | Decision | Recommendation | Why it matters |
| --- | --- | --- | --- |
| 1 | EOA addresses or CREATE2 forwarders | EOA for v1 | Forwarders remove per-user keys entirely, but deposit addresses become contracts and some exchanges refuse withdrawals to those. Do your users deposit from exchanges? If so, test that before committing |
| 2 | Credit on sweep or on deposit | On sweep | On deposit is faster by one sweep cycle and costs you the zero-database property for native assets |
| 3 | What triggers a sweep | User-initiated for a billing product | Polling every user address costs RPC calls that scale with your user count. A billing flow where the user says "I've paid" is cheaper and more responsive than either polling or webhooks |
| 4 | `base:USDT` and `monad:USDC` | Drop from v1 unless needed | Both are unconfirmed. If you need them, send me the issuer-published addresses and I will finish those registry rows |
| 5 | Arc in v1 | Defer | USDC-as-gas is a separate code path for one asset. Worth having, not worth blocking v1 |
| 6 | Who pays gas on native deposits | User | Platform-pays requires deposit detection, which pulls an indexer into the critical path |
| 7 | Relayer key separate from master | Separate, once volume is real | Same key is simplest and is the default, but it means a hot key that signs constantly is also the key that derives every user address |
| 8 | Licence | Apache-2.0 | Patent grant is what makes companies comfortable depending on it |
| 9 | Multi-tenant via `account` in v1 | Yes — it is nearly free | One secret, several apps, disjoint address spaces. Cheap now, awkward to retrofit |

### Risks you are accepting

- **One secret, total loss.** Compromise of the master secret drains every user address on every chain simultaneously. The separate signer service narrows the blast radius; nothing removes it.
- **Custodial for end users, with licensing exposure.** Covered at the top. Get counsel on this before launch, not after.
- **No privacy.** Every deposit is publicly linkable to the treasury and therefore to every other user.
- **One sweeper process per EVM relayer per network**, unless you adopt the optional Redis nonce store. This is the one place the no-database claim bends.
- **The 7702 delegate is permanently installed code** on funded addresses. It is the highest-risk contract in the system and needs the most audit attention.
- **Bridged assets, if enabled**, carry bridge risk and can be deprecated by the issuer.

### What I would do next

Tell me which way you want decisions 1, 2, 3 and 7, and I will write P0 and P1 — the derivation core, the golden vector file, and the registry — as working TypeScript, since those two phases are the gate on everything else and the part where a mistake is unrecoverable.
