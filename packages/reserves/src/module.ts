import { ConfigError, Secret, type Balance, type Registry } from '@dex-wallet/core'
import { loadPrimus, type PrimusRuntime } from './loader.js'

/** Chains with a Primus task contract in network-core-sdk 0.1.19 (mainnets first; the rest are Primus test networks). */
export const PRIMUS_CHAINS: readonly number[] = [8453, 56, 177, 84532, 97, 133]

/**
 * The only thing the module reads from the wallet. `WalletKit` satisfies it as-is:
 * pass your kit. It cannot sign, sweep or reach a key.
 */

export interface TreasuryReader {
  /** Finalized treasury balances, one per network with a treasury. */
  getTreasuryBalances(): Promise<Balance[]>
  /** Optional: used to check that the configured assets are stablecoins. */
  readonly registry?: Registry
}

export type Disclosure = 'condition' | 'hash' | 'reveal'

export interface LiabilitiesSource {
  /** HTTPS endpoint returning the total owed to users, as an integer string in base units. */
  url: string
  method?: 'GET' | 'POST'
  /** Sent with the request. The attestation may record request headers: use a dedicated read-only token. */
  headers?: Record<string, string>
  body?: string
  /** JSON path to the figure, e.g. '$.totalOwedBaseUnits'. */
  parsePath: string
  /** Decimals the endpoint reports in (6 for USDC/USDT base units). */
  decimals: number
}

export interface ReserveProofConfig {
  /** Registry asset ids counted as assets, e.g. ['base:USDC', 'tron:USDT']. Stablecoins only. */
  assets: readonly string[]
  liabilities: LiabilitiesSource
  attestation: {
    /** Pays Primus task fees on `chainId`. NOT a treasury, relayer or master key. */
    privateKey: string | Secret<string>
    /** Chain the Primus task contract runs on and the fee is paid on: 8453 Base (recommended, about 0.000035 ETH per proof) or 56 BNB Chain. */
    chainId: number
    /** An RPC URL for `chainId`. */
    rpcUrl: string
    /** Attestation timeout, ms. Default 120 000. */
    timeoutMs?: number
  }
  /** Default 'condition': the attestation carries only whether liabilities ≤ assets. */
  disclosure?: Disclosure
  /** How long a proof counts as current. Default 3600. */
  maxAgeSeconds?: number
  /** Symbols accepted as USD stablecoins. Default ['USDC', 'USDT']. */
  stablecoins?: readonly string[]
  /** Tests and custom runtimes: supply the Primus SDK instead of loading the installed one. */
  loadPrimus?: () => Promise<PrimusRuntime>
}

export interface ReserveProof {
  /** Attested `liabilities ≤ assets`. null on error, and for disclosure 'hash'. */
  solvent: boolean | null
  /** Sum of the configured treasury stablecoins, 18-decimal scale. */
  assetsTotal: bigint
  /** The comparison target sent to the attestor, in the endpoint's decimals. */
  target: bigint
  /** Only with disclosure 'reveal'. */
  liabilitiesTotal?: bigint
  /** Only with disclosure 'hash': the attested SHA-256 commitment. */
  liabilitiesHash?: string
  /** Per-asset breakdown, base units. */
  assets: Array<{ assetId: string; amount: bigint; decimals: number }>
  /** The raw attestation returned by the attestor. */
  attestation: unknown
  attestor?: string
  taskId?: string
  taskTxHash?: string
  reportTxHash?: string
  /** ms since epoch. */
  timestamp: number
  expiresAt: number
  /** Set when the run failed. A failed run never affects the wallet. */
  error?: string
}

const KEY = 'liabilities'
const OPS: Record<Disclosure, string> = { condition: '<=', hash: 'SHA256', reveal: 'REVEAL_STRING' }

/**
 * Optional reserve proofs. Construct it only if you want them; nothing in the
 * wallet SDK knows it exists. `prove()` never throws.
 */
export class ReserveProofModule {
  readonly #reader: TreasuryReader
  readonly #cfg: Required<Pick<ReserveProofConfig, 'disclosure' | 'maxAgeSeconds'>> & ReserveProofConfig
  readonly #key: Secret<string>
  #inflight: Promise<ReserveProof> | undefined

  constructor(reader: TreasuryReader, cfg: ReserveProofConfig) {
    if (typeof reader?.getTreasuryBalances !== 'function') throw new ConfigError('ReserveProofModule needs a reader with getTreasuryBalances(): pass your WalletKit')
    const disclosure = cfg.disclosure ?? 'condition'
    if (!(disclosure in OPS)) throw new ConfigError(`disclosure must be 'condition', 'hash' or 'reveal'`)
    if (!cfg.assets?.length) throw new ConfigError('assets: list at least one stablecoin asset id, e.g. "base:USDC"')
    const stable = new Set((cfg.stablecoins ?? ['USDC', 'USDT']).map((s) => s.toUpperCase()))
    for (const id of cfg.assets) {
      const symbol = reader.registry?.hasAsset(id) ? reader.registry.getAsset(id).symbol : id.split(':')[1]
      if (!symbol || !stable.has(symbol.toUpperCase())) {
        throw new ConfigError(`"${id}" is not a USD stablecoin; only ${[...stable].join(', ')} count as assets (set stablecoins to extend)`)
      }
      if (reader.registry && !reader.registry.hasAsset(id)) throw new ConfigError(`"${id}" is not a registry asset`)
    }
    const l = cfg.liabilities
    if (!l || !/^https:\/\//.test(l.url)) throw new ConfigError('liabilities.url must be an https:// URL')
    if (!/^\$\./.test(l.parsePath)) throw new ConfigError(`liabilities.parsePath must be a JSON path such as '$.totalOwedBaseUnits'`)
    if (!Number.isInteger(l.decimals) || l.decimals < 0 || l.decimals > 18) throw new ConfigError('liabilities.decimals must be an integer from 0 to 18')
    const a = cfg.attestation
    if (!a || !Number.isInteger(a.chainId)) throw new ConfigError('attestation.chainId is required')
    if (!PRIMUS_CHAINS.includes(a.chainId)) throw new ConfigError(`attestation.chainId ${a.chainId} has no Primus task contract; use 8453 (Base) or 56 (BNB Chain)`)
    if (!/^https?:\/\//.test(a.rpcUrl ?? '')) throw new ConfigError('attestation.rpcUrl is required')
    this.#key = a.privateKey instanceof Secret ? a.privateKey : new Secret(a.privateKey)
    this.#reader = reader
    this.#cfg = { ...cfg, disclosure, maxAgeSeconds: cfg.maxAgeSeconds ?? 3600 }
  }

  /** Run one proof. Never throws; concurrent calls share one run. */
  prove(): Promise<ReserveProof> {
    this.#inflight ??= this.#run().finally(() => { this.#inflight = undefined })
    return this.#inflight
  }

  /** Read the configured treasury stablecoins without attesting anything. Throws on a missing treasury. */
  async assets(): Promise<{ assetsTotal: bigint; assets: ReserveProof['assets'] }> {
    const balances = await this.#reader.getTreasuryBalances()
    const assets: ReserveProof['assets'] = []
    let total = 0n
    for (const id of this.#cfg.assets) {
      const rows = balances.filter((b) => b.assetId === id)
      if (!rows.length) throw new Error(`no treasury balance for "${id}": is a treasury configured and its network enabled?`)
      const decimals = rows[0]!.decimals
      if (decimals > 18) throw new Error(`"${id}" has ${decimals} decimals; at most 18 are supported`)
      const amount = rows.reduce((s, b) => s + b.amount, 0n)
      assets.push({ assetId: id, amount, decimals })
      total += amount * 10n ** BigInt(18 - decimals)
    }
    return { assetsTotal: total, assets }
  }

  async #run(): Promise<ReserveProof> {
    const now = Date.now()
    let assetsTotal = 0n
    let target = 0n
    let assets: ReserveProof['assets'] = []
    try {
      ;({ assetsTotal, assets } = await this.assets())
      const l = this.#cfg.liabilities
      target = assetsTotal / 10n ** BigInt(18 - l.decimals) // rounded down: never in the developer's favour

      const primus = await (this.#cfg.loadPrimus ?? loadPrimus)()
      const a = this.#cfg.attestation
      const signer = this.#key.reveal((k) => new primus.ethers.Wallet(k, new primus.ethers.providers.JsonRpcProvider(a.rpcUrl, a.chainId)))
      const net = new primus.PrimusNetwork()
      await net.init(signer, a.chainId)
      const task = (await net.submitTask({ address: signer.address })) as { taskId: string; taskTxHash: string; taskAttestors: string[] }
      const op = OPS[this.#cfg.disclosure]
      const results = (await net.attest({
        ...task,
        address: signer.address,
        requests: [{ url: l.url, method: l.method ?? 'GET', header: l.headers ?? {}, body: l.body ?? '' }],
        responseResolves: [[{ keyName: KEY, parseType: 'json', parsePath: l.parsePath, op, ...(op === '<=' ? { value: target.toString() } : {}) }]],
      }, a.timeoutMs ?? 120_000)) as Array<{ taskId?: string; attestor?: string; attestation?: { data?: string; timestamp?: number }; reportTxHash?: string }>

      const r = results?.[0]
      if (!r?.attestation) throw new Error('the attestor returned no attestation')
      const timestamp = typeof r.attestation.timestamp === 'number' ? r.attestation.timestamp : now
      const base: ReserveProof = {
        solvent: null, assetsTotal, target, assets, attestation: r.attestation,
        ...(r.attestor ? { attestor: r.attestor } : {}),
        taskId: r.taskId ?? task.taskId, taskTxHash: task.taskTxHash,
        ...(r.reportTxHash ? { reportTxHash: r.reportTxHash } : {}),
        timestamp, expiresAt: timestamp + this.#cfg.maxAgeSeconds * 1000,
      }
      const value = readAttested(r.attestation.data)
      if (value === undefined) return { ...base, error: 'unrecognised attestation data format (see the UNVERIFIED note in the docs)' }
      if (this.#cfg.disclosure === 'condition') {
        if (value !== 'true' && value !== 'false') return { ...base, error: `unexpected condition result "${value.slice(0, 40)}"` }
        return { ...base, solvent: value === 'true' }
      }
      if (this.#cfg.disclosure === 'hash') return { ...base, liabilitiesHash: value }
      if (!/^\d+$/.test(value)) return { ...base, error: 'the endpoint did not return an integer string in base units' }
      const liabilitiesTotal = BigInt(value)
      return { ...base, liabilitiesTotal, solvent: liabilitiesTotal <= target }
    } catch (e) {
      return { solvent: null, assetsTotal, target, assets, attestation: null, timestamp: now, expiresAt: now, error: this.#describe(e) }
    }
  }

  /** Error text without anything from the request headers or the signing key. */
  #describe(e: unknown): string {
    let msg = e instanceof Error ? e.message : typeof e === 'string' ? e : 'reserve proof failed'
    for (const v of Object.values(this.#cfg.liabilities.headers ?? {})) if (v.length >= 6) msg = msg.split(v).join('[redacted]')
    this.#key.reveal((k) => { if (k.length >= 6) msg = msg.split(k).join('[redacted]') })
    return msg.slice(0, 500)
  }
}

/** The attested value for our key, from the attestation's `data` JSON. Format UNVERIFIED against a live attestor. */
function readAttested(data: unknown): string | undefined {
  if (typeof data !== 'string') return undefined
  try {
    const v = (JSON.parse(data) as Record<string, unknown>)[KEY]
    return typeof v === 'string' ? v : typeof v === 'boolean' || typeof v === 'number' ? String(v) : undefined
  } catch {
    return undefined
  }
}
