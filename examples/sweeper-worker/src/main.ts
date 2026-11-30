/**
 * Example: the sweeper worker. Credit-on-sweep into Postgres with the spec's
 * idempotency contract: one atomic statement, safe to retry forever.
 *
 * Run EXACTLY ONE of these per relayer per network (or give the EVM sweepers a
 * shared @dex-wallet/nonce-redis store). Kill it at any point and restart it:
 * `recovery` reconciles recent treasury inbounds against the credits table and
 * credits anything a crash interrupted — the ON CONFLICT makes that harmless.
 */
import pg from 'pg'
import { createWalletKit, type Logger } from '@dex-wallet/sdk'
import type { CreditEvent } from '@dex-wallet/core'

const env = (k: string): string => {
  const v = process.env[k]
  if (!v) throw new Error(`missing ${k}`)
  return v
}

const db = new pg.Pool({ connectionString: env('DATABASE_URL') })
await db.query(`
  create table if not exists credits (
    credit_id  text primary key,
    user_id    text        not null,
    asset_id   text        not null,
    amount     numeric(78,0) not null,
    created_at timestamptz not null default now()
  );
  create table if not exists balances (
    user_id  text not null,
    asset_id text not null,
    amount   numeric(78,0) not null default 0,
    primary key (user_id, asset_id)
  );`)

/** Atomic, and a no-op on every retry: if the insert conflicts, `ins` is empty and nothing is updated. */
async function credit(e: CreditEvent): Promise<void> {
  await db.query(
    `with ins as (
       insert into credits (credit_id, user_id, asset_id, amount) values ($1, $2, $3, $4)
       on conflict (credit_id) do nothing
       returning 1
     )
     insert into balances (user_id, asset_id, amount)
     select $2, $3, $4 from ins
     on conflict (user_id, asset_id) do update set amount = balances.amount + excluded.amount`,
    [e.creditId, e.userId, e.assetId, e.amount.toString()], // bigint → numeric(78,0), never a float
  )
}

const logger: Logger = {
  info: (m, f) => console.log(m, f),
  warn: (m, f) => console.warn(m, f),
  error: (m, f) => console.error(m, f),
}

const kit = await createWalletKit({
  masterSecret: env('MASTER_SECRET'),
  expectedFingerprint: env('EXPECTED_FINGERPRINT'),
  treasury: { evm: env('TREASURY_EVM') },
  networks: { base: { rpc: [env('BASE_RPC')] } },
  limits: {
    relayerSpendPerHour: { base: 10n ** 17n }, // 0.1 ETH/hour: the control that stops a dust flood overnight
    sweepsPerAddressPerHour: 4,
    relayer: { base: { low: 5n * 10n ** 16n, critical: 10n ** 16n } },
  },
  logger,
})

async function* userIds(): AsyncIterable<string> {
  const r = await db.query<{ user_id: string }>('select user_id from users') // your users table
  for (const row of r.rows) yield row.user_id
}

const stop = await kit.watch({
  userIds,
  intervalMs: 60_000,
  onSweep: credit,
  onError: (e) => console.error('sweep error', (e as { code?: string }).code ?? '', e.message),
  recovery: {
    lookbackBlocks: { base: 43_200n }, // ~1 day of Base blocks
    isCredited: async (ids) => new Set((await db.query<{ credit_id: string }>('select credit_id from credits where credit_id = any($1)', [ids])).rows.map((r) => r.credit_id)),
  },
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { void stop().then(() => db.end()).then(() => process.exit(0)) })
}
