import {
  ConfigError,
  Dwp1Keyring,
  FAMILIES,
  Registry,
  Secret,
  assertTreasuryAddress,
  type Asset,
  type Balance,
  type ChainAdapterFactory,
  type DepositEvent,
  type Family,
  type IndexerAdapter,
  type Network,
  type NetworkConfig,
  type PriceSource,
  type RawTransfer,
  type RegistryReport,
  type SweepOutcome,
  type SweepPlan,
  type SweeperAdapter,
  type VerificationMode,
  type WebhookRequest,
} from '@dex-wallet/core'
import { Orchestrator, type KitEvent, type Limits, type ReconcileParams, type ReconcileReport, type WatchOptions } from './orchestrator.js'
import type { RelayerHealth } from './health.js'
import { redactingLogger, type Logger } from './logger.js'

/** Chain packages are optional peer dependencies: loaded only for enabled families. */
const PACKAGES: Readonly<Record<Family, string>> = {
  evm: '@dex-wallet/chain-evm',
  tron: '@dex-wallet/chain-tron',
  solana: '@dex-wallet/chain-solana',
  sui: '@dex-wallet/chain-sui',
  aptos: '@dex-wallet/chain-aptos',
}
const EXPORTS: Readonly<Record<Family, string>> = { evm: 'evmAdapter', tron: 'tronAdapter', solana: 'solanaAdapter', sui: 'suiAdapter', aptos: 'aptosAdapter' }

export interface WalletKitConfig {
  /** A BIP-39 mnemonic or a 0x 32-byte key. Pass it from the environment, a file descriptor or a KMS — never argv. */
  masterSecret: string | Secret<string>
  passphrase?: string
  /** Throws on mismatch. Set this in production so a swapped secret fails loudly at boot. */
  expectedFingerprint?: string
  /** Address-space separation: one secret, several apps. Default 0. */
  account?: number
  /** Required for every enabled family. There is never a fallback treasury. */
  treasury: Partial<Record<Family, string>>
  /** 'master' (default) or, per family, a KMS-backed signer from that family's package. */
  relayer?: 'master' | Partial<Record<Family, 'master' | unknown>>
  /** Present = enabled. */
  networks: Record<string, NetworkConfig>
  assets?: Record<string, { enabled: boolean }>
  allowBridged?: boolean
  /** Add networks/assets (e.g. a new EVM chain) before configuration. */
  extendRegistry?: Parameters<Registry['extend']>[0]
  creditPolicy?: 'on-sweep' | 'on-deposit'
  gasCostBorneBy?: 'user' | 'platform'
  /** 'create2' forwarders are v2 (spec decision 1). */
  addressMode?: 'eoa' | 'create2'
  /** Default 'strict': a registry/chain mismatch throws before the kit is returned. */
  registryVerification?: VerificationMode
  limits?: Limits
  indexers?: Record<string, IndexerAdapter>
  priceSource?: PriceSource
  /** Receives only allowlisted fields; never secret material. */
  logger?: Logger
  onEvent?: (e: KitEvent) => void
  /** Inject chain adapters explicitly (tests, bundlers). Default: dynamic import of the installed packages. */
  adapters?: readonly ChainAdapterFactory[]
  /** Family-specific sweeper options per network (e.g. { base: { receiptPollMs: 500 } }). */
  sweeperOptions?: Record<string, Record<string, unknown>>
  fetch?: typeof fetch
}

async function loadAdapter(family: Family, injected: readonly ChainAdapterFactory[] | undefined): Promise<ChainAdapterFactory> {
  const found = injected?.find((a) => a.family === family)
  if (found) return found
  try {
    const mod = (await import(PACKAGES[family])) as Record<string, ChainAdapterFactory>
    const a = mod[EXPORTS[family]]
    if (!a) throw new Error('missing export')
    return a
  } catch {
    throw new ConfigError(`"${family}" networks are enabled but ${PACKAGES[family]} is not installed (it is an optional peer dependency)`, 'ADAPTER_MISSING')
  }
}

/**
 * Build a kit: derive, verify, construct the enabled chain sweepers. Async
 * because the registry is checked against chain (strict by default) before the
 * kit is handed back — a misconfigured registry never serves traffic.
 */
export async function createWalletKit(config: WalletKitConfig): Promise<WalletKit> {
  if ((config.addressMode ?? 'eoa') !== 'eoa') throw new ConfigError('addressMode "create2" is v2; only "eoa" is supported')
  const creditPolicy = config.creditPolicy ?? 'on-sweep'
  if ((config.gasCostBorneBy ?? 'user') === 'platform' && creditPolicy !== 'on-deposit') {
    throw new ConfigError('gasCostBorneBy "platform" credits the gross deposit, which needs creditPolicy "on-deposit" (deposit detection)')
  }
  const secret = config.masterSecret instanceof Secret ? config.masterSecret : new Secret(config.masterSecret)
  const keyring = Dwp1Keyring.fromMasterSecret(secret, {
    ...(config.account !== undefined ? { account: config.account } : {}),
    ...(config.passphrase ? { passphrase: config.passphrase } : {}),
    ...(config.expectedFingerprint ? { expectedFingerprint: config.expectedFingerprint } : {}),
  })
  try {
    let base = Registry.builtin()
    if (config.extendRegistry) base = base.extend(config.extendRegistry)
    const registry = base.configure({ networks: config.networks, ...(config.assets ? { assets: config.assets } : {}), ...(config.allowBridged ? { allowBridged: true } : {}) })

    // Invariant 7: no implicit treasury. Every enabled family needs one, validated (EVM: checksummed).
    const treasury: Partial<Record<Family, string>> = {}
    for (const family of registry.enabledFamilies()) {
      const t = config.treasury[family]
      if (!t) throw new ConfigError(`No treasury configured for enabled family "${family}"`)
      treasury[family] = assertTreasuryAddress(family, t)
      if (treasury[family] === keyring.relayerAddress(family)) throw new ConfigError(`The ${family} treasury must not be the relayer address`)
    }

    const sweepers: SweeperAdapter[] = []
    const adapters = new Map<Family, ChainAdapterFactory>()
    for (const network of registry.enabledNetworks()) {
      const family = network.family
      if (!adapters.has(family)) adapters.set(family, await loadAdapter(family, config.adapters))
      const relayer = config.relayer === undefined || config.relayer === 'master' ? undefined : config.relayer[family]
      sweepers.push(adapters.get(family)!.createSweeper({
        network, registry, keyring, treasury: treasury[family]!,
        ...(relayer && relayer !== 'master' ? { relayer } : {}),
        ...(config.fetch ? { fetch: config.fetch } : {}),
        ...(config.sweeperOptions?.[network.id] ? { extra: config.sweeperOptions[network.id] } : {}),
      }))
    }

    const log = redactingLogger(config.logger)
    const orchestrator = new Orchestrator({
      registry, keyring, sweepers,
      ...(config.limits ? { limits: config.limits } : {}),
      ...(config.priceSource ? { priceSource: config.priceSource } : {}),
      ...(config.indexers ? { indexers: config.indexers } : {}),
      onEvent: (e) => {
        log.event(e)
        config.onEvent?.(e)
      },
    })
    const kit = new WalletKit(config, keyring, registry, orchestrator, sweepers, creditPolicy)
    const mode = config.registryVerification ?? 'strict'
    if (mode !== 'off') kit.lastVerification = await orchestrator.verifyRegistry(mode)
    return kit
  } catch (e) {
    keyring.destroy()
    throw e
  }
}

export class WalletKit {
  /** The startup registry report. */
  lastVerification: RegistryReport | undefined
  readonly registry: Registry
  readonly #config: WalletKitConfig
  readonly #keyring: Dwp1Keyring
  readonly #orch: Orchestrator
  readonly #sweepers: ReadonlyMap<string, SweeperAdapter>
  readonly creditPolicy: 'on-sweep' | 'on-deposit'

  constructor(config: WalletKitConfig, keyring: Dwp1Keyring, registry: Registry, orch: Orchestrator, sweepers: SweeperAdapter[], creditPolicy: 'on-sweep' | 'on-deposit') {
    this.#config = config
    this.#keyring = keyring
    this.registry = registry
    this.#orch = orch
    this.#sweepers = new Map(sweepers.map((s) => [s.network.id, s]))
    this.creditPolicy = creditPolicy
  }

  // ---- pure: synchronous, no I/O, safe in a request handler ---------------------------

  /** One address per enabled family (all EVM networks share one). Families with no enabled network are omitted. */
  getDepositAddresses(userId: string): Partial<Record<Family, string>> {
    const out: Partial<Record<Family, string>> = {}
    for (const f of this.registry.enabledFamilies()) out[f] = this.#keyring.deriveAddress(userId, f)
    return out
  }

  getDepositAddress(userId: string, networkId: string): string {
    return this.#keyring.deriveAddress(userId, this.registry.getNetwork(networkId).family)
  }

  /** For handing an address list to a read-only service: addresses leak nothing. */
  deriveAddressBatch(userIds: readonly string[]): Array<{ userId: string; addresses: Partial<Record<Family, string>> }> {
    return userIds.map((userId) => ({ userId, addresses: this.getDepositAddresses(userId) }))
  }

  getRelayerAddresses(): Partial<Record<Family, string>> {
    const out: Partial<Record<Family, string>> = {}
    for (const s of this.#sweepers.values()) out[s.network.family] = s.relayerAddress
    return out
  }

  fingerprint(): string {
    return this.#keyring.fingerprint()
  }

  // ---- read ---------------------------------------------------------------------------

  async getBalances(userId: string, opts: { networkIds?: readonly string[] } = {}): Promise<Balance[]> {
    const out: Balance[] = []
    for (const [id, s] of this.#sweepers) {
      if (opts.networkIds && !opts.networkIds.includes(id)) continue
      out.push(...(await s.reader.getBalances([this.getDepositAddress(userId, id)])))
    }
    return out
  }

  async getTreasuryBalances(): Promise<Balance[]> {
    const out: Balance[] = []
    for (const s of this.#sweepers.values()) out.push(...(await s.reader.getBalances([s.treasuryAddress])))
    return out
  }

  async scanTransfers(networkId: string, p: { addresses: string[]; assetIds?: string[]; sinceCursor?: string; fromBlock?: bigint }): Promise<{ transfers: RawTransfer[]; nextCursor?: string; notCovered: string[] }> {
    const s = this.#sweeper(networkId)
    return s.reader.scanTransfers(p)
  }

  getRelayerHealth(): Promise<RelayerHealth[]> {
    return this.#orch.getRelayerHealth()
  }

  verifyRegistry(mode: VerificationMode = 'strict'): Promise<RegistryReport> {
    return this.#orch.verifyRegistry(mode)
  }

  // ---- sweep --------------------------------------------------------------------------

  async estimateSweep(userId: string, assetId: string): Promise<SweepPlan> {
    const [o] = await this.#orch.sweep(userId, { assetId, dryRun: true })
    if (!o) throw new ConfigError(`"${assetId}" is not an enabled asset`)
    if (o.status === 'planned' || o.status === 'skipped') return o.plan!
    throw o.status === 'failed' ? o.error : new ConfigError('unexpected outcome')
  }

  sweep(userId: string, opts: { networkId?: string; assetId?: string; dryRun?: boolean } = {}): Promise<SweepOutcome[]> {
    return this.#orch.sweep(userId, opts)
  }

  sweepAll(p: { userIds: readonly string[]; concurrency?: number; dryRun?: boolean }): AsyncIterable<SweepOutcome> {
    return this.#orch.sweepAll(p)
  }

  // ---- watch and reconcile ----------------------------------------------------------------

  watch(w: WatchOptions): Promise<() => Promise<void>> {
    const wantsDeposit = 'onDeposit' in w
    if (wantsDeposit !== (this.creditPolicy === 'on-deposit')) {
      throw new ConfigError(`creditPolicy is "${this.creditPolicy}": pass ${this.creditPolicy === 'on-sweep' ? 'onSweep' : 'onDeposit (and onDropped if creditBeforeFinality)'}`)
    }
    return this.#orch.watch(w)
  }

  handleWebhook(networkId: string, req: WebhookRequest, opts: { userIds: readonly string[] }): Promise<DepositEvent[]> {
    return this.#orch.handleWebhook(networkId, req, opts)
  }

  reconcile(p: ReconcileParams): Promise<ReconcileReport> {
    return this.#orch.reconcile(p)
  }

  /** Changing the enabled set returns a NEW kit; a live one is never mutated mid-sweep. */
  withNetworks(networks: Record<string, NetworkConfig>, assets?: Record<string, { enabled: boolean }>): Promise<WalletKit> {
    return createWalletKit({ ...this.#config, networks, ...(assets ? { assets } : {}) })
  }

  /** Overwrite key material held by this kit. */
  destroy(): void {
    this.#keyring.destroy()
  }

  #sweeper(networkId: string): SweeperAdapter {
    const s = this.#sweepers.get(networkId)
    if (!s) throw new ConfigError(`network "${networkId}" is not enabled`)
    return s
  }
}

export type { Asset, Network }
export const KNOWN_FAMILIES = FAMILIES
