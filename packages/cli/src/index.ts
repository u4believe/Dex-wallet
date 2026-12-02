import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Dwp1Keyring, FAMILIES, RelayerKey, Secret, type Family } from '@dex-wallet/core'
import { createWalletKit, type RelayerChoice, type WalletKitConfig } from '@dex-wallet/sdk'

/**
 * dex-wallet CLI. The master secret is read from the environment
 * (DEX_WALLET_SECRET) or a file descriptor (DEX_WALLET_SECRET_FD) — NEVER argv,
 * which every process on the host can read via `ps`. The config file holds no
 * secrets: treasuries, networks, asset overrides, expectedFingerprint.
 */
export const USAGE = `usage: dex-wallet <command> [options]

  fingerprint                         print the master secret's fingerprint
  derive <userId...> [--family f]     print deposit addresses (pure; no network)
  verify-registry --config file       check the registry against chain (strict)
  sweep <userId> --config file        plan a sweep (DRY RUN by default)
        [--asset id] [--execute]      --execute actually broadcasts
  relayer-health --config file        relayer gas balances and status
  relayers [--family f]               relayer address per family, to fund (pure; no network)

secret: DEX_WALLET_SECRET or DEX_WALLET_SECRET_FD (never a command-line argument)
own relayer key (optional, per family; replaces the one derived from the secret):
  DEX_WALLET_RELAYER_EVM, _TRON, _SOLANA, _SUI, _APTOS, or the same names ending in _FD`

export interface CliIO {
  env: Record<string, string | undefined>
  out: (line: string) => void
  err: (line: string) => void
}

const SECRET_LIKE = /\b(abandon|zoo)\b|(^|\s)0x[0-9a-fA-F]{64}($|\s)|\b(\w+\s+){11,23}\w+\b/
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))

function readSecret(io: CliIO): string {
  if (io.env.DEX_WALLET_SECRET_FD) return readFileSync(Number(io.env.DEX_WALLET_SECRET_FD), 'utf8').trim()
  const s = io.env.DEX_WALLET_SECRET
  if (!s) throw new Error('set DEX_WALLET_SECRET or DEX_WALLET_SECRET_FD')
  return s
}

/** Developer-supplied relayer keys, per family, from the environment or a file descriptor. Never argv. */
function readRelayerKeys(io: CliIO): Partial<Record<Family, Secret<string>>> {
  const out: Partial<Record<Family, Secret<string>>> = {}
  for (const f of FAMILIES) {
    const name = `DEX_WALLET_RELAYER_${f.toUpperCase()}`
    const fd = io.env[`${name}_FD`]
    const v = fd ? readFileSync(Number(fd), 'utf8').trim() : io.env[name]
    if (v) out[f] = new Secret(v)
  }
  return out
}

type FileConfig = Omit<WalletKitConfig, 'masterSecret' | 'logger' | 'onEvent' | 'adapters' | 'fetch'>

function loadConfig(path: string | undefined): FileConfig {
  if (!path) throw new Error('--config <file> is required for this command')
  const c = JSON.parse(readFileSync(path, 'utf8')) as FileConfig & { masterSecret?: unknown }
  if ('masterSecret' in c) throw new Error('the config file must not contain masterSecret')
  // 'master' (as in 0.1.0 configs) stays allowed; anything else would be key material in a file.
  const r = (c as { relayer?: unknown }).relayer
  const onlyMaster = r === undefined || r === 'master' || (typeof r === 'object' && r !== null && Object.values(r).every((v) => v === 'master'))
  if (!onlyMaster) {
    throw new Error('the config file must not contain relayer keys; use DEX_WALLET_RELAYER_<FAMILY> or DEX_WALLET_RELAYER_<FAMILY>_FD')
  }
  return c
}

/** Returns the process exit code. Exported so tests run it in-process. */
export async function run(argv: string[], io: CliIO, extra: Partial<WalletKitConfig> = {}): Promise<number> {
  if (argv.some((a) => SECRET_LIKE.test(a))) {
    io.err('refusing: a secret-looking value was passed on the command line (visible in ps). Use DEX_WALLET_SECRET or DEX_WALLET_SECRET_FD.')
    return 2
  }
  let parsed
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      config: { type: 'string' }, family: { type: 'string' }, asset: { type: 'string' }, execute: { type: 'boolean' }, help: { type: 'boolean' },
    } })
  } catch (e) {
    io.err((e as Error).message)
    io.err(USAGE)
    return 2
  }
  const [cmd, ...rest] = parsed.positionals
  const o = parsed.values
  if (!cmd || o.help) { io.out(USAGE); return cmd ? 0 : 2 }

  try {
    if (cmd === 'fingerprint' || cmd === 'derive') {
      const kr = Dwp1Keyring.fromMasterSecret(readSecret(io))
      try {
        if (cmd === 'fingerprint') { io.out(kr.fingerprint()); return 0 }
        if (!rest.length) throw new Error('derive needs at least one userId')
        const families = o.family ? [o.family as Family] : [...FAMILIES]
        for (const f of families) if (!FAMILIES.includes(f)) throw new Error(`unknown family "${f}"`)
        for (const userId of rest) io.out(show({ userId, schemeId: kr.schemeId, addresses: kr.deriveAddresses(userId, families) }))
        return 0
      } finally {
        kr.destroy()
      }
    }

    if (cmd === 'relayers') {
      const kr = Dwp1Keyring.fromMasterSecret(readSecret(io))
      try {
        const own = readRelayerKeys(io)
        const families = o.family ? [o.family as Family] : [...FAMILIES]
        for (const f of families) if (!FAMILIES.includes(f)) throw new Error(`unknown family "${f}"`)
        for (const f of families) {
          const key = own[f]
          if (key) {
            const rk = RelayerKey.fromSecret(f, key)
            io.out(show({ family: f, address: rk.address, source: 'own-key' }))
            rk.destroy()
          } else {
            io.out(show({ family: f, address: kr.relayerAddress(f), source: kr.relayerPath(f) === 'raw-key' ? 'master-secret-key' : 'derived', path: kr.relayerPath(f) }))
          }
        }
        return 0
      } finally {
        kr.destroy()
      }
    }

    const fileConfig = loadConfig(o.config)
    const own = readRelayerKeys(io)
    const relayer: Partial<Record<Family, RelayerChoice>> = {}
    for (const [f, key] of Object.entries(own) as Array<[Family, Secret<string>]>) relayer[f] = { key }
    const config = { ...fileConfig, ...(Object.keys(relayer).length ? { relayer } : {}), ...extra }
    const kit = await createWalletKit({ ...config, masterSecret: readSecret(io), registryVerification: cmd === 'verify-registry' ? 'warn' : (config.registryVerification ?? 'strict') })
    try {
      if (cmd === 'verify-registry') {
        const r = await kit.verifyRegistry('warn')
        io.out(show(r))
        return r.ok ? 0 : 1
      }
      if (cmd === 'relayer-health') {
        for (const h of await kit.getRelayerHealth()) io.out(show(h))
        return 0
      }
      if (cmd === 'sweep') {
        const [userId] = rest
        if (!userId) throw new Error('sweep needs a userId')
        const outcomes = await kit.sweep(userId, { ...(o.asset ? { assetId: o.asset } : {}), dryRun: !o.execute })
        for (const x of outcomes) io.out(show(x.status === 'failed' ? { ...x, error: { code: x.error.code, message: x.error.message } } : x))
        return outcomes.some((x) => x.status === 'failed') ? 1 : 0
      }
      throw new Error(`unknown command "${cmd}"`)
    } finally {
      kit.destroy()
    }
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e)) // message only: never a stack that could carry config
    return 1
  }
}
