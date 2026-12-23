import { createRequire } from 'node:module'

/**
 * Resolves the Primus Network Core SDK lazily, only when a proof is run.
 *
 * It is an OPTIONAL peer dependency: it builds a native addon at install time
 * and assigns `global.WebSocket` when imported, so nothing may import it
 * statically. The specifier is a variable on purpose: TypeScript does not try
 * to resolve it, so a consumer without the package still type-checks.
 */
export const PRIMUS_PACKAGE = '@primuslabs/network-core-sdk'

export class PrimusNotInstalledError extends Error {
  constructor() {
    super(
      `${PRIMUS_PACKAGE} is not installed. Reserve proofs need it: npm install ${PRIMUS_PACKAGE}. ` +
        'The wallet SDK itself does not use it and works without it.',
    )
    this.name = 'PrimusNotInstalledError'
  }
}

/** The part of Primus `PrimusNetwork` (0.1.19) this module calls. */
export interface PrimusNetworkLike {
  init(signer: unknown, chainId: number): Promise<unknown>
  submitTask(params: { address: string }): Promise<unknown>
  attest(params: Record<string, unknown>, timeout?: number): Promise<unknown>
}

/** The ethers v5 surface needed to build the signer Primus expects (its own copy of ethers). */
export interface EthersV5Like {
  Wallet: new (privateKey: string, provider: unknown) => { address: string }
  providers: { JsonRpcProvider: new (url: string, network: number) => unknown }
}

export interface PrimusRuntime {
  PrimusNetwork: new () => PrimusNetworkLike
  ethers: EthersV5Like
}

/** Load Primus and the ethers v5 it bundles. Throws PrimusNotInstalledError when it is absent. */
export async function loadPrimus(): Promise<PrimusRuntime> {
  let entry: string
  try {
    entry = createRequire(import.meta.url).resolve(PRIMUS_PACKAGE)
  } catch {
    throw new PrimusNotInstalledError()
  }
  const spec: string = PRIMUS_PACKAGE
  const mod = (await import(spec)) as { PrimusNetwork?: PrimusRuntime['PrimusNetwork']; default?: { PrimusNetwork?: PrimusRuntime['PrimusNetwork'] } }
  const PrimusNetwork = mod.PrimusNetwork ?? mod.default?.PrimusNetwork
  if (!PrimusNetwork) throw new Error(`${PRIMUS_PACKAGE} does not export PrimusNetwork; this module was written against 0.1.19`)
  // Primus checks `instanceof` against ITS ethers v5, so the signer must come from that copy.
  const ethers = createRequire(entry)('ethers') as { ethers?: EthersV5Like } & EthersV5Like
  return { PrimusNetwork, ethers: ethers.ethers ?? ethers }
}

/** True when the Primus SDK can be resolved. Never throws, and never imports it. */
export async function isPrimusAvailable(): Promise<boolean> {
  try {
    createRequire(import.meta.url).resolve(PRIMUS_PACKAGE)
    return true
  } catch {
    return false
  }
}
