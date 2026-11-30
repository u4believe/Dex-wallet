import { ConfigError, RegistryVerificationError, type RegistryMismatch } from '../errors.js'
import type { Family } from '../codecs/types.js'
import type { Registry } from './registry.js'
import type { Asset, Network } from './types.js'

/**
 * What a chain adapter reads for one asset. Core does no I/O: the adapters
 * (chain-evm, chain-solana, ...) implement this and core compares.
 *
 * - EVM: symbol(), decimals(), totalSupply() by multicall
 * - Solana: mint decimals and owner program
 * - Tron: triggerConstantContract
 * - Sui: getCoinMetadata
 * - Aptos: FA metadata view
 */
export interface OnChainAssetMetadata {
  symbol?: string
  decimals: number
  totalSupply?: bigint
  /** Solana: owner program of the mint (Token vs Token-2022). */
  ownerProgram?: string
}

export interface RegistryReader {
  readonly family: Family
  readAssetMetadata(network: Network, asset: Asset): Promise<OnChainAssetMetadata>
}

export type VerificationMode = 'strict' | 'warn' | 'off'

export interface RegistryReport {
  mode: VerificationMode
  checked: string[]
  skipped: string[]
  mismatches: RegistryMismatch[]
  errors: Array<{ assetId: string; message: string }>
  ok: boolean
}

export interface VerifyOptions {
  mode?: VerificationMode
  /** Symbols some issuers report differently on-chain (e.g. "USD₮0"). assetId → accepted on-chain symbol. */
  symbolAliases?: Record<string, string>
}

/**
 * Read every enabled asset from chain and assert the registry matches.
 * `strict` (default) throws before the process serves traffic.
 * Native assets are skipped: their decimals are protocol constants.
 */
export async function verifyRegistry(
  registry: Registry,
  readers: readonly RegistryReader[],
  opts: VerifyOptions = {},
): Promise<RegistryReport> {
  const mode = opts.mode ?? 'strict'
  const report: RegistryReport = { mode, checked: [], skipped: [], mismatches: [], errors: [], ok: true }
  if (mode === 'off') return report

  const byFamily = new Map(readers.map((r) => [r.family, r]))
  const work = registry.enabledAssets().map(async (asset) => {
    if (asset.kind === 'native') {
      report.skipped.push(asset.id)
      return
    }
    const network = registry.getNetwork(asset.networkId)
    const reader = byFamily.get(network.family)
    if (!reader) throw new ConfigError(`No registry reader for family "${network.family}"`, 'ADAPTER_MISSING')
    try {
      const meta = await reader.readAssetMetadata(network, asset)
      report.checked.push(asset.id)
      if (meta.decimals !== asset.decimals) {
        report.mismatches.push({ assetId: asset.id, field: 'decimals', expected: String(asset.decimals), actual: String(meta.decimals) })
      }
      const expectedSymbol = opts.symbolAliases?.[asset.id] ?? asset.onChainSymbol ?? asset.symbol
      if (meta.symbol !== undefined && meta.symbol !== expectedSymbol) {
        report.mismatches.push({ assetId: asset.id, field: 'symbol', expected: expectedSymbol, actual: meta.symbol })
      }
      if (meta.totalSupply !== undefined && meta.totalSupply <= 0n) {
        report.mismatches.push({ assetId: asset.id, field: 'totalSupply', expected: '> 0', actual: String(meta.totalSupply) })
      }
    } catch (e) {
      report.errors.push({ assetId: asset.id, message: e instanceof Error ? e.message : String(e) })
    }
  })
  await Promise.all(work)

  report.checked.sort()
  report.skipped.sort()
  report.ok = report.mismatches.length === 0 && report.errors.length === 0
  if (mode === 'strict' && !report.ok) {
    throw new RegistryVerificationError([
      ...report.mismatches,
      ...report.errors.map((e) => ({ assetId: e.assetId, field: 'read', expected: 'readable', actual: e.message })),
    ])
  }
  return report
}
