import { describe, expect, test } from 'vitest'
import { PublicKey, VersionedTransaction } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { Dwp1Keyring } from '@dex-wallet/core'
import {
  PROGRAM, SigningRefusedError, SolanaSweepSigner, associatedTokenAddress, compactU16, compileV0, decodeV0,
  findProgramAddress, ix, keyringSolanaRelayer, serializeTransaction,
} from '../src/index.js'

const kr = Dwp1Keyring.fromMasterSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const user = kr.deriveAddress('u1', 'solana')
const relayer = kr.relayerAddress('solana')
const TREASURY = kr.deriveAddress('treasury-for-tests', 'solana')
const ATTACKER = kr.deriveAddress('attacker', 'solana')
const BLOCKHASH = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'

describe('encoding matches @solana/web3.js', () => {
  test('compact-u16', () => {
    expect([...compactU16(0)]).toEqual([0])
    expect([...compactU16(127)]).toEqual([0x7f])
    expect([...compactU16(128)]).toEqual([0x80, 0x01])
    expect([...compactU16(16384)]).toEqual([0x80, 0x80, 0x01])
  })

  test('PDA and ATA derivation', async () => {
    const [ours, bump] = findProgramAddress([new PublicKey(user).toBytes(), new PublicKey(PROGRAM.token).toBytes(), new PublicKey(USDC).toBytes()], PROGRAM.ata)
    const [theirs, theirBump] = await PublicKey.findProgramAddress(
      [new PublicKey(user).toBytes(), new PublicKey(PROGRAM.token).toBytes(), new PublicKey(USDC).toBytes()], new PublicKey(PROGRAM.ata),
    )
    expect(ours).toBe(theirs.toBase58())
    expect(bump).toBe(theirBump)
    expect(associatedTokenAddress(user, USDC, PROGRAM.token)).toBe(ours)
  })

  test('v0 message and transaction round-trip through web3.js', () => {
    const ata = associatedTokenAddress(user, USDC, PROGRAM.token)
    const tAta = associatedTokenAddress(TREASURY, USDC, PROGRAM.token)
    const ixs = [
      ix.setComputeUnitLimit(60_000), ix.setComputeUnitPrice(5_000n),
      ix.createAtaIdempotent(relayer, TREASURY, USDC, PROGRAM.token),
      ix.transferChecked(PROGRAM.token, ata, USDC, tAta, user, 1_000_000n, 6),
      ix.closeAccount(PROGRAM.token, ata, relayer, user),
    ]
    const msg = compileV0(relayer, ixs, BLOCKHASH)
    const sig = (k: Uint8Array) => ed25519.sign(msg, k)
    const relayerSig = kr.withRelayerKey('solana', (k) => sig(k.privateKey))
    const userSig = kr.withUserKey('u1', 'solana', (k) => sig(k.privateKey))
    const vt = VersionedTransaction.deserialize(serializeTransaction([relayerSig, userSig], msg))
    expect(vt.message.version).toBe(0)
    const keys = vt.message.staticAccountKeys.map((k) => k.toBase58())
    expect(keys[0]).toBe(relayer)
    expect(keys[1]).toBe(user)
    expect(vt.message.header.numRequiredSignatures).toBe(2)
    expect(vt.message.recentBlockhash).toBe(BLOCKHASH)
    expect(vt.message.compiledInstructions.map((c) => keys[c.programIdIndex])).toEqual([
      PROGRAM.computeBudget, PROGRAM.computeBudget, PROGRAM.ata, PROGRAM.token, PROGRAM.token,
    ])
    // signatures verify over the message bytes
    expect(ed25519.verify(vt.signatures[0]!, vt.message.serialize(), new PublicKey(relayer).toBytes())).toBe(true)
    expect(ed25519.verify(vt.signatures[1]!, vt.message.serialize(), new PublicKey(user).toBytes())).toBe(true)
    // our decoder reads back what we wrote
    const d = decodeV0(msg)
    expect(d.instructions[3]!.accounts).toEqual([ata, USDC, tAta, user])
    expect(d.isWritable(0)).toBe(true)
  })
})

describe('signing guard', () => {
  const signer = new SolanaSweepSigner(kr, keyringSolanaRelayer(kr), { treasury: TREASURY, mints: new Map([[USDC, PROGRAM.token]]) })
  const ata = associatedTokenAddress(user, USDC, PROGRAM.token)
  const tAta = associatedTokenAddress(TREASURY, USDC, PROGRAM.token)
  const good = () => [
    ix.setComputeUnitLimit(60_000), ix.setComputeUnitPrice(5_000n),
    ix.createAtaIdempotent(relayer, TREASURY, USDC, PROGRAM.token),
    ix.transferChecked(PROGRAM.token, ata, USDC, tAta, user, 1n, 6),
    ix.closeAccount(PROGRAM.token, ata, relayer, user),
  ]
  const msg = (ixs = good(), payer = relayer) => compileV0(payer, ixs, BLOCKHASH)
  const refused = (m: Uint8Array, re: RegExp) => expect(signer.sign('u1', m)).rejects.toThrow(re)

  test('allows the canonical token sweep and native sweep', async () => {
    await expect(signer.sign('u1', msg())).resolves.toHaveLength(2)
    await expect(signer.sign('u1', msg([ix.systemTransfer(user, TREASURY, 5n)]))).resolves.toHaveLength(2)
  })
  test('refuses a non-treasury destination', async () => {
    await refused(msg([ix.systemTransfer(user, ATTACKER, 5n)]), /not the treasury/)
    const atkAta = associatedTokenAddress(ATTACKER, USDC, PROGRAM.token)
    await refused(msg([ix.transferChecked(PROGRAM.token, ata, USDC, atkAta, user, 1n, 6)]), /treasury ATA/)
    await refused(msg([ix.createAtaIdempotent(relayer, ATTACKER, USDC, PROGRAM.token), ix.transferChecked(PROGRAM.token, ata, USDC, tAta, user, 1n, 6)]), /owner is not the treasury/)
  })
  test('refuses rent going anywhere but the relayer', async () => {
    await refused(msg([ix.closeAccount(PROGRAM.token, ata, ATTACKER, user)]), /relayer/)
  })
  test('refuses wrong fee payer, unknown mints, unknown programs, other token instructions', async () => {
    await refused(msg(good(), ATTACKER), /fee payer|signers/)
    const FAKE = kr.deriveAddress('fake-mint', 'solana')
    await refused(msg([ix.transferChecked(PROGRAM.token, ata, FAKE, associatedTokenAddress(TREASURY, FAKE, PROGRAM.token), user, 1n, 6)]), /registry mint/)
    await refused(msg([{ programId: ATTACKER, accounts: [{ pubkey: user, isSigner: true, isWritable: true }], data: new Uint8Array([0]) }]), /not allowlisted/)
    // SPL Approve (tag 4): delegating the user's tokens is never allowed
    await refused(msg([{ programId: PROGRAM.token, accounts: [{ pubkey: ata, isSigner: false, isWritable: true }, { pubkey: ATTACKER, isSigner: false, isWritable: false }, { pubkey: user, isSigner: true, isWritable: false }], data: new Uint8Array([4, 1, 0, 0, 0, 0, 0, 0, 0]) }]), /not allowlisted/)
  })
  test('caps compute price and units', async () => {
    await refused(msg([ix.setComputeUnitPrice(10n ** 12n), ix.systemTransfer(user, TREASURY, 1n)]), /price above cap/)
    await refused(msg([ix.setComputeUnitLimit(1_400_000), ix.systemTransfer(user, TREASURY, 1n)]), /limit above cap/)
  })
  test('refuses treasury == user deposit address; lookup tables and legacy messages', async () => {
    const s = new SolanaSweepSigner(kr, keyringSolanaRelayer(kr), { treasury: user, mints: new Map() })
    expect(() => s.userAddress('u1')).toThrow(/own deposit address/)
    const legacy = msg().slice(1)
    await expect(signer.sign('u1', legacy)).rejects.toThrow(/v0/)
    const withLookup = msg()
    withLookup[withLookup.length - 1] = 1
    await expect(signer.sign('u1', withLookup)).rejects.toThrow()
  })
  test('errors are typed', async () => {
    const e = await signer.sign('u1', msg([ix.systemTransfer(user, ATTACKER, 5n)])).catch((x) => x)
    expect(e).toBeInstanceOf(SigningRefusedError)
  })
})
