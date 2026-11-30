import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { ed25519 } from '@noble/curves/ed25519.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { base58 } from '@scure/base'
import { RpcTransport } from '@dex-wallet/jsonrpc'
import { PROGRAM, associatedTokenAddress, compileV0, ix, serializeTransaction, type Instruction } from '../src/index.js'

const BIN = process.env.SOLANA_TEST_VALIDATOR ?? join(homedir(), '.local/share/solana/install/active_release/bin/solana-test-validator')

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)) })
    s.on('error', reject)
  })

/** A test-only keypair that controls the mints we install. */
export const authoritySecret = new Uint8Array(32).fill(7)
export const authority = base58.encode(ed25519.getPublicKey(authoritySecret))

const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b }
const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b }

/** SPL Mint layout (82 bytes): COption<authority>, supply, decimals, initialized, COption<freeze>. */
function mintAccountJson(address: string, decimals: number) {
  const data = concatBytes(u32le(1), base58.decode(authority), u64le(0n), new Uint8Array([decimals, 1]), u32le(0), new Uint8Array(32))
  return { pubkey: address, account: { lamports: 1_461_600, data: [Buffer.from(data).toString('base64'), 'base64'], owner: PROGRAM.token, executable: false, rentEpoch: 0, space: 82 } }
}

export interface Validator {
  url: string
  rpc: RpcTransport
  genesisHash: string
  stop(): void
  airdrop(to: string, lamports: bigint): Promise<void>
  /** Create `owner`'s ATA (if needed) and mint `amount` into it, signed by the test authority. */
  mintTo(mint: string, owner: string, amount: bigint): Promise<void>
  balance(addr: string, commitment?: 'confirmed' | 'finalized'): Promise<bigint>
  tokenBalance(tokenAccount: string): Promise<bigint | null>
  exists(addr: string): Promise<boolean>
  waitFinalized(check: () => Promise<boolean>, timeoutMs?: number): Promise<void>
}

export async function startValidator(mints: Array<{ address: string; decimals: number }>): Promise<Validator> {
  const dir = mkdtempSync(join(tmpdir(), 'dwk-solana-'))
  const args = ['--reset', '--quiet', '--ledger', join(dir, 'ledger')]
  for (const m of mints) {
    const f = join(dir, `${m.address}.json`)
    writeFileSync(f, JSON.stringify(mintAccountJson(m.address, m.decimals)))
    args.push('--account', m.address, f)
  }
  const port = await freePort()
  const lo = 20000 + Math.floor(Math.random() * 20000)
  args.push('--rpc-port', String(port), '--faucet-port', String(await freePort()), '--dynamic-port-range', `${lo}-${lo + 50}`, '--gossip-port', String(lo + 60))
  const proc: ChildProcess = spawn(BIN, args, { stdio: 'ignore', cwd: dir })
  const url = `http://127.0.0.1:${port}`
  const rpc = new RpcTransport({ urls: [url], timeoutMs: 5_000, maxRounds: 1 })
  let genesisHash = ''
  for (let i = 0; i < 300 && !genesisHash; i++) {
    try {
      if ((await rpc.request<string>('getHealth')) === 'ok') genesisHash = await rpc.request<string>('getGenesisHash')
    } catch { await sleep(200) }
  }
  if (!genesisHash) { proc.kill('SIGKILL'); throw new Error('solana-test-validator did not start') }

  const confirm = async (sig: string) => {
    for (let i = 0; i < 150; i++) {
      const s = await rpc.request<{ value: Array<{ confirmationStatus?: string; err: unknown } | null> }>('getSignatureStatuses', [[sig]])
      const v = s.value[0]
      if (v?.err) throw new Error(`tx failed: ${JSON.stringify(v.err)}`)
      if (v?.confirmationStatus === 'confirmed' || v?.confirmationStatus === 'finalized') return
      await sleep(200)
    }
    throw new Error('tx not confirmed')
  }
  const sendAsAuthority = async (instructions: Instruction[]) => {
    const { value } = await rpc.request<{ value: { blockhash: string } }>('getLatestBlockhash', [{ commitment: 'confirmed' }])
    const msg = compileV0(authority, instructions, value.blockhash)
    const raw = serializeTransaction([ed25519.sign(msg, authoritySecret)], msg)
    await confirm(await rpc.request<string>('sendTransaction', [Buffer.from(raw).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]))
  }

  const v: Validator = {
    url, rpc, genesisHash,
    stop: () => { proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) },
    async airdrop(to, lamports) {
      await confirm(await rpc.request<string>('requestAirdrop', [to, Number(lamports), { commitment: 'confirmed' }]))
    },
    async mintTo(mint, owner, amount) {
      if ((await v.balance(authority)) < 10n ** 9n) await v.airdrop(authority, 10n * 10n ** 9n)
      const ata = associatedTokenAddress(owner, mint, PROGRAM.token)
      await sendAsAuthority([
        ix.createAtaIdempotent(authority, owner, mint, PROGRAM.token),
        { programId: PROGRAM.token, accounts: [
          { pubkey: mint, isSigner: false, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true },
          { pubkey: authority, isSigner: true, isWritable: false },
        ], data: concatBytes(new Uint8Array([7]), u64le(amount)) }, // MintTo
      ])
    },
    async balance(addr, commitment = 'confirmed') {
      return BigInt((await rpc.request<{ value: number }>('getBalance', [addr, { commitment }])).value)
    },
    async tokenBalance(acct) {
      const r = await rpc.request<{ value: { amount: string } }>('getTokenAccountBalance', [acct, { commitment: 'confirmed' }]).catch(() => null)
      return r ? BigInt(r.value.amount) : null
    },
    async exists(addr) {
      return (await rpc.request<{ value: unknown }>('getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }])).value !== null
    },
    async waitFinalized(check, timeoutMs = 60_000) {
      const until = Date.now() + timeoutMs
      while (!(await check())) {
        if (Date.now() > until) throw new Error('timed out waiting for finalization')
        await sleep(500)
      }
    },
  }
  return v
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
