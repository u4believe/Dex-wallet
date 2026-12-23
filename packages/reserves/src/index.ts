/**
 * @dex-wallet/reserves — OPTIONAL reserve proofs for the wallet SDK.
 *
 * Install it only if you want to publish proofs that your treasury covers what
 * you owe users. Nothing in the wallet SDK imports it, depends on it, or waits
 * for it: it reads treasury balances and never signs, sweeps or touches a key.
 */
export { ReserveProofModule, PRIMUS_CHAINS, type ReserveProofConfig, type ReserveProof, type TreasuryReader, type LiabilitiesSource, type Disclosure } from './module.js'
export { isPrimusAvailable, loadPrimus, PrimusNotInstalledError, PRIMUS_PACKAGE, type PrimusRuntime, type PrimusNetworkLike, type EthersV5Like } from './loader.js'
