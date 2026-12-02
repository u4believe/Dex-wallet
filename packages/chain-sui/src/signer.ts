import { ConfigError, RelayerKey, assertTreasuryAddress, type Dwp1Keyring, type Secret } from '@dex-wallet/core'
import {
  decodeTransactionData, longAddr, serializeSignature, signEd25519, signingDigest, structTagToString,
  type Argument, type ObjectRef, type TransactionData,
} from './tx.js'
import { ed25519 } from '@noble/curves/ed25519.js'

/**
 * Security requirement #1 for Sui. The exact TransactionData bytes are decoded
 * and checked before either key signs. Sponsorship adds three rules of its own:
 * - the gas payment must be exactly the coins leased from the relayer's pool
 * - GasCoin (the relayer's coin) may not appear in any command
 * - FundsWithdrawal may only draw from the SENDER, never the sponsor
 */

export class SigningRefusedError extends ConfigError {
  constructor(reason: string) {
    super(`Signer refused: ${reason}`)
    this.name = 'SigningRefusedError'
  }
}

/** A sponsor signer over the 32-byte signing digest. Implement over a KMS/HSM; the guard runs first. */
export interface SuiDigestSigner {
  readonly address: string
  readonly publicKey: Uint8Array
  signDigest(digest: Uint8Array): Promise<Uint8Array>
}

/** A relayer (gas sponsor) from your own key: "suiprivkey1…" (Ed25519) or 32-byte hex. */
export function suiRelayerFromKey(key: string | Secret<string> | RelayerKey): SuiDigestSigner {
  const k = key instanceof RelayerKey ? key : RelayerKey.fromSecret('sui', key)
  if (k.family !== 'sui') throw new ConfigError(`a Sui relayer needs a sui key, got a ${k.family} key`)
  return {
    address: longAddr(k.address),
    publicKey: Uint8Array.from(k.publicKey),
    signDigest: async (d) => k.withKey((x) => ed25519.sign(d, x.privateKey)),
  }
}

export function keyringSuiRelayer(keyring: Dwp1Keyring): SuiDigestSigner {
  return {
    address: longAddr(keyring.relayerAddress('sui')),
    publicKey: keyring.withRelayerKey('sui', (k) => Uint8Array.from(k.publicKey)),
    signDigest: async (d) => keyring.withRelayerKey('sui', (k) => ed25519.sign(d, k.privateKey)),
  }
}

export interface SuiSweepPolicy {
  treasury: string
  /** Registry coin types on this network, e.g. 0x2::sui::SUI. */
  coinTypes: readonly string[]
  maxGasBudget?: bigint
  maxGasPrice?: bigint
}

const FRAMEWORK = longAddr('0x2')
const isGas = (a: Argument) => 'GasCoin' in a

export class SuiSweepSigner {
  readonly #keyring: Dwp1Keyring
  readonly #relayer: SuiDigestSigner
  readonly treasury: string
  readonly #coinTypes: ReadonlySet<string>
  readonly #maxBudget: bigint
  readonly #maxPrice: bigint

  constructor(keyring: Dwp1Keyring, relayer: SuiDigestSigner, policy: SuiSweepPolicy) {
    this.treasury = longAddr(assertTreasuryAddress('sui', policy.treasury))
    if (this.treasury === longAddr(relayer.address)) throw new ConfigError('Treasury must not be the relayer address')
    this.#keyring = keyring
    this.#relayer = relayer
    this.#coinTypes = new Set(policy.coinTypes)
    this.#maxBudget = policy.maxGasBudget ?? 500_000_000n // 0.5 SUI
    this.#maxPrice = policy.maxGasPrice ?? 100_000n
  }

  get relayerAddress(): string {
    return longAddr(this.#relayer.address)
  }

  userAddress(userId: string): string {
    const a = longAddr(this.#keyring.deriveAddress(userId, 'sui'))
    if (a === this.treasury) throw new SigningRefusedError('treasury is this user\'s own deposit address')
    return a
  }

  /** Check a sponsored sweep, then sign as sender and sponsor. Returns [userSig, sponsorSig]. */
  async signSweep(userId: string, txBytes: Uint8Array, leasedGas: readonly ObjectRef[]): Promise<[string, string]> {
    const user = this.userAddress(userId)
    this.checkSweep(decodeTransactionData(txBytes), user, leasedGas)
    const userSig = this.#keyring.withUserKey(userId, 'sui', (k) => {
      if (longAddr(k.address) !== user) throw new SigningRefusedError('derived key does not match the user address')
      return serializeSignature(signEd25519(txBytes, k.privateKey), k.publicKey)
    })
    const sponsorSig = serializeSignature(await this.#relayer.signDigest(signingDigest(txBytes)), this.#relayer.publicKey)
    return [userSig, sponsorSig]
  }

  checkSweep(t: TransactionData, user: string, leasedGas: readonly ObjectRef[]): void {
    if (longAddr(t.sender) !== user) throw new SigningRefusedError('sender is not the user')
    if (longAddr(t.gas.owner) !== this.relayerAddress) throw new SigningRefusedError('gas owner is not the relayer')
    this.#checkGas(t, leasedGas)

    // Inputs: owned objects (the user's coins), sender withdrawals of registry coins, and pure values.
    const withdrawals = new Map<number, string>()
    t.inputs.forEach((inp, i) => {
      if ('FundsWithdrawal' in inp) {
        const type = structTagToString(inp.FundsWithdrawal.coinType)
        if (!this.#coinTypes.has(type)) throw new SigningRefusedError('withdrawal coin type is not a registry asset')
        withdrawals.set(i, type)
      }
    })
    const pureIsTreasury = (a: Argument) => {
      if (!('Input' in a)) return false
      const inp = t.inputs[a.Input]
      return !!inp && 'Pure' in inp && inp.Pure.length === 32 && longAddr('0x' + Buffer.from(inp.Pure).toString('hex')) === this.treasury
    }
    let transfers = 0
    for (const c of t.commands) {
      if ('MoveCall' in c) {
        const m = c.MoveCall
        if (longAddr(m.package) !== FRAMEWORK || m.module !== 'coin' || m.function !== 'redeem_funds') {
          throw new SigningRefusedError(`${m.module}::${m.function} is not an allowlisted call`)
        }
        const arg = m.arguments[0]
        if (m.typeArguments.length !== 1 || m.arguments.length !== 1 || !arg || !('Input' in arg)) throw new SigningRefusedError('malformed redeem_funds')
        if (withdrawals.get(arg.Input) !== structTagToString(m.typeArguments[0]!)) throw new SigningRefusedError('redeem_funds must consume a matching sender withdrawal')
        continue
      }
      if ('MergeCoins' in c) {
        if (isGas(c.MergeCoins.destination) || c.MergeCoins.sources.some(isGas)) throw new SigningRefusedError('the sponsor\'s GasCoin may not be merged')
        continue
      }
      if ('TransferObjects' in c) {
        if (c.TransferObjects.objects.some(isGas)) throw new SigningRefusedError('the sponsor\'s GasCoin may not be transferred')
        if (!pureIsTreasury(c.TransferObjects.address)) throw new SigningRefusedError('transfer recipient is not the treasury')
        transfers++
        continue
      }
      throw new SigningRefusedError('SplitCoins is not part of a sweep')
    }
    if (transfers === 0) throw new SigningRefusedError('a sweep must transfer to the treasury')
  }

  /**
   * Gas-pool maintenance: the relayer splitting its OWN gas coin into more coins
   * for itself (sender = gas owner = relayer). Nothing else.
   */
  async signPoolSplit(txBytes: Uint8Array): Promise<string> {
    const t = decodeTransactionData(txBytes)
    const r = this.relayerAddress
    if (longAddr(t.sender) !== r || longAddr(t.gas.owner) !== r) throw new SigningRefusedError('pool maintenance must be relayer-only')
    if (t.gas.budget > this.#maxBudget || t.gas.price > this.#maxPrice) throw new SigningRefusedError('gas above cap')
    for (const inp of t.inputs) {
      if (!('Pure' in inp)) throw new SigningRefusedError('pool maintenance takes only pure inputs')
      if (inp.Pure.length === 32 && longAddr('0x' + Buffer.from(inp.Pure).toString('hex')) !== r) throw new SigningRefusedError('split coins may only go to the relayer')
    }
    for (const c of t.commands) {
      if ('SplitCoins' in c && isGas(c.SplitCoins.coin)) continue
      if ('TransferObjects' in c) {
        const a = c.TransferObjects.address
        const inp = 'Input' in a ? t.inputs[a.Input] : undefined
        if (!inp || !('Pure' in inp) || inp.Pure.length !== 32) throw new SigningRefusedError('split coins may only go to the relayer')
        continue
      }
      throw new SigningRefusedError('pool maintenance may only split the gas coin to the relayer')
    }
    return serializeSignature(await this.#relayer.signDigest(signingDigest(txBytes)), this.#relayer.publicKey)
  }

  #checkGas(t: TransactionData, leased: readonly ObjectRef[]): void {
    if (t.gas.budget > this.#maxBudget) throw new SigningRefusedError('gas budget above cap')
    if (t.gas.price > this.#maxPrice) throw new SigningRefusedError('gas price above cap')
    const key = (r: ObjectRef) => `${longAddr(r.objectId)}:${r.version}:${r.digest}`
    const want = new Set(leased.map(key))
    if (t.gas.payment.length !== leased.length || !t.gas.payment.every((p) => want.has(key(p)))) {
      throw new SigningRefusedError('gas payment is not exactly the leased pool coins')
    }
  }
}
