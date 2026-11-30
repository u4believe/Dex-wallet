import { concatBytes, hexToBytes } from '@noble/hashes/utils.js'
import { ConfigError, toChecksumAddress } from '@dex-wallet/core'
import { selector } from './abi.js'
import { addressBytes, hex, hexData, keccak } from './tx.js'
import { SWEEPER_INITCODE, SWEEP_DELEGATE_INITCODE } from './contracts.generated.js'

// ---------------------------------------------------------------------------
// Tiny ABI encoder/decoder for the five calls sweeps make.
// ---------------------------------------------------------------------------

type Arg = { t: 'address'; v: string } | { t: 'uint'; v: bigint } | { t: 'bytes32'; v: string } | { t: 'bytes'; v: string }

const word = (n: bigint): Uint8Array => hexToBytes(n.toString(16).padStart(64, '0'))

function encodeArgs(args: Arg[]): Uint8Array {
  const heads: Uint8Array[] = []
  const tails: Uint8Array[] = []
  let tailOffset = BigInt(args.length * 32)
  for (const a of args) {
    if (a.t === 'address') heads.push(concatBytes(new Uint8Array(12), addressBytes(a.v)))
    else if (a.t === 'uint') heads.push(word(a.v))
    else if (a.t === 'bytes32') heads.push(hexData(a.v))
    else {
      const data = hexData(a.v)
      const padded = concatBytes(data, new Uint8Array((32 - (data.length % 32)) % 32))
      heads.push(word(tailOffset))
      const t = concatBytes(word(BigInt(data.length)), padded)
      tails.push(t)
      tailOffset += BigInt(t.length)
    }
  }
  return concatBytes(...heads, ...tails)
}

const call = (sig: string, args: Arg[]): string => selector(sig) + hex(encodeArgs(args)).slice(2)

export const SIG = {
  transfer: 'transfer(address,uint256)',
  transferWithAuthorization: 'transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)',
  pullWithPermit: 'pullWithPermit(address,address,address,uint256,uint256,bytes,bytes)',
  delegateSweep: 'sweep(address,address,uint256,uint256,bytes)',
} as const

export const SELECTORS = Object.fromEntries(Object.entries(SIG).map(([k, v]) => [k, selector(v)])) as Record<keyof typeof SIG, string>

export const encodeTransfer = (to: string, amount: bigint) => call(SIG.transfer, [{ t: 'address', v: to }, { t: 'uint', v: amount }])

export const encodeTransferWithAuthorization = (p: {
  from: string; to: string; value: bigint; validAfter: bigint; validBefore: bigint; nonce: string; v: number; r: bigint; s: bigint
}) =>
  call(SIG.transferWithAuthorization, [
    { t: 'address', v: p.from }, { t: 'address', v: p.to }, { t: 'uint', v: p.value },
    { t: 'uint', v: p.validAfter }, { t: 'uint', v: p.validBefore }, { t: 'bytes32', v: p.nonce },
    { t: 'uint', v: BigInt(p.v) }, { t: 'uint', v: p.r }, { t: 'uint', v: p.s },
  ])

export const encodePullWithPermit = (p: {
  token: string; owner: string; treasury: string; amount: bigint; deadline: bigint; permitSig: string; sweepSig: string
}) =>
  call(SIG.pullWithPermit, [
    { t: 'address', v: p.token }, { t: 'address', v: p.owner }, { t: 'address', v: p.treasury },
    { t: 'uint', v: p.amount }, { t: 'uint', v: p.deadline }, { t: 'bytes', v: p.permitSig }, { t: 'bytes', v: p.sweepSig },
  ])

export const encodeDelegateSweep = (p: { token: string; treasury: string; amount: bigint; deadline: bigint; sig: string }) =>
  call(SIG.delegateSweep, [
    { t: 'address', v: p.token }, { t: 'address', v: p.treasury }, { t: 'uint', v: p.amount },
    { t: 'uint', v: p.deadline }, { t: 'bytes', v: p.sig },
  ])

/** Decode the static head words of calldata whose selector is known. */
export function decodeHead(data: string, expectedSelector: string, words: number): string[] {
  if (!data.toLowerCase().startsWith(expectedSelector)) throw new ConfigError('unexpected selector')
  const body = data.slice(10)
  if (body.length < words * 64 || body.length % 64 !== 0) throw new ConfigError('calldata too short or misaligned')
  return Array.from({ length: words }, (_, i) => body.slice(i * 64, (i + 1) * 64))
}

export const wordToAddress = (w: string): string => {
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(w)) throw new ConfigError('address word has dirty high bytes')
  return toChecksumAddress(w.slice(24))
}
export const wordToUint = (w: string): bigint => BigInt('0x' + w)

// ---------------------------------------------------------------------------
// Deterministic deployment (canonical CREATE2 factory, salt 0).
// ---------------------------------------------------------------------------

/** Arachnid's deterministic-deployment-proxy, at the same address on every chain in the registry. */
export const CREATE2_FACTORY = '0x4e59b44847b379578588920cA78FbF26c0B4956C'
export const CREATE2_SALT = '0x' + '00'.repeat(32)

export function create2Address(initcode: string, salt = CREATE2_SALT, factory = CREATE2_FACTORY): string {
  const h = keccak(concatBytes(new Uint8Array([0xff]), addressBytes(factory), hexData(salt), keccak(hexData(initcode))))
  return toChecksumAddress(hex(h).slice(26))
}

export const SWEEPER_ADDRESS = create2Address(SWEEPER_INITCODE)
export const SWEEP_DELEGATE_ADDRESS = create2Address(SWEEP_DELEGATE_INITCODE)

/** Data for a plain call to the factory that deploys the contract at its CREATE2 address. */
export const deploymentTx = (which: 'sweeper' | 'delegate') => ({
  to: CREATE2_FACTORY,
  data: CREATE2_SALT + (which === 'sweeper' ? SWEEPER_INITCODE : SWEEP_DELEGATE_INITCODE).slice(2),
  expectedAddress: which === 'sweeper' ? SWEEPER_ADDRESS : SWEEP_DELEGATE_ADDRESS,
})

/** EIP-7702 delegation indicator: 0xef0100 || address. */
export const delegationCode = (address: string): string => '0xef0100' + address.slice(2).toLowerCase()
