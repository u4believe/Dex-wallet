/**
 * Example: a deposit API.
 *   GET  /users/:userId/deposit-addresses   → one address per enabled family (pure: no I/O)
 *   POST /webhooks/alchemy                  → Alchemy Address Activity, verified over the RAW body
 *
 * The webhook is not the credit path: handleWebhook verifies the signature,
 * re-reads each transfer from chain, nudges that user's sweep, and returns only
 * finalized, chain-verified deposits. With creditPolicy 'on-sweep' (the
 * default), credits come from the sweeper worker (see ../sweeper-worker).
 *
 * Secrets come from the environment. In production, run sweep signing in the
 * reference signer service instead, so this process holds no secret at all.
 */
import express from 'express'
import { createWalletKit } from '@dex-wallet/sdk'
import { WebhookSignatureError } from '@dex-wallet/core'
import { alchemyIndexer } from '@dex-wallet/indexer-alchemy'
import { Registry } from '@dex-wallet/core'

const env = (k: string): string => {
  const v = process.env[k]
  if (!v) throw new Error(`missing ${k}`)
  return v
}

const networks = { base: { rpc: [env('BASE_RPC')] } }
const kit = await createWalletKit({
  masterSecret: env('MASTER_SECRET'),
  expectedFingerprint: env('EXPECTED_FINGERPRINT'),
  treasury: { evm: env('TREASURY_EVM') },
  networks,
  indexers: { base: alchemyIndexer({ networkId: 'base', registry: Registry.builtin().configure({ networks }), signingKey: env('ALCHEMY_SIGNING_KEY') }) },
})

/** Your users table: the immutable internal id IS the deposit address. Never an email. */
async function knownUserIds(): Promise<string[]> {
  return (process.env.USER_IDS ?? '').split(',').filter(Boolean)
}

const app = express()

app.get('/users/:userId/deposit-addresses', (req, res) => {
  res.json({ userId: req.params.userId, addresses: kit.getDepositAddresses(req.params.userId), fingerprint: kit.fingerprint() })
})

// Raw body: the signature is over these exact bytes, checked BEFORE any JSON parsing.
app.post('/webhooks/alchemy', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  try {
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(',') : (v ?? '')]))
    const deposits = await kit.handleWebhook('base', { headers, rawBody: new Uint8Array(req.body as Buffer) }, { userIds: await knownUserIds() })
    res.json({ accepted: deposits.length })
  } catch (e) {
    if (e instanceof WebhookSignatureError) return void res.status(401).end()
    res.status(500).end()
  }
})

app.listen(Number(process.env.PORT ?? 3000), () => console.log('deposit api listening'))
