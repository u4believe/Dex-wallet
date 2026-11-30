// Child process for the crash-and-resume test. It runs a real watch loop and is
// SIGKILLed by the parent at a chosen point. Plain JS over the built packages.
//   MODE=mid-sweep      : block (forever) just before broadcasting the user's transfer (after the drip)
//   MODE=before-credit  : sweep fully, then hang inside onSweep (the credit is never written)
import { Dwp1Keyring, Registry } from '../../core/dist/index.js'
import { EvmSweeper } from '../../chain-evm/dist/index.js'
import { Orchestrator } from '../dist/index.js'

const { RPC, MNEMONIC, TREASURY, USER_ID, MODE } = process.env
const kr = Dwp1Keyring.fromMasterSecret(MNEMONIC)
const registry = Registry.builtin().configure({ networks: { base: { rpc: [RPC] } } })
let sends = 0
const fetchHook = async (url, init) => {
  const body = String(init?.body ?? '')
  if (MODE === 'mid-sweep' && body.includes('eth_sendRawTransaction')) {
    sends++
    if (sends === 2) {
      console.log('BEFORE_TRANSFER') // the drip is out; the transfer never will be
      await new Promise(() => {})
    }
  }
  return fetch(url, init)
}
const sweeper = new EvmSweeper({ network: registry.getNetwork('base'), registry, keyring: kr, treasury: TREASURY, fetch: fetchHook, receiptPollMs: 50 })
const kit = new Orchestrator({ registry, keyring: kr, sweepers: [sweeper] })
await kit.watch({
  userIds: [USER_ID],
  intervalMs: 200,
  onSweep: async () => {
    console.log('CREDITING')
    await new Promise(() => {}) // killed here: the ledger write never happens
  },
  onError: (e) => console.log('ERROR', e.message),
})
