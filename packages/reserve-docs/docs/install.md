# Installation

> How to install the optional module, and why Primus must stay out of the wallet's dependency tree.

## For developers who want reserve proofs

```bash
npm install @dex-wallet/reserves @primuslabs/network-core-sdk
```

`@dex-wallet/reserves` is the module. `@primuslabs/network-core-sdk` (written
against 0.1.19) is the attestation client it drives.

## For developers who do not

Install nothing. The wallet SDK does not use either package and never tries to
load them.

## Why Primus is an optional peer dependency

`@primuslabs/network-core-sdk` has properties that make a hard dependency
unacceptable for a published SDK:

1. **It runs an install script that builds a native addon** with `node-gyp`. In
   0.1.19 the build only runs on macOS arm64 and Ubuntu; other systems fall back
   to a slower WASM build. Where the build runs, a working toolchain is needed.
2. **It assigns `global.WebSocket` when imported.** That breaks runtimes that
   expose `WebSocket` as a getter-only property; Next.js's server runtime is a
   documented case. Running it in a child process is a known workaround.
3. **It brings a large dependency tree:** ethers v5, `@solana/web3.js`, `jsdom`
   and others.
4. **It sends usage reports** on mainnet chains. See `caveats`.

All of this would land on developers who never use reserve proofs. Hence a
separate package, an optional peer dependency, and a dynamic import.

## Runtime requirements

- Node.js 20 or later.
- A plain long-running Node process. **Not** edge, **not** serverless, **not**
  the browser.
- If your CI installs with `--ignore-scripts`, the native addon is not built and
  Primus uses its WASM fallback.

## TypeScript

The module loads Primus through a variable specifier, so `tsc` never tries to
resolve it: a project without Primus installed still type-checks. No shim file
is needed.

## Checking availability at runtime

```ts
import { isPrimusAvailable } from '@dex-wallet/reserves'

if (await isPrimusAvailable()) {
  // Primus can be resolved
}
```

`isPrimusAvailable()` never throws and does not import Primus. A proof run
without Primus returns `error` naming the install command.

## The ethers copy

Primus checks the signer with `instanceof` against **its own** ethers v5. The
module builds the signer from that copy, so an app using ethers v6 is fine.
