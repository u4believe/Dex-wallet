// Creates (once) a Nile-only test secret and funder key in .env.nile, then prints the
// addresses to fund from the Nile faucet. TESTNET ONLY. Never reuse these on mainnet.
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Dwp1Keyring } from '@dex-wallet/core'
import { utils } from 'tronweb'

const file = new URL('../.env.nile', import.meta.url)
if (!existsSync(file)) {
  writeFileSync(file, `# NILE TESTNET ONLY — generated ${new Date().toISOString()}\nTRON_TEST_SECRET=0x${randomBytes(32).toString('hex')}\nTRON_FUNDER_KEY=${randomBytes(32).toString('hex')}\n`)
  chmodSync(file, 0o600)
  console.log('created .env.nile (mode 600, gitignored)')
}
const env = Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => l.split('=')))
const kr = Dwp1Keyring.fromMasterSecret(env.TRON_TEST_SECRET)
console.log('relayer  (fund with ~2000 Nile TRX):', kr.relayerAddress('tron'))
console.log('funder   (fund with Nile TRX + Nile USDT):', utils.crypto.pkToAddress(env.TRON_FUNDER_KEY))
console.log('treasury (derived, receives sweeps):', kr.deriveAddress('nile-treasury', 'tron'))
kr.destroy()
