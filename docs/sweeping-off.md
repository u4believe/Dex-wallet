# Sweeping on and off, and running without a treasury

## The rules

| Configuration | What happens to deposits |
| --- | --- |
| **No treasury** for a family (e.g. `treasury: {}`, or no `solana` entry) | **Never swept.** Deposits stay at each user's own derived address. The kit still derives addresses, reads balances and detects deposits. |
| Treasury set (default) | Swept to the treasury, sponsored by the relayer. |
| Treasury set, `sweeping: 'off'` (or `kit.setSweeping('off')`) | Not swept while off; deposits stay at the user addresses. Switch back on at any time. |

There is **never a fallback destination.** With no treasury, nothing goes to the relayer, the master key's address, or any other derived address.

```ts
const kit = await createWalletKit({
  masterSecret, networks,
  treasury: { evm: '0xSafe…' },          // solana omitted → solana deposits stay put
  sweeping: { base: 'off' },             // optional: start with base switched off
  creditPolicy: 'on-deposit',            // required if any enabled family has no treasury (see below)
})

kit.getSweeping()                        // { base: 'off', ethereum: 'on', solana: 'no-treasury' }
kit.setSweeping('on', { networkId: 'base' })   // any time; applies from the next sweep
kit.setSweeping('off')                         // everything off
const withSol = await kit.withTreasury({ solana: 'SquadsVault…' })   // a NEW kit that can sweep solana
```

`setSweeping('on')` on a network without a treasury throws; use `withTreasury` first. In-flight sweeps always finish; the switch applies from the next one.

## Crediting

- **`creditPolicy: 'on-sweep'` (default).** Switching sweeping off only **delays** credits: they are made when the sweep happens, so nothing is lost or doubled. But a family with **no treasury is never swept**, so its deposits would never be credited. `watch()` therefore refuses credit-on-sweep while any enabled family lacks a treasury.
- **`creditPolicy: 'on-deposit'`.** Deposits are credited as they are detected, at finality, keyed on `depositId`, whether or not they are ever swept. Use this when deposits stay at user addresses.
  - Detection needs per-transfer visibility. In RPC-only mode, **EVM and Tron native coins** and **Aptos** cannot be seen per transfer.
  - Configure an indexer to fill the gap: `@dex-wallet/indexer-alchemy`, `indexer-trongrid` or `indexer-aptos`. `watch()` falls back to it automatically.
  - Without one, `watch()` emits a `deposit.notCovered` event naming the assets it cannot see, instead of silently missing them.

## Reaching funds that stay at user addresses

Every user address's private key is re-derivable from the **master secret** plus that user's **`userId`**, with the same `account` (and passphrase, if any). Keep your user id list: an address cannot be turned back into a `userId`.

1. **Sweep on demand (recommended; no key leaves the process).** Add a treasury and sweep one user or everyone. The relayer pays the gas.
   ```ts
   const k = await kit.withTreasury({ evm: '0xSafe…' })
   await k.sweep(userId)
   ```
   From the command line: `dex-wallet sweep <userId> --execute --config cfg.json` (with a treasury in the config).
2. **Sign directly in code.** `@dex-wallet/core` gives you each address's key inside a callback, wiped afterwards. Use it with ethers, `@solana/web3.js` and so on.
   ```ts
   import { Dwp1Keyring } from '@dex-wallet/core'
   const keyring = Dwp1Keyring.fromMasterSecret(process.env.MASTER_SECRET!, { expectedFingerprint })
   await keyring.withUserKey(userId, 'evm', async (k) => {
     const wallet = new ethers.Wallet(ethers.hexlify(k.privateKey), provider)
     await wallet.sendTransaction({ to, value })   // this address needs its own gas
   })
   ```
3. **Import into a wallet app.** Wallet apps cannot reproduce the SDK's derivation path (six hardened levels) from your mnemonic, so they need that address's **raw private key**. The SDK deliberately has no export command. If you need one, derive it as in (2) and handle it like any production key. Every level is hardened, so one exported key controls only that one address; it cannot lead back to the master secret or to other users.

**Gas:** an address that holds only tokens (USDC/USDT on EVM or Tron) needs native gas before it can move them. That is exactly what sweeping with relayer sponsorship provides, and why route (1) is the easiest.

**Privacy upside:** while deposits stay at user addresses, nothing links your users to each other on chain. A sweep does link each address to the shared treasury.
