import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { AbiCoder, Contract, JsonRpcProvider, keccak256, toBeHex, zeroPadValue } from 'ethers'
import { deploymentTx } from '../src/index.js'

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })

export const FORK_SOURCES: Record<string, string> = {
  ethereum: process.env.ETH_RPC ?? 'https://ethereum-rpc.publicnode.com',
  base: process.env.BASE_RPC ?? 'https://mainnet.base.org',
  arbitrum: process.env.ARB_RPC ?? 'https://arb1.arbitrum.io/rpc',
  optimism: process.env.OP_RPC ?? 'https://optimism-rpc.publicnode.com',
  polygon: process.env.POLYGON_RPC ?? 'https://polygon-bor-rpc.publicnode.com',
  bsc: process.env.BSC_RPC ?? 'https://bsc-rpc.publicnode.com',
  monad: process.env.MONAD_RPC ?? 'https://rpc.monad.xyz',
}

export interface Fork {
  networkId: string
  url: string
  provider: JsonRpcProvider
  stop(): void
  mine(n: number): Promise<void>
  /** anvil's `finalized` tag trails latest by 64 blocks. */
  finalize(): Promise<void>
  setBalance(address: string, wei: bigint): Promise<void>
  /** forge-style `deal`: find the balanceOf mapping slot by probing, then write it. */
  dealToken(token: string, owner: string, amount: bigint): Promise<void>
  deploySweepContracts(): Promise<void>
}

export async function startFork(networkId: string): Promise<Fork> {
  const port = await freePort()
  const block = process.env[`FORK_BLOCK_${networkId.toUpperCase()}`]
  const args = ['--port', String(port), '--fork-url', FORK_SOURCES[networkId]!, '--silent', '--hardfork', 'prague', '--no-rate-limit']
  if (block) args.push('--fork-block-number', block)
  const proc = spawn('anvil', args, { stdio: 'ignore' })
  const url = `http://127.0.0.1:${port}`
  let up = false
  for (let i = 0; i < 300 && !up; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })
      up = r.ok
    } catch { await new Promise((r) => setTimeout(r, 200)) }
  }
  if (!up) { proc.kill('SIGKILL'); throw new Error(`fork of ${networkId} did not start`) }
  const provider = new JsonRpcProvider(url, undefined, { staticNetwork: true, cacheTimeout: -1 })
  const send = (m: string, p: unknown[]) => provider.send(m, p)
  const mine = async (n: number) => { await send('anvil_mine', [toBeHex(n)]) }

  const fork: Fork = {
    networkId, url, provider, mine,
    stop: () => { provider.destroy(); proc.kill('SIGKILL') },
    finalize: () => mine(65),
    setBalance: async (a, wei) => { await send('anvil_setBalance', [a, toBeHex(wei)]) },
    async dealToken(token, owner, amount) {
      const erc = new Contract(token, ['function balanceOf(address) view returns (uint256)'], provider)
      const coder = AbiCoder.defaultAbiCoder()
      for (let slot = 0; slot < 64; slot++) {
        for (const order of ['solidity', 'vyper'] as const) {
          const key = order === 'solidity'
            ? keccak256(coder.encode(['address', 'uint256'], [owner, slot]))
            : keccak256(coder.encode(['uint256', 'address'], [slot, owner]))
          const prev = await send('eth_getStorageAt', [token, key, 'latest'])
          await send('anvil_setStorageAt', [token, key, zeroPadValue(toBeHex(amount), 32)])
          if ((await erc.getFunction('balanceOf')(owner)) === amount) return
          await send('anvil_setStorageAt', [token, key, prev])
        }
      }
      throw new Error(`could not find the balance slot of ${token}`)
    },
    async deploySweepContracts() {
      const [funder] = (await send('eth_accounts', [])) as string[]
      for (const which of ['sweeper', 'delegate'] as const) {
        const d = deploymentTx(which)
        if ((await provider.getCode(d.expectedAddress)) !== '0x') continue
        const hash = await send('eth_sendTransaction', [{ from: funder, to: d.to, data: d.data, gas: toBeHex(3_000_000) }])
        await provider.waitForTransaction(hash as string)
        if ((await provider.getCode(d.expectedAddress)) === '0x') throw new Error(`${which} not deployed at ${d.expectedAddress}`)
      }
    },
  }
  return fork
}
