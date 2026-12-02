import { ConfigError, RelayerKey, assertTreasuryAddress, type Dwp1Keyring, type Secret } from '@dex-wallet/core'
import { TRC20_TRANSFER, decodeRawData, evmWordAddr, signTxId, txId, type RawData } from './tx.js'

/**
 * Security requirement #1 for Tron. The exact raw_data bytes are decoded and
 * checked before a key signs:
 * - user key: TRX transfer or TRC-20 transfer(), destination the treasury, nothing else
 * - relayer key: activate the user account, delegate/undelegate resources to it
 *   (never locked), or a capped TRX drip to it — always to the user's own address
 */

export class SigningRefusedError extends ConfigError {
  constructor(reason: string) {
    super(`Signer refused: ${reason}`)
    this.name = 'SigningRefusedError'
  }
}

/** A relayer signer over a 32-byte txID. Implement over a KMS/HSM; the guard runs first. */
export interface TronTxSigner {
  readonly address: string
  signTxId(txIdHex: string): Promise<string>
}

/** A relayer from your own key: 32-byte hex (a TronLink export; a MetaMask key works too, same curve). */
export function tronRelayerFromKey(key: string | Secret<string> | RelayerKey): TronTxSigner {
  const k = key instanceof RelayerKey ? key : RelayerKey.fromSecret('tron', key)
  if (k.family !== 'tron') throw new ConfigError(`a Tron relayer needs a tron key, got a ${k.family} key`)
  return { address: k.address, signTxId: async (id) => k.withKey((x) => signTxId(id, x.privateKey)) }
}

export function keyringTronRelayer(keyring: Dwp1Keyring): TronTxSigner {
  return {
    address: keyring.relayerAddress('tron'),
    signTxId: async (id) => keyring.withRelayerKey('tron', (k) => signTxId(id, k.privateKey)),
  }
}

export interface TronSweepPolicy {
  treasury: string
  /** Registry TRC-20 contracts on this network. */
  tokens: readonly string[]
  /** Cap on staked TRX delegated in one call, sun. */
  maxDelegateSun: bigint
  /** Cap on one TRX drip, sun. */
  maxDripSun: bigint
  /** Cap on fee_limit for TRC-20 calls, sun. */
  maxFeeLimitSun?: bigint
  maxExpirySeconds?: number
  now?: () => number
}

export class TronSweepSigner {
  readonly #keyring: Dwp1Keyring
  readonly #relayer: TronTxSigner
  readonly treasury: string
  readonly #tokens: ReadonlySet<string>
  readonly #p: Required<Omit<TronSweepPolicy, 'treasury' | 'tokens'>>

  constructor(keyring: Dwp1Keyring, relayer: TronTxSigner, policy: TronSweepPolicy) {
    this.treasury = assertTreasuryAddress('tron', policy.treasury)
    if (this.treasury === relayer.address) throw new ConfigError('Treasury must not be the relayer address')
    this.#keyring = keyring
    this.#relayer = relayer
    this.#tokens = new Set(policy.tokens)
    this.#p = {
      maxDelegateSun: policy.maxDelegateSun,
      maxDripSun: policy.maxDripSun,
      maxFeeLimitSun: policy.maxFeeLimitSun ?? 100_000_000n,
      maxExpirySeconds: policy.maxExpirySeconds ?? 600,
      now: policy.now ?? (() => Date.now()),
    }
  }

  get relayerAddress(): string {
    return this.#relayer.address
  }

  userAddress(userId: string): string {
    const a = this.#keyring.deriveAddress(userId, 'tron')
    if (a === this.treasury) throw new SigningRefusedError('treasury is this user\'s own deposit address')
    return a
  }

  async signUser(userId: string, rawData: Uint8Array): Promise<string> {
    const user = this.userAddress(userId)
    this.checkUser(decodeRawData(rawData), user)
    const id = txId(rawData)
    return this.#keyring.withUserKey(userId, 'tron', (k) => {
      if (k.address !== user) throw new SigningRefusedError('derived key does not match the user address')
      return signTxId(id, k.privateKey)
    })
  }

  async signRelayer(userId: string, rawData: Uint8Array): Promise<string> {
    const user = this.userAddress(userId)
    this.checkRelayer(decodeRawData(rawData), user)
    return this.#relayer.signTxId(txId(rawData))
  }

  /** One-off operator action: stake the relayer's own TRX for energy or bandwidth. */
  async signStake(rawData: Uint8Array): Promise<string> {
    const r = decodeRawData(rawData)
    this.#common(r)
    if (r.contract.type !== 'FreezeBalanceV2Contract' || r.contract.owner !== this.#relayer.address) {
      throw new SigningRefusedError('only the relayer staking its own TRX is allowed here')
    }
    return this.#relayer.signTxId(txId(rawData))
  }

  checkUser(r: RawData, user: string): void {
    this.#common(r)
    const c = r.contract
    if (c.owner !== user) throw new SigningRefusedError('owner is not the user')
    if (c.type === 'TransferContract') {
      if (c.to !== this.treasury) throw new SigningRefusedError('TRX transfer destination is not the treasury')
      return
    }
    if (c.type === 'TriggerSmartContract') {
      if (!this.#tokens.has(c.contract)) throw new SigningRefusedError('call target is not a registry token')
      if ((c.callValue ?? 0n) !== 0n) throw new SigningRefusedError('token call carries TRX value')
      const d = c.data.replace(/^0x/, '').toLowerCase()
      if (d.length !== 8 + 128 || !d.startsWith(TRC20_TRANSFER)) throw new SigningRefusedError('only TRC-20 transfer(address,uint256) is allowed')
      if (d.slice(8, 72) !== evmWordAddr(this.treasury)) throw new SigningRefusedError('token transfer recipient is not the treasury')
      if ((r.feeLimit ?? 0n) > this.#p.maxFeeLimitSun) throw new SigningRefusedError('fee_limit above cap')
      return
    }
    throw new SigningRefusedError(`${c.type} is never signed by a user key`)
  }

  checkRelayer(r: RawData, user: string): void {
    this.#common(r)
    const c = r.contract
    if (c.owner !== this.#relayer.address) throw new SigningRefusedError('owner is not the relayer')
    switch (c.type) {
      case 'AccountCreateContract':
        if (c.account !== user) throw new SigningRefusedError('may only activate the user\'s deposit address')
        return
      case 'DelegateResourceContract':
        if (c.receiver !== user) throw new SigningRefusedError('delegation receiver is not the user\'s deposit address')
        if (c.lock) throw new SigningRefusedError('delegations are never locked (undelegation must be immediate)')
        if (c.balance > this.#p.maxDelegateSun) throw new SigningRefusedError('delegation above cap')
        return
      case 'UnDelegateResourceContract':
        if (c.receiver !== user) throw new SigningRefusedError('undelegation receiver is not the user\'s deposit address')
        return
      case 'TransferContract':
        if (c.to !== user) throw new SigningRefusedError('drip destination is not the user\'s deposit address')
        if (c.amount > this.#p.maxDripSun) throw new SigningRefusedError('drip above cap')
        return
      default:
        throw new SigningRefusedError(`${c.type} is not an allowlisted relayer action`)
    }
  }

  #common(r: RawData): void {
    if (r.expiration > BigInt(this.#p.now() + this.#p.maxExpirySeconds * 1000)) throw new SigningRefusedError('expiration too far in the future')
  }
}
