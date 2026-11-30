import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ContractFactory, JsonRpcProvider, Contract, type JsonRpcSigner, type InterfaceAbi } from 'ethers'

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })

export interface Anvil {
  url: string
  provider: JsonRpcProvider
  signer: JsonRpcSigner
  mine(blocks: number): Promise<void>
  /** Mine past anvil's `finalized` tag, which trails latest by 64 blocks. */
  finalize(): Promise<void>
  setBalanceFor(address: string, wei: bigint): Promise<void>
  stop(): Promise<void>
}

export async function startAnvil(chainId: number): Promise<Anvil> {
  const port = await freePort()
  const proc: ChildProcess = spawn('anvil', ['--port', String(port), '--chain-id', String(chainId), '--silent'], { stdio: 'ignore' })
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })
      if (r.ok) break
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  const provider = new JsonRpcProvider(url, chainId, { staticNetwork: true, cacheTimeout: -1 })
  const signer = await provider.getSigner(0)
  const mine = async (blocks: number) => { await provider.send('anvil_mine', [`0x${blocks.toString(16)}`]) }
  return {
    url, provider, signer, mine,
    finalize: () => mine(65),
    setBalanceFor: async (address, wei) => { await provider.send('anvil_setBalance', [address, '0x' + wei.toString(16)]) },
    stop: async () => {
      provider.destroy()
      proc.kill('SIGKILL')
    },
  }
}

const ARTIFACT = fileURLToPath(new URL('./foundry/out/TestContracts.sol/', import.meta.url))
export const artifact = (name: string): { abi: InterfaceAbi; bytecode: string; deployed: string } => {
  const j = JSON.parse(readFileSync(`${ARTIFACT}${name}.json`, 'utf8'))
  return { abi: j.abi, bytecode: j.bytecode.object, deployed: j.deployedBytecode.object }
}

export async function deploy(a: Anvil, name: string): Promise<Contract> {
  const { abi, bytecode } = artifact(name)
  const c = await new ContractFactory(abi, bytecode, a.signer).deploy()
  await c.waitForDeployment()
  return c as Contract
}

/** Install TestToken code at a real registry address and initialise it. */
export async function installToken(a: Anvil, address: string, symbol: string, decimals: number): Promise<Contract> {
  const { abi, deployed } = artifact('TestToken')
  await a.provider.send('anvil_setCode', [address, deployed])
  const c = new Contract(address, abi, a.signer)
  await (await c.getFunction('init')(symbol, decimals)).wait()
  return c
}

export async function installCode(a: Anvil, address: string, name: string): Promise<Contract> {
  const { abi, deployed } = artifact(name)
  await a.provider.send('anvil_setCode', [address, deployed])
  return new Contract(address, abi, a.signer)
}
