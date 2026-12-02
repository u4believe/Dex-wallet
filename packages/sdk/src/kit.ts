import {
  ConfigError,
  Dwp1Keyring,
  FAMILIES,
  Registry,
  Secret,
  assertTreasuryAddress,
  validateAddress,
  type Asset,
  type Balance,
  type ChainAdapterFactory,
  type DepositEvent,
  type Family,
  type IndexerAdapter,
  type Network,
  type NetworkConfig,
  type PriceSource,
  type RelayerSigner,
  type RawTransfer,
  type RegistryReport,
  type SweepOutcome,
  type SweepPlan,
  type SweeperAdapter,
  type ChainReader,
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

/** One family's relayer: the master-derived one, your own private key, or a signer object. */
export type RelayerChoice = 'master' | { key: string | Secret<string> } | RelayerSigner

/** The methods each family's relayer signer must have (its interface lives in that chain package). */
const SIGNER_SHAPE: Readonly<Record<Family, { methods: readonly string[]; publicKey?: true }>> = {
  evm: { methods: ['signDigest'] },
  tron: { methods: ['signTxId'] },
  solana: { methods: ['signMessage'] },
  sui: { methods: ['signDigest'], publicKey: true },
  aptos: { methods: ['signMessage'], publicKey: true },
}

const isKeyChoice = (c: unknown): c is { key: string | Secret<string> } =>
  typeof c === 'object' && c !== null && 'key' in c && !('address' in c)

function resolveRelayer(family: Family, choice: RelayerChoice | undefined, adapter: ChainAdapterFactory): RelayerSigner | undefined {
  if (choice === undefined || choice === 'master') return undefined
  if (isKeyChoice(choice)) {
    if (!adapter.relayerFromKey) throw new ConfigError(`${PACKAGES[family]} cannot build a relayer from a key; upgrade it`)
    return adapter.relayerFromKey(choice.key)
  }
  const s = choice as unknown as Record<string, unknown>
  const shape = SIGNER_SHAPE[family]
  const missing = [
    ...(typeof s.address === 'string' ? [] : ['address']),
    ...shape.methods.filter((m) => typeof s[m] !== 'function'),
    ...(shape.publicKey && !(s.publicKey instanceof Uint8Array) ? ['publicKey'] : []),
  ]
  if (missing.length) {
    throw new ConfigError(`relayer.${family} is not a ${family} relayer signer: missing ${missing.join(', ')}. Pass 'master', { key }, or a signer from ${PACKAGES[family]}`)
  }
  if (!validateAddress(family, s.address as string).ok) throw new ConfigError(`relayer.${family}.address is not a valid ${family} address`)
  return choice as RelayerSigner
}

const sameAddress = (a: string, b: string) => a === b || (a.startsWith('0x') && a.toLowerCase() === b.toLowerCase())

export interface WalletKitConfig {
  /** A BIP-39 mnemonic or a 0x 32-byte key. Pass it from the environment, a file descriptor or a KMS — never argv. */
  masterSecret: string | Secret<string>
  passphrase?: string
  /** Throws on mismatch. Set this in production so a swapped secret fails loudly at boot. */
  expectedFingerprint?: string
  /** Address-space separation: one secret, several apps. Default 0. */
  account?: number
  /**
   * Where sweeps go, per family. OPTIONAL: a family without a treasury is never
   * swept — deposits stay at each user's own derived address. There is never a
   * fallback destination (not the relayer, not the master key's address).
   */
  treasury?: Partial<Record<Family, string>>
  /**
   * Sweeping on/off, globally or per network id. Default 'on' wherever a
   * treasury exists. Switch at runtime with kit.setSweeping().
   */
  sweeping?: 'on' | 'off' | Record<string, 'on' | 'off'>
  /**
   * Who pays the gas, per family. Default 'master': a relayer derived from the master secret.
   * Per family you can instead give your own private key (`{ key }`, see RelayerKey for the
   * accepted formats) or a signer object, e.g. one backed by a KMS or HSM. Families left out
   * use the master-derived relayer. The signing guards apply to every kind of relayer.
   */
  relayer?: 'master' | Partial<Record<Family, RelayerChoice>>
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

    // Invariant 7: no IMPLICIT treasury. A family without one is simply never swept:
    // deposits stay at the users' own addresses. Configured treasuries are validated (EVM: checksummed).
    const treasury: Partial<Record<Family, string>> = {}
    for (const [family, t] of Object.entries(config.treasury ?? {}) as Array<[Family, string | undefined]>) {
      if (!t) continue
      if (!FAMILIES.includes(family)) throw new ConfigError(`Unknown family "${family}" in treasury`)
      treasury[family] = assertTreasuryAddress(family, t)
    }
    if (config.relayer !== undefined && config.relayer !== 'master') {
      for (const family of Object.keys(config.relayer)) {
        if (!FAMILIES.includes(family as Family)) throw new ConfigError(`Unknown family "${family}" in relayer`)
      }
    }
    const sweepingFor = (networkId: string): 'on' | 'off' =>
      typeof config.sweeping === 'string' ? config.sweeping : config.sweeping?.[networkId] ?? 'on'

    const sweepers: SweeperAdapter[] = []
    const readers: ChainReader[] = []
    const adapters = new Map<Family, ChainAdapterFactory>()
    const relayers = new Map<Family, RelayerSigner | undefined>() // one per family, shared by its networks
    for (const network of registry.enabledNetworks()) {
      const family = network.family
      if (!adapters.has(family)) adapters.set(family, await loadAdapter(family, config.adapters))
      if (!treasury[family]) {
        if (typeof config.sweeping === 'object' && config.sweeping[network.id] === 'on') {
          throw new ConfigError(`Sweeping cannot be on for "${network.id}": no ${family} treasury is configured`)
        }
        readers.push(adapters.get(family)!.createReader(network, registry, config.fetch ? { fetch: config.fetch } : {}))
        continue
      }
      if (!relayers.has(family)) {
        const choice = config.relayer === undefined || config.relayer === 'master' ? undefined : config.relayer[family]
        relayers.set(family, resolveRelayer(family, choice, adapters.get(family)!))
      }
      const relayer = relayers.get(family)
      sweepers.push(adapters.get(family)!.createSweeper({
        network, registry, keyring, treasury: treasury[family]!,
        ...(relayer ? { relayer } : {}),
        ...(config.fetch ? { fetch: config.fetch } : {}),
        ...(config.sweeperOptions?.[network.id] ? { extra: config.sweeperOptions[network.id] } : {}),
      }))
    }

    // Checked against the relayer actually in use (derived, key or signer), not only the derived one.
    for (const sw of sweepers) {
      if (sameAddress(sw.relayerAddress, sw.treasuryAddress)) {
        throw new ConfigError(`The ${sw.network.family} treasury must not be the relayer address`)
      }
    }

    const log = redactingLogger(config.logger)
    const sweeping: Record<string, 'on' | 'off'> = {}
    for (const sw of sweepers) sweeping[sw.network.id] = sweepingFor(sw.network.id)
    const orchestrator = new Orchestrator({
      registry, keyring, sweepers, readers, sweeping,
      ...(config.limits ? { limits: config.limits } : {}),
      ...(config.priceSource ? { priceSource: config.priceSource } : {}),
      ...(config.indexers ? { indexers: config.indexers } : {}),
      onEvent: (e) => {
        log.event(e)
        config.onEvent?.(e)
      },
    })
    const kit = new WalletKit(config, keyring, registry, orchestrator, sweepers, readers, creditPolicy)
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
  /** Every enabled network's reader (with or without a treasury). */
  readonly #readers: ReadonlyMap<string, ChainReader>
  readonly creditPolicy: 'on-sweep' | 'on-deposit'

  constructor(config: WalletKitConfig, keyring: Dwp1Keyring, registry: Registry, orch: Orchestrator, sweepers: SweeperAdapter[], readers: ChainReader[], creditPolicy: 'on-sweep' | 'on-deposit') {
    this.#config = config
    this.#keyring = keyring
    this.registry = registry
    this.#orch = orch
    this.#sweepers = new Map(sweepers.map((s) => [s.network.id, s]))
    this.#readers = new Map([...sweepers.map((s) => [s.network.id, s.reader] as const), ...readers.map((r) => [r.network.id, r] as const)])
    this.creditPolicy = creditPolicy
  }

  // ---- sweeping switch ------------------------------------------------------------------

  /**
   * Switch sweeping on or off, for one network or all, at any time. Takes effect
   * from the next sweep; in-flight sweeps finish. OFF leaves deposits at the
   * users' own addresses. ON needs a treasury on that network.
   *
   * Under credit-on-sweep, switching off DELAYS credits (they are made when the
   * sweep happens) — nothing is lost or doubled.
   */
  setSweeping(state: 'on' | 'off', opts: { networkId?: string } = {}): void {
    this.#orch.setSweeping(state, opts)
  }

  /** Per enabled network: 'on', 'off', or 'no-treasury'. */
  getSweeping(): Record<string, 'on' | 'off' | 'no-treasury'> {
    return this.#orch.getSweeping()
  }

  /**
   * Add or change treasuries: returns a NEW kit (configuration is never mutated
   * under a live kit). Use it to start sweeping a family that had no treasury.
   */
  withTreasury(treasury: Partial<Record<Family, string>>): Promise<WalletKit> {
    return createWalletKit({ ...this.#config, treasury: { ...(this.#config.treasury ?? {}), ...treasury } })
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
    for (const [id, r] of this.#readers) {
      if (opts.networkIds && !opts.networkIds.includes(id)) continue
      out.push(...(await r.getBalances([this.getDepositAddress(userId, id)])))
    }
    return out
  }

  async getTreasuryBalances(): Promise<Balance[]> {
    const out: Balance[] = []
    for (const s of this.#sweepers.values()) out.push(...(await s.reader.getBalances([s.treasuryAddress])))
    return out
  }

  async scanTransfers(networkId: string, p: { addresses: string[]; assetIds?: string[]; sinceCursor?: string; fromBlock?: bigint }): Promise<{ transfers: RawTransfer[]; nextCursor?: string; notCovered: string[] }> {
    const r = this.#readers.get(networkId)
    if (!r) throw new ConfigError(`network "${networkId}" is not enabled`)
    return r.scanTransfers(p)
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
