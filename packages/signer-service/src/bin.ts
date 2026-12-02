#!/usr/bin/env node
/**
 * dex-wallet-signer — run the reference signer service.
 *
 * Configuration comes from the environment (and the secret optionally from a
 * file descriptor). NEVER pass the master secret on the command line: argv is
 * visible to every process on the host via `ps`.
 *
 *   SIGNER_SECRET_FD=3            read the master secret from fd 3 (preferred), or
 *   MASTER_SECRET=...             from the environment
 *   EXPECTED_FINGERPRINT=a91c3f04 required: a swapped secret fails at boot
 *   SIGNER_AUTH_TOKEN=...         ≥ 32 chars, shared with the calling app
 *   TREASURY_EVM / TREASURY_SOLANA / TREASURY_TRON / TREASURY_SUI / TREASURY_APTOS
 *   NETWORKS_JSON='{"base":{"rpc":["https://..."]}}'
 *   RELAYER_KEY_EVM_FD=4 / RELAYER_KEY_EVM=...   optional, per family (EVM, SOLANA, TRON, SUI, APTOS):
 *                                 your own relayer key instead of the one derived from the master secret
 *   PORT=8787  HOST=127.0.0.1
 */
import { readFileSync } from 'node:fs'
import { Secret } from '@dex-wallet/core'
import { createWalletKit, type RelayerChoice } from '@dex-wallet/sdk'
import { createSignerService } from './index.js'

const env = process.env
const need = (k: string) => {
  const v = env[k]
  if (!v) { console.error(`missing ${k}`); process.exit(2) }
  return v
}
if (process.argv.slice(2).some((a) => /secret|mnemonic|0x[0-9a-f]{64}/i.test(a))) {
  console.error('refusing to start: a secret-looking value was passed on the command line (visible in ps)')
  process.exit(2)
}
async function main(): Promise<void> {
  const secret = env.SIGNER_SECRET_FD ? readFileSync(Number(env.SIGNER_SECRET_FD), 'utf8').trim() : need('MASTER_SECRET')
  delete env.MASTER_SECRET // do not leave it in this process's environment for children to inherit

  const treasury = Object.fromEntries(
    (['evm', 'solana', 'tron', 'sui', 'aptos'] as const).flatMap((f) => (env[`TREASURY_${f.toUpperCase()}`] ? [[f, env[`TREASURY_${f.toUpperCase()}`]!]] : [])),
  )
  const relayer: Record<string, RelayerChoice> = {}
  for (const f of ['evm', 'solana', 'tron', 'sui', 'aptos'] as const) {
    const name = `RELAYER_KEY_${f.toUpperCase()}`
    const fd = env[`${name}_FD`]
    const v = fd ? readFileSync(Number(fd), 'utf8').trim() : env[name]
    delete env[name]
    if (v) relayer[f] = { key: new Secret(v) }
  }
  const kit = await createWalletKit({
    masterSecret: secret,
    ...(Object.keys(relayer).length ? { relayer } : {}),
    expectedFingerprint: need('EXPECTED_FINGERPRINT'),
    treasury,
    networks: JSON.parse(need('NETWORKS_JSON')),
  })
  const server = createSignerService({ kit, authToken: need('SIGNER_AUTH_TOKEN') })
  const port = Number(env.PORT ?? 8787)
  server.listen(port, env.HOST ?? '127.0.0.1', () => console.log(`signer service on ${env.HOST ?? '127.0.0.1'}:${port}, fingerprint ${kit.fingerprint()}`))
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : 'failed to start') // message only: never a stack with config in it
  process.exit(1)
})
