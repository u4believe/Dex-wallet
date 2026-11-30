import { RegistryError, ConfigError } from '../errors.js'
import { FAMILIES, getCodec, validateAddress, type Family } from '../codecs/index.js'
import { BUILTIN_ASSETS, BUILTIN_NETWORKS } from './data.js'
import type { Asset, AssetKind, Finality, Network } from './types.js'

const ID_RE = /^[a-z0-9][a-z0-9-]*$/
const SYMBOL_RE = /^[A-Za-z0-9.]+$/

/** Contract/mint/coin-type validation per asset kind. Looked up, not switched. */
const ASSET_ADDRESS_CHECKS: Readonly<Record<AssetKind, (a: Asset) => string | null>> = {
  native: () => null,
  erc20: (a) => checkAddr('evm', a.address, { requireChecksum: true }),
  trc20: (a) => checkAddr('tron', a.address),
  spl: (a) => checkAddr('solana', a.address, { allowOffCurve: true }),
  'sui-coin': (a) => checkCoinType('sui', a.address),
  'aptos-fa': (a) => checkAddr('aptos', a.address),
}

function checkAddr(family: Family, address: string | undefined, opts?: Parameters<typeof validateAddress>[2]): string | null {
  if (!address) return 'address is required'
  const r = validateAddress(family, address, opts)
  return r.ok ? null : r.reason
}

function checkCoinType(family: Family, coinType: string | undefined): string | null {
  if (!coinType) return 'coin type is required'
  const parts = coinType.split('::')
  if (parts.length !== 3 || !parts[1] || !parts[2]) return 'coin type must be <address>::<module>::<name>'
  const r = validateAddress(family, parts[0]!.length === 66 ? parts[0]! : '0x' + parts[0]!.slice(2).padStart(64, '0'))
  return r.ok ? null : r.reason
}

const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o)
    for (const v of Object.values(o)) deepFreeze(v)
  }
  return o
}

/** Validate and freeze a network record. */
export function defineNetwork(n: Network): Network {
  if (!ID_RE.test(n.id)) throw new RegistryError(`Network id "${n.id}" must be lowercase [a-z0-9-]`)
  if (!FAMILIES.includes(n.family)) getCodec(n.family) // throws ADAPTER_MISSING for unknown families
  if (n.family === 'evm') {
    if (!Number.isSafeInteger(n.chainId) || n.chainId! <= 0) throw new RegistryError(`EVM network "${n.id}" needs a positive chainId`)
  } else if (n.chainId !== undefined || n.evm !== undefined) {
    throw new RegistryError(`chainId and evm features are EVM-only (network "${n.id}")`)
  }
  if (!n.nativeAssetId.startsWith(`${n.id}:`)) throw new RegistryError(`nativeAssetId of "${n.id}" must be "${n.id}:<symbol>"`)
  assertFinality(n.id, n.finality)
  return deepFreeze({ ...n, rpc: [...n.rpc], ...(n.evm ? { evm: { ...n.evm } } : {}) })
}

/** Validate and freeze an asset record. */
export function defineAsset(a: Asset): Asset {
  if (!SYMBOL_RE.test(a.symbol)) throw new RegistryError(`Asset symbol "${a.symbol}" is invalid`)
  if (a.id !== `${a.networkId}:${a.symbol}`) throw new RegistryError(`Asset id "${a.id}" must be "${a.networkId}:${a.symbol}"`)
  if (!Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 36) throw new RegistryError(`Asset "${a.id}" decimals out of range`)
  if (typeof a.sweep.minAmount !== 'bigint' || a.sweep.minAmount < 0n) throw new RegistryError(`Asset "${a.id}" minAmount must be a non-negative bigint`)
  if (a.sweep.strategies.length === 0) throw new RegistryError(`Asset "${a.id}" needs at least one sweep strategy`)
  const check = ASSET_ADDRESS_CHECKS[a.kind]
  if (!check) throw new RegistryError(`Asset "${a.id}" has unknown kind "${a.kind}"`)
  const problem = check(a)
  if (problem) throw new RegistryError(`Asset "${a.id}" address: ${problem}`)
  return deepFreeze({ ...a, sweep: { ...a.sweep, strategies: [...a.sweep.strategies] }, source: { ...a.source } })
}

function assertFinality(id: string, f: Finality): void {
  if (f.mode === 'confirmations' && (!Number.isInteger(f.blocks) || f.blocks < 1)) {
    throw new RegistryError(`Network "${id}" confirmation count must be a positive integer`)
  }
}

export interface NetworkConfig {
  /** Failover order. Required: the SDK has no default RPC. */
  rpc: string[]
  /** Override the chain identity (e.g. a local validator's genesis hash). Never needed on mainnet. */
  chainIdentity?: string
  explorer?: string
  /**
   * Override the finality gate. `{ mode: 'tag', tag: 'safe' }` on Arbitrum/Optimism
   * is much faster and much weaker than L1 finalisation. Opt in knowingly.
   */
  finality?: Finality
}

export interface RegistryConfig {
  /** Present = enabled. Absent = disabled. */
  networks: Record<string, NetworkConfig>
  /** Per-asset override within an enabled network. */
  assets?: Record<string, { enabled: boolean }>
  /** Bridged assets refuse to enable without this. */
  allowBridged?: boolean
}

/**
 * Immutable chain + asset registry. `extend` and `configure` return new
 * instances; a live registry is never mutated.
 */
export class Registry {
  readonly #networks: ReadonlyMap<string, Network>
  readonly #assets: ReadonlyMap<string, Asset>

  constructor(networks: readonly Network[], assets: readonly Asset[]) {
    const nets = new Map<string, Network>()
    for (const n of networks) {
      const def = defineNetwork(n)
      if (nets.has(def.id)) throw new RegistryError(`Duplicate network id "${def.id}"`)
      nets.set(def.id, def)
    }
    const as = new Map<string, Asset>()
    for (const a of assets) {
      const def = defineAsset(a)
      if (as.has(def.id)) throw new RegistryError(`Duplicate asset id "${def.id}"`)
      if (!nets.has(def.networkId)) throw new RegistryError(`Asset "${def.id}" references unknown network "${def.networkId}"`)
      as.set(def.id, def)
    }
    for (const n of nets.values()) {
      const native = as.get(n.nativeAssetId)
      if (!native) throw new RegistryError(`Network "${n.id}" native asset "${n.nativeAssetId}" is not defined`)
      if (native.kind !== 'native') throw new RegistryError(`"${n.nativeAssetId}" must have kind "native"`)
    }
    for (const a of as.values()) {
      if (a.kind === 'native' && nets.get(a.networkId)!.nativeAssetId !== a.id) {
        throw new RegistryError(`"${a.id}" is kind "native" but is not its network's nativeAssetId`)
      }
    }
    this.#networks = nets
    this.#assets = as
    Object.freeze(this)
  }

  static builtin(): Registry {
    return new Registry(BUILTIN_NETWORKS, BUILTIN_ASSETS)
  }

  /** Add networks/assets. Existing ids cannot be redefined — ids are stable forever. */
  extend(p: { networks?: readonly Network[]; assets?: readonly Asset[] }): Registry {
    return new Registry([...this.#networks.values(), ...(p.networks ?? [])], [...this.#assets.values(), ...(p.assets ?? [])])
  }

  /**
   * Apply a developer config: enable exactly the configured networks, attach
   * their RPCs, apply asset overrides, enforce the bridged opt-in.
   */
  configure(config: RegistryConfig): Registry {
    for (const id of Object.keys(config.networks)) {
      if (!this.#networks.has(id)) throw new ConfigError(`Unknown network "${id}" in config`)
    }
    for (const id of Object.keys(config.assets ?? {})) {
      if (!this.#assets.has(id)) throw new ConfigError(`Unknown asset "${id}" in config`)
    }
    const networks = [...this.#networks.values()].map((n): Network => {
      const c = config.networks[n.id]
      if (!c) return { ...n, enabled: false }
      if (!Array.isArray(c.rpc) || c.rpc.length === 0) throw new ConfigError(`Network "${n.id}" needs at least one RPC URL`)
      for (const url of c.rpc) assertUrl(n.id, url)
      return {
        ...n,
        enabled: true,
        rpc: [...c.rpc],
        ...(c.explorer !== undefined ? { explorer: c.explorer } : {}),
        ...(c.finality ? { finality: c.finality } : {}),
        ...(c.chainIdentity ? { chainIdentity: c.chainIdentity } : {}),
      }
    })
    const assets = [...this.#assets.values()].map((a): Asset => {
      const override = config.assets?.[a.id]
      return override ? { ...a, enabled: override.enabled } : a
    })
    const next = new Registry(networks, assets)
    for (const a of next.enabledAssets()) {
      if (a.issuance === 'bridged' && !config.allowBridged) {
        throw new ConfigError(`"${a.id}" is a bridged asset; pass allowBridged: true to enable it`)
      }
    }
    return next
  }

  getNetwork(id: string): Network {
    const n = this.#networks.get(id)
    if (!n) throw new ConfigError(`Unknown network "${id}"`)
    return n
  }

  getAsset(id: string): Asset {
    const a = this.#assets.get(id)
    if (!a) throw new ConfigError(`Unknown asset "${id}"`)
    return a
  }

  hasAsset(id: string): boolean {
    return this.#assets.has(id)
  }

  networks(): Network[] {
    return [...this.#networks.values()]
  }

  assets(): Asset[] {
    return [...this.#assets.values()]
  }

  assetsOf(networkId: string): Asset[] {
    this.getNetwork(networkId)
    return this.assets().filter((a) => a.networkId === networkId)
  }

  isNetworkEnabled(networkId: string): boolean {
    return this.getNetwork(networkId).enabled
  }

  /** Resolved, not stored: `network.enabled && asset.enabled`. */
  isEnabled(assetId: string): boolean {
    const a = this.getAsset(assetId)
    return a.enabled && this.getNetwork(a.networkId).enabled
  }

  enabledNetworks(): Network[] {
    return this.networks().filter((n) => n.enabled)
  }

  enabledAssets(): Asset[] {
    return this.assets().filter((a) => this.isEnabled(a.id))
  }

  /** A family is enabled when at least one of its networks is. */
  enabledFamilies(): Family[] {
    const set = new Set(this.enabledNetworks().map((n) => n.family))
    return FAMILIES.filter((f) => set.has(f))
  }

  networksOf(family: Family): Network[] {
    return this.networks().filter((n) => n.family === family)
  }
}

function assertUrl(networkId: string, url: string): void {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new ConfigError(`Network "${networkId}" has an invalid RPC URL`)
  }
  if (!['https:', 'http:', 'wss:', 'ws:'].includes(u.protocol)) {
    throw new ConfigError(`Network "${networkId}" RPC must be http(s) or ws(s)`)
  }
}
