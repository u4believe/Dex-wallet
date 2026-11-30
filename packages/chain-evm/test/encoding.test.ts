import { describe, expect, test } from 'vitest'
import { Transaction, TypedDataEncoder, getCreate2Address, keccak256, verifyAuthorization, Wallet } from 'ethers'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  CREATE2_FACTORY, SWEEPER_ADDRESS, SWEEP_DELEGATE_ADDRESS, TYPES, authorizationHash, domainSeparator, hashStruct,
  serializeSigned, signDigestWithKey, txSigningHash, typedDataDigest, encodePullWithPermit, encodeDelegateSweep,
  encodeTransferWithAuthorization, rlpEncode, quantity, type EvmTx,
} from '../src/index.js'
import { SWEEPER_INITCODE, SWEEP_DELEGATE_INITCODE } from '../src/contracts.generated.js'
import { Interface } from 'ethers'
import { readFileSync } from 'node:fs'

const KEY = '0x' + '42'.repeat(32)
const wallet = new Wallet(KEY)
const sk = Uint8Array.from(Buffer.from(KEY.slice(2), 'hex'))
const A = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'

describe('RLP', () => {
  test('canonical encodings', () => {
    const h = (x: Uint8Array) => bytesToHex(rlpEncode(x))
    expect(h(new Uint8Array())).toBe('80')
    expect(h(new Uint8Array([0x7f]))).toBe('7f')
    expect(h(new Uint8Array([0x80]))).toBe('8180')
    expect(bytesToHex(rlpEncode([]))).toBe('c0')
    expect(h(new Uint8Array(56).fill(1))).toBe('b838' + '01'.repeat(56))
    expect(bytesToHex(quantity(0n))).toBe('')
    expect(bytesToHex(quantity(1024n))).toBe('0400')
  })
})

describe('transactions match ethers byte for byte', () => {
  const base: EvmTx = {
    type: 2, chainId: 8453n, nonce: 7n, maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 2_000_000_000n,
    gasLimit: 65_000n, to: A, value: 123n, data: '0xdeadbeef',
  }

  test('type 2', () => {
    const sig = signDigestWithKey(sk, txSigningHash(base))
    const raw = '0x' + bytesToHex(serializeSigned(base, sig))
    const parsed = Transaction.from(raw)
    expect(parsed.from).toBe(wallet.address)
    expect(parsed.type).toBe(2)
    expect(parsed.chainId).toBe(8453n)
    expect(parsed.nonce).toBe(7)
    expect(parsed.to).toBe(A)
    expect(parsed.data).toBe('0xdeadbeef')
    expect(parsed.unsignedHash).toBe('0x' + bytesToHex(txSigningHash(base)))
  })

  test('type 4 with a signed authorization', () => {
    const auth = { chainId: 8453n, address: SWEEP_DELEGATE_ADDRESS, nonce: 3n }
    const authSig = signDigestWithKey(sk, authorizationHash(auth))
    const tx: EvmTx = { ...base, type: 4, value: 0n, authorizationList: [{ ...auth, ...authSig }] }
    const raw = '0x' + bytesToHex(serializeSigned(tx, signDigestWithKey(sk, txSigningHash(tx))))
    const parsed = Transaction.from(raw)
    expect(parsed.type).toBe(4)
    expect(parsed.from).toBe(wallet.address)
    const a = parsed.authorizationList![0]!
    expect(a.address).toBe(SWEEP_DELEGATE_ADDRESS)
    expect(a.nonce).toBe(3n)
    expect(a.chainId).toBe(8453n)
    expect(verifyAuthorization({ address: a.address, nonce: a.nonce, chainId: a.chainId }, a.signature)).toBe(wallet.address)
  })
})

describe('EIP-712 digests match ethers', () => {
  const domain = { name: 'USD Coin', version: '2', chainId: 8453n, verifyingContract: A }
  test('domain separator', () => {
    expect('0x' + bytesToHex(domainSeparator(domain))).toBe(TypedDataEncoder.hashDomain(domain))
  })
  test('TransferWithAuthorization', () => {
    const msg = { from: A, to: wallet.address, value: 5n, validAfter: 1n, validBefore: 2n, nonce: '0x' + '11'.repeat(32) }
    const ours = typedDataDigest(domainSeparator(domain), hashStruct(TYPES.transferWithAuthorization, [
      { t: 'address', v: msg.from }, { t: 'address', v: msg.to }, { t: 'uint', v: msg.value },
      { t: 'uint', v: msg.validAfter }, { t: 'uint', v: msg.validBefore }, { t: 'bytes32', v: msg.nonce },
    ]))
    const types = { TransferWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    ] }
    expect('0x' + bytesToHex(ours)).toBe(TypedDataEncoder.hash(domain, types, msg))
  })
  test('Permit', () => {
    const msg = { owner: A, spender: SWEEPER_ADDRESS, value: 9n, nonce: 0n, deadline: 99n }
    const ours = typedDataDigest(domainSeparator(domain), hashStruct(TYPES.permit, [
      { t: 'address', v: msg.owner }, { t: 'address', v: msg.spender }, { t: 'uint', v: msg.value }, { t: 'uint', v: msg.nonce }, { t: 'uint', v: msg.deadline },
    ]))
    const types = { Permit: [
      { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ] }
    expect('0x' + bytesToHex(ours)).toBe(TypedDataEncoder.hash(domain, types, msg))
  })
})

describe('calldata matches ethers ABI encoding', () => {
  test('pullWithPermit / sweep / transferWithAuthorization', () => {
    const iface = new Interface([
      'function pullWithPermit(address,address,address,uint256,uint256,bytes,bytes)',
      'function sweep(address,address,uint256,uint256,bytes)',
      'function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)',
    ])
    const sig65 = '0x' + 'ab'.repeat(65)
    expect(encodePullWithPermit({ token: A, owner: A, treasury: A, amount: 5n, deadline: 6n, permitSig: sig65, sweepSig: '0x' + 'cd'.repeat(65) }))
      .toBe(iface.encodeFunctionData('pullWithPermit', [A, A, A, 5n, 6n, sig65, '0x' + 'cd'.repeat(65)]))
    expect(encodeDelegateSweep({ token: A, treasury: A, amount: 1n, deadline: 2n, sig: sig65 }))
      .toBe(iface.encodeFunctionData('sweep', [A, A, 1n, 2n, sig65]))
    const r = 0x1234n, s = 0x5678n
    expect(encodeTransferWithAuthorization({ from: A, to: A, value: 1n, validAfter: 2n, validBefore: 3n, nonce: '0x' + '77'.repeat(32), v: 28, r, s }))
      .toBe(iface.encodeFunctionData('transferWithAuthorization', [A, A, 1n, 2n, 3n, '0x' + '77'.repeat(32), 28, '0x' + r.toString(16).padStart(64, '0'), '0x' + s.toString(16).padStart(64, '0')]))
  })
})

describe('deterministic deployment', () => {
  test('CREATE2 addresses match ethers', () => {
    expect(SWEEPER_ADDRESS).toBe(getCreate2Address(CREATE2_FACTORY, '0x' + '00'.repeat(32), keccak256(SWEEPER_INITCODE)))
    expect(SWEEP_DELEGATE_ADDRESS).toBe(getCreate2Address(CREATE2_FACTORY, '0x' + '00'.repeat(32), keccak256(SWEEP_DELEGATE_INITCODE)))
  })
  test('generated initcode equals the current Foundry build (no drift)', () => {
    const art = (n: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/${n}.sol/${n}.json`, import.meta.url), 'utf8')).bytecode.object
    expect(SWEEPER_INITCODE).toBe(art('Sweeper'))
    expect(SWEEP_DELEGATE_INITCODE).toBe(art('SweepDelegate'))
  })
})
