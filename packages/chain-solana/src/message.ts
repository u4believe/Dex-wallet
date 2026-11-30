import { base58 } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { ConfigError, isOnEd25519Curve } from '@dex-wallet/core'

// ---------------------------------------------------------------------------
// Program ids
// ---------------------------------------------------------------------------

export const PROGRAM = {
  system: '11111111111111111111111111111111',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  computeBudget: 'ComputeBudget111111111111111111111111111111',
} as const

export const TOKEN_PROGRAMS: ReadonlySet<string> = new Set([PROGRAM.token, PROGRAM.token2022])

export const pk = (address: string): Uint8Array => {
  const b = base58.decode(address)
  if (b.length !== 32) throw new ConfigError(`not a 32-byte Solana address`, 'ADDRESS_INVALID')
  return b
}
export const b58 = (bytes: Uint8Array): string => base58.encode(bytes)

// ---------------------------------------------------------------------------
// Program-derived addresses
// ---------------------------------------------------------------------------

const PDA_MARKER = utf8ToBytes('ProgramDerivedAddress')

export function createProgramAddress(seeds: Uint8Array[], programId: string): string | undefined {
  for (const s of seeds) if (s.length > 32) throw new ConfigError('PDA seed longer than 32 bytes')
  const h = sha256(concatBytes(...seeds, pk(programId), PDA_MARKER))
  return isOnEd25519Curve(h) ? undefined : b58(h)
}

export function findProgramAddress(seeds: Uint8Array[], programId: string): [string, number] {
  for (let bump = 255; bump >= 0; bump--) {
    const addr = createProgramAddress([...seeds, new Uint8Array([bump])], programId)
    if (addr) return [addr, bump]
  }
  throw new ConfigError('no viable PDA bump')
}

/** Associated token account. The owner may be off-curve (a Squads vault). */
export const associatedTokenAddress = (owner: string, mint: string, tokenProgram: string): string =>
  findProgramAddress([pk(owner), pk(tokenProgram), pk(mint)], PROGRAM.ata)[0]

// ---------------------------------------------------------------------------
// Instructions and v0 messages
// ---------------------------------------------------------------------------

export interface AccountMeta {
  pubkey: string
  isSigner: boolean
  isWritable: boolean
}

export interface Instruction {
  programId: string
  accounts: AccountMeta[]
  data: Uint8Array
}

/** A decoded instruction as the guard sees it: account pubkeys in instruction order. */
export interface DecodedInstruction {
  programId: string
  accounts: string[]
  data: Uint8Array
}

export interface DecodedMessage {
  version: 0
  numRequiredSignatures: number
  numReadonlySigned: number
  numReadonlyUnsigned: number
  accountKeys: string[]
  recentBlockhash: string
  instructions: DecodedInstruction[]
  isWritable(index: number): boolean
}

export function compactU16(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new ConfigError('compact-u16 out of range')
  const out: number[] = []
  let v = n
  for (;;) {
    const b = v & 0x7f
    v >>= 7
    if (v === 0) { out.push(b); break }
    out.push(b | 0x80)
  }
  return new Uint8Array(out)
}

function readCompactU16(buf: Uint8Array, at: number): [number, number] {
  let v = 0
  for (let i = 0; i < 3; i++) {
    const b = buf[at + i]
    if (b === undefined) throw new ConfigError('truncated compact-u16')
    v |= (b & 0x7f) << (7 * i)
    if ((b & 0x80) === 0) return [v, at + i + 1]
  }
  throw new ConfigError('compact-u16 too long')
}

/** Compile a v0 message (no address lookup tables). The fee payer is always account 0. */
export function compileV0(feePayer: string, instructions: Instruction[], recentBlockhash: string): Uint8Array {
  const metas = new Map<string, { signer: boolean; writable: boolean; order: number }>()
  const touch = (pubkey: string, signer: boolean, writable: boolean) => {
    const m = metas.get(pubkey)
    if (m) { m.signer ||= signer; m.writable ||= writable }
    else metas.set(pubkey, { signer, writable, order: metas.size })
  }
  touch(feePayer, true, true)
  for (const ix of instructions) {
    for (const a of ix.accounts) touch(a.pubkey, a.isSigner, a.isWritable)
    touch(ix.programId, false, false)
  }
  const rank = (m: { signer: boolean; writable: boolean }) => (m.signer ? (m.writable ? 0 : 1) : m.writable ? 2 : 3)
  const keys = [...metas.entries()].sort(([ka, a], [kb, b]) => {
    if (ka === feePayer) return -1
    if (kb === feePayer) return 1
    return rank(a) - rank(b) || a.order - b.order
  })
  const index = new Map(keys.map(([k], i) => [k, i]))
  const numSigners = keys.filter(([, m]) => m.signer).length
  const numReadonlySigned = keys.filter(([, m]) => m.signer && !m.writable).length
  const numReadonlyUnsigned = keys.filter(([, m]) => !m.signer && !m.writable).length

  const parts: Uint8Array[] = [
    new Uint8Array([0x80, numSigners, numReadonlySigned, numReadonlyUnsigned]),
    compactU16(keys.length),
    ...keys.map(([k]) => pk(k)),
    pk(recentBlockhash),
    compactU16(instructions.length),
  ]
  for (const ix of instructions) {
    parts.push(
      new Uint8Array([index.get(ix.programId)!]),
      compactU16(ix.accounts.length),
      new Uint8Array(ix.accounts.map((a) => index.get(a.pubkey)!)),
      compactU16(ix.data.length),
      ix.data,
    )
  }
  parts.push(compactU16(0)) // no address table lookups
  return concatBytes(...parts)
}

/** Parse the exact bytes that will be signed. Only v0 without lookup tables is accepted. */
export function decodeV0(msg: Uint8Array): DecodedMessage {
  if (msg[0] !== 0x80) throw new ConfigError('only v0 messages are signed')
  const [numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned] = [msg[1]!, msg[2]!, msg[3]!]
  let at = 4
  let n: number
  ;[n, at] = readCompactU16(msg, at)
  const accountKeys: string[] = []
  for (let i = 0; i < n; i++, at += 32) {
    if (at + 32 > msg.length) throw new ConfigError('truncated account keys')
    accountKeys.push(b58(msg.subarray(at, at + 32)))
  }
  if (at + 32 > msg.length) throw new ConfigError('truncated blockhash')
  const recentBlockhash = b58(msg.subarray(at, at + 32))
  at += 32
  ;[n, at] = readCompactU16(msg, at)
  const instructions: DecodedInstruction[] = []
  for (let i = 0; i < n; i++) {
    const programIndex = msg[at++]
    let na: number
    ;[na, at] = readCompactU16(msg, at)
    const idx = Array.from(msg.subarray(at, at + na))
    at += na
    let nd: number
    ;[nd, at] = readCompactU16(msg, at)
    const data = msg.slice(at, at + nd)
    at += nd
    const key = (k: number | undefined) => {
      const v = k === undefined ? undefined : accountKeys[k]
      if (v === undefined) throw new ConfigError('instruction references a missing account')
      return v
    }
    instructions.push({ programId: key(programIndex), accounts: idx.map(key), data })
  }
  let lookups: number
  ;[lookups, at] = readCompactU16(msg, at)
  if (lookups !== 0) throw new ConfigError('address lookup tables are never signed')
  if (at !== msg.length) throw new ConfigError('trailing bytes after message')
  if (numRequiredSignatures > accountKeys.length) throw new ConfigError('header claims more signers than keys')
  const numKeys = accountKeys.length
  return {
    version: 0, numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned, accountKeys, recentBlockhash, instructions,
    isWritable: (i: number) =>
      i < numRequiredSignatures ? i < numRequiredSignatures - numReadonlySigned : i < numKeys - numReadonlyUnsigned,
  }
}

/** Wire format: compact(n) || signatures || message. */
export const serializeTransaction = (signatures: Uint8Array[], message: Uint8Array): Uint8Array =>
  concatBytes(compactU16(signatures.length), ...signatures, message)

// ---------------------------------------------------------------------------
// Instruction builders (only the ones sweeps use)
// ---------------------------------------------------------------------------

const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b }
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b }
export const readU32le = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at, true)
export const readU64le = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getBigUint64(at, true)

const meta = (pubkey: string, isSigner: boolean, isWritable: boolean): AccountMeta => ({ pubkey, isSigner, isWritable })

export const ix = {
  setComputeUnitLimit: (units: number): Instruction => ({
    programId: PROGRAM.computeBudget, accounts: [], data: concatBytes(new Uint8Array([2]), u32le(units)),
  }),
  setComputeUnitPrice: (microLamports: bigint): Instruction => ({
    programId: PROGRAM.computeBudget, accounts: [], data: concatBytes(new Uint8Array([3]), u64le(microLamports)),
  }),
  systemTransfer: (from: string, to: string, lamports: bigint): Instruction => ({
    programId: PROGRAM.system, accounts: [meta(from, true, true), meta(to, false, true)], data: concatBytes(u32le(2), u64le(lamports)),
  }),
  createAtaIdempotent: (payer: string, owner: string, mint: string, tokenProgram: string): Instruction => ({
    programId: PROGRAM.ata,
    accounts: [
      meta(payer, true, true), meta(associatedTokenAddress(owner, mint, tokenProgram), false, true), meta(owner, false, false),
      meta(mint, false, false), meta(PROGRAM.system, false, false), meta(tokenProgram, false, false),
    ],
    data: new Uint8Array([1]),
  }),
  transferChecked: (tokenProgram: string, source: string, mint: string, dest: string, owner: string, amount: bigint, decimals: number): Instruction => ({
    programId: tokenProgram,
    accounts: [meta(source, false, true), meta(mint, false, false), meta(dest, false, true), meta(owner, true, false)],
    data: concatBytes(new Uint8Array([12]), u64le(amount), new Uint8Array([decimals])),
  }),
  closeAccount: (tokenProgram: string, account: string, dest: string, owner: string): Instruction => ({
    programId: tokenProgram, accounts: [meta(account, false, true), meta(dest, false, true), meta(owner, true, false)], data: new Uint8Array([9]),
  }),
}

/** Human labels for plans: "token:transferChecked". */
export function describeInstruction(d: DecodedInstruction): string {
  const tag = d.data[0]
  if (d.programId === PROGRAM.computeBudget) return tag === 2 ? 'computeBudget:setComputeUnitLimit' : tag === 3 ? 'computeBudget:setComputeUnitPrice' : 'computeBudget:?'
  if (d.programId === PROGRAM.system) return d.data.length >= 4 && readU32le(d.data, 0) === 2 ? 'system:transfer' : 'system:?'
  if (d.programId === PROGRAM.ata) return tag === 1 ? 'ata:createIdempotent' : 'ata:?'
  if (TOKEN_PROGRAMS.has(d.programId)) return tag === 12 ? 'token:transferChecked' : tag === 9 ? 'token:closeAccount' : 'token:?'
  return `${d.programId}:?`
}
