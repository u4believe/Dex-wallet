import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ConfigError, RelayerKey, assertTreasuryAddress, toChecksumAddress, type Dwp1Keyring, type Secret } from '@dex-wallet/core'
import {
  SELECTORS,
  SWEEPER_ADDRESS,
  SWEEP_DELEGATE_ADDRESS,
  decodeHead,
  wordToAddress,
  wordToUint,
} from './calldata.js'
import {
  TYPES,
  authorizationHash,
  domainSeparator,
  hashStruct,
  serializeSigned,
  txSigningHash,
  typedDataDigest,
  type Authorization,
  type Eip712Domain,
  type EvmTx,
  type Signature,
} from './tx.js'

/**
 * Security requirement #1 lives here: the destination is asserted in the
 * signing path, as the last thing before a key is used — never in the planner.
 * The signer builds every digest itself from a structured request; it never
 * signs a caller-supplied hash.
 */

export class SigningRefusedError extends ConfigError {
  constructor(reason: string) {
    super(`Signer refused: ${reason}`, 'CONFIG_INVALID')
    this.name = 'SigningRefusedError'
  }
}

/** A relayer signer. Implement this over a KMS/HSM; the guard runs before it is called. */
export interface DigestSigner {
  readonly address: string
  signDigest(digest: Uint8Array): Promise<Signature>
}

export interface SweepPolicy {
  chainId: bigint
  treasury: string
  /** Registry token contracts on this network (security requirement #2: the call allowlist). */
  tokens: readonly string[]
  sweeper?: string
  delegate?: string
  /** Upper bound on a single relayer gas drip, in wei. */
  maxDripWei: bigint
  /** Longest validity window a signed authorisation may carry, seconds. Default 900. */
  maxValiditySeconds?: number
  /** Injected clock for the validity check (tests). */
  now?: () => number
}

export type UserSigningRequest =
  | { kind: 'tx'; tx: EvmTx }
  | {
      kind: 'eip3009'
      domain: Eip712Domain
      message: { from: string; to: string; value: bigint; validAfter: bigint; validBefore: bigint; nonce: string }
    }
  | {
      kind: 'permit'
      domain: Eip712Domain
      message: { owner: string; spender: string; value: bigint; nonce: bigint; deadline: bigint }
    }
  | { kind: 'sweeperAuthorization'; message: { token: string; owner: string; treasury: string; amount: bigint; deadline: bigint } }
  | { kind: 'delegateSweep'; message: { token: string; treasury: string; amount: bigint; deadline: bigint } }
  | { kind: 'eip7702Authorization'; authorization: Authorization }

const MAX_UINT256 = (1n << 256n) - 1n
const ZERO = '0x0000000000000000000000000000000000000000'
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export function signDigestWithKey(privateKey: Uint8Array, digest: Uint8Array): Signature {
  const rec = secp256k1.sign(digest, privateKey, { prehash: false, format: 'recovered', lowS: true })
  return { yParity: rec[0] as 0 | 1, r: BigInt('0x' + bytesToHex(rec.subarray(1, 33))), s: BigInt('0x' + bytesToHex(rec.subarray(33, 65))) }
}

/**
 * A relayer from your own private key instead of the master secret: 32-byte hex
 * (a MetaMask export). The same key string also works for `tronRelayerFromKey`.
 */
export function evmRelayerFromKey(key: string | Secret<string> | RelayerKey): DigestSigner {
  const k = key instanceof RelayerKey ? key : RelayerKey.fromSecret('evm', key)
  if (k.family !== 'evm') throw new ConfigError(`an EVM relayer needs an evm key, got a ${k.family} key`)
  return {
    address: k.address,
    signDigest: async (digest) => k.withKey((m) => signDigestWithKey(m.privateKey, digest)),
  }
}

/** The relayer derived from (or pasted as) the master secret. */
export function keyringRelayer(keyring: Dwp1Keyring): DigestSigner {
  return {
    address: keyring.relayerAddress('evm'),
    signDigest: async (digest) => keyring.withRelayerKey('evm', (k) => signDigestWithKey(k.privateKey, digest)),
  }
}

export class SweepSigner {
  readonly #keyring: Dwp1Keyring
  readonly #relayer: DigestSigner
  readonly policy: Readonly<Required<Omit<SweepPolicy, 'sweeper' | 'delegate'>>> & { sweeper: string; delegate: string }
  readonly #tokens: ReadonlySet<string>

  constructor(keyring: Dwp1Keyring, relayer: DigestSigner, policy: SweepPolicy) {
    if (policy.chainId <= 0n) throw new ConfigError('Sweep policy chainId must be the real chain id, never 0')
    const treasury = assertTreasuryAddress('evm', policy.treasury)
    if (eq(treasury, relayer.address)) throw new ConfigError('Treasury must not be the relayer address')
    this.#keyring = keyring
    this.#relayer = relayer
    this.#tokens = new Set(policy.tokens.map((t) => t.toLowerCase()))
    this.policy = Object.freeze({
      chainId: policy.chainId,
      treasury,
      tokens: Object.freeze([...policy.tokens]),
      sweeper: policy.sweeper ?? SWEEPER_ADDRESS,
      delegate: policy.delegate ?? SWEEP_DELEGATE_ADDRESS,
      maxDripWei: policy.maxDripWei,
      maxValiditySeconds: policy.maxValiditySeconds ?? 900,
      now: policy.now ?? (() => Math.floor(Date.now() / 1000)),
    })
  }

  get relayerAddress(): string {
    return this.#relayer.address
  }

  userAddress(userId: string): string {
    const a = this.#keyring.deriveAddress(userId, 'evm')
    if (eq(a, this.policy.treasury)) throw new SigningRefusedError('treasury is this user\'s own deposit address')
    return a
  }

  // ---- user key ------------------------------------------------------------------

  async signUser(userId: string, req: UserSigningRequest): Promise<Signature> {
    const user = this.userAddress(userId)
    const digest = this.#userDigest(user, req) // all checks happen in here
    return this.#keyring.withUserKey(userId, 'evm', (k) => {
      if (!eq(k.address, user)) throw new SigningRefusedError('derived key does not match the user address')
      return signDigestWithKey(k.privateKey, digest)
    })
  }

  /** Sign a user-sent transaction and return the raw bytes. */
  async signUserTx(userId: string, tx: EvmTx): Promise<string> {
    const sig = await this.signUser(userId, { kind: 'tx', tx })
    return '0x' + bytesToHex(serializeSigned(tx, sig))
  }

  #userDigest(user: string, req: UserSigningRequest): Uint8Array {
    const p = this.policy
    switch (req.kind) {
      case 'tx': {
        this.#checkUserTx(req.tx)
        return txSigningHash(req.tx)
      }
      case 'eip3009': {
        const m = req.message
        this.#checkDomain(req.domain)
        if (!this.#isToken(req.domain.verifyingContract)) throw new SigningRefusedError('EIP-3009 domain is not a registry token')
        if (!eq(m.from, user)) throw new SigningRefusedError('EIP-3009 from is not the user')
        if (!eq(m.to, p.treasury)) throw new SigningRefusedError('EIP-3009 recipient is not the treasury')
        this.#checkAmount(m.value)
        this.#checkExpiry(m.validBefore)
        if (!/^0x[0-9a-fA-F]{64}$/.test(m.nonce)) throw new SigningRefusedError('EIP-3009 nonce must be 32 bytes')
        const struct = hashStruct(TYPES.transferWithAuthorization, [
          { t: 'address', v: m.from }, { t: 'address', v: m.to }, { t: 'uint', v: m.value },
          { t: 'uint', v: m.validAfter }, { t: 'uint', v: m.validBefore }, { t: 'bytes32', v: m.nonce },
        ])
        return typedDataDigest(domainSeparator(req.domain), struct)
      }
      case 'permit': {
        const m = req.message
        this.#checkDomain(req.domain)
        if (!this.#isToken(req.domain.verifyingContract)) throw new SigningRefusedError('permit domain is not a registry token')
        if (!eq(m.owner, user)) throw new SigningRefusedError('permit owner is not the user')
        if (!eq(m.spender, p.sweeper)) throw new SigningRefusedError('permit spender is not the Sweeper')
        if (m.value === MAX_UINT256) throw new SigningRefusedError('unlimited permits are never signed')
        this.#checkAmount(m.value)
        this.#checkExpiry(m.deadline)
        const struct = hashStruct(TYPES.permit, [
          { t: 'address', v: m.owner }, { t: 'address', v: m.spender }, { t: 'uint', v: m.value },
          { t: 'uint', v: m.nonce }, { t: 'uint', v: m.deadline },
        ])
        return typedDataDigest(domainSeparator(req.domain), struct)
      }
      case 'sweeperAuthorization': {
        const m = req.message
        if (!this.#isToken(m.token)) throw new SigningRefusedError('sweep token is not a registry token')
        if (!eq(m.owner, user)) throw new SigningRefusedError('sweep owner is not the user')
        if (!eq(m.treasury, p.treasury)) throw new SigningRefusedError('sweep destination is not the treasury')
        this.#checkAmount(m.amount)
        this.#checkExpiry(m.deadline)
        const domain = { name: 'DexWalletSweeper', version: '1', chainId: p.chainId, verifyingContract: p.sweeper }
        const struct = hashStruct(TYPES.sweeperAuthorization, [
          { t: 'address', v: m.token }, { t: 'address', v: m.owner }, { t: 'address', v: m.treasury },
          { t: 'uint', v: m.amount }, { t: 'uint', v: m.deadline },
        ])
        return typedDataDigest(domainSeparator(domain), struct)
      }
      case 'delegateSweep': {
        const m = req.message
        if (!eq(m.token, ZERO) && !this.#isToken(m.token)) throw new SigningRefusedError('sweep token is not a registry token')
        if (!eq(m.treasury, p.treasury)) throw new SigningRefusedError('sweep destination is not the treasury')
        this.#checkAmount(m.amount)
        this.#checkExpiry(m.deadline)
        // Under 7702 the delegate's address(this) is the user account.
        const domain = { name: 'DexWalletSweepDelegate', version: '1', chainId: p.chainId, verifyingContract: user }
        const struct = hashStruct(TYPES.delegateSweep, [
          { t: 'address', v: m.token }, { t: 'address', v: m.treasury }, { t: 'uint', v: m.amount }, { t: 'uint', v: m.deadline },
        ])
        return typedDataDigest(domainSeparator(domain), struct)
      }
      case 'eip7702Authorization': {
        const a = req.authorization
        // A chainId-0 authorisation is valid on every 7702 chain and replayable by anyone.
        if (a.chainId === 0n) throw new SigningRefusedError('EIP-7702 authorization with chainId 0 is never signed')
        if (a.chainId !== p.chainId) throw new SigningRefusedError('EIP-7702 authorization chainId mismatch')
        if (!eq(a.address, p.delegate)) throw new SigningRefusedError('EIP-7702 delegate is not the SweepDelegate')
        return authorizationHash(a)
      }
      default: {
        const never: never = req
        throw new SigningRefusedError(`unknown request ${(never as { kind: string }).kind}`)
      }
    }
  }

  #checkUserTx(tx: EvmTx): void {
    const p = this.policy
    this.#checkChain(tx)
    if (tx.type !== 2) throw new SigningRefusedError('user accounts only sign type-2 transactions')
    if (tx.data === '0x') {
      if (!eq(tx.to, p.treasury)) throw new SigningRefusedError('native transfer destination is not the treasury')
      return
    }
    if (tx.value !== 0n) throw new SigningRefusedError('token transfer carries value')
    if (!this.#isToken(tx.to)) throw new SigningRefusedError('call target is not an allowlisted contract')
    const [to] = decodeHead(tx.data, SELECTORS.transfer, 2)
    if (!eq(wordToAddress(to!), p.treasury)) throw new SigningRefusedError('token transfer recipient is not the treasury')
  }

  // ---- relayer key ---------------------------------------------------------------

  /** Sign a relayer-sent transaction for a sweep of `userId`. Returns raw bytes. */
  async signRelayerTx(tx: EvmTx, ctx: { userId: string }): Promise<string> {
    const user = this.userAddress(ctx.userId)
    this.#checkRelayerTx(tx, user)
    const sig = await this.#relayer.signDigest(txSigningHash(tx))
    return '0x' + bytesToHex(serializeSigned(tx, sig))
  }

  #checkRelayerTx(tx: EvmTx, user: string): void {
    const p = this.policy
    this.#checkChain(tx)
    if (tx.authorizationList) {
      for (const a of tx.authorizationList) {
        if (a.chainId !== p.chainId) throw new SigningRefusedError('authorization list entry has the wrong chainId')
        if (!eq(a.address, p.delegate)) throw new SigningRefusedError('authorization list entry is not the SweepDelegate')
      }
    }
    // Gas drip: native to the user's own deposit address, bounded.
    if (tx.data === '0x') {
      if (tx.type !== 2) throw new SigningRefusedError('drip must be type 2')
      if (!eq(tx.to, user)) throw new SigningRefusedError('drip destination is not the user\'s deposit address')
      if (tx.value > p.maxDripWei) throw new SigningRefusedError('drip exceeds maxDripWei')
      return
    }
    if (tx.value !== 0n) throw new SigningRefusedError('relayer contract call carries value')
    const sel = tx.data.slice(0, 10).toLowerCase()

    if (sel === SELECTORS.transferWithAuthorization) {
      if (tx.type !== 2 || !this.#isToken(tx.to)) throw new SigningRefusedError('EIP-3009 target is not a registry token')
      const [from, to] = decodeHead(tx.data, sel, 9)
      if (!eq(wordToAddress(from!), user)) throw new SigningRefusedError('EIP-3009 from is not the user')
      if (!eq(wordToAddress(to!), p.treasury)) throw new SigningRefusedError('EIP-3009 recipient is not the treasury')
      return
    }
    if (sel === SELECTORS.pullWithPermit) {
      if (tx.type !== 2 || !eq(tx.to, p.sweeper)) throw new SigningRefusedError('pullWithPermit target is not the Sweeper')
      const [token, owner, treasury] = decodeHead(tx.data, sel, 7)
      if (!this.#isToken(wordToAddress(token!))) throw new SigningRefusedError('Sweeper token is not a registry token')
      if (!eq(wordToAddress(owner!), user)) throw new SigningRefusedError('Sweeper owner is not the user')
      if (!eq(wordToAddress(treasury!), p.treasury)) throw new SigningRefusedError('Sweeper destination is not the treasury')
      return
    }
    if (sel === SELECTORS.delegateSweep) {
      if (!eq(tx.to, user)) throw new SigningRefusedError('delegate sweep target is not the user account')
      const [token, treasury] = decodeHead(tx.data, sel, 5)
      const t = wordToAddress(token!)
      if (!eq(t, ZERO) && !this.#isToken(t)) throw new SigningRefusedError('delegate sweep token is not a registry token')
      if (!eq(wordToAddress(treasury!), p.treasury)) throw new SigningRefusedError('delegate sweep destination is not the treasury')
      return
    }
    throw new SigningRefusedError('call is not one of the allowlisted sweep calls')
  }

  // ---- shared checks ------------------------------------------------------------

  #isToken(a: string): boolean {
    return this.#tokens.has(a.toLowerCase())
  }

  #checkChain(tx: EvmTx): void {
    if (tx.chainId !== this.policy.chainId) throw new SigningRefusedError(`chainId ${tx.chainId} is not ${this.policy.chainId}`)
  }

  #checkDomain(d: Eip712Domain): void {
    if (d.chainId !== this.policy.chainId) throw new SigningRefusedError('EIP-712 domain chainId mismatch')
  }

  #checkAmount(v: bigint): void {
    if (v <= 0n || v > MAX_UINT256) throw new SigningRefusedError('amount out of range')
  }

  #checkExpiry(deadline: bigint): void {
    const max = BigInt(this.policy.now() + this.policy.maxValiditySeconds)
    if (deadline > max) throw new SigningRefusedError(`validity window exceeds ${this.policy.maxValiditySeconds}s`)
  }
}

export const checksum = (a: string) => toChecksumAddress(a.slice(2))
