# Credits ledger: the idempotency contract

The SDK hands you events with a unique id: `CreditEvent.creditId` (credit-on-sweep: the sweep transaction hash) or `DepositEvent.depositId` (credit-on-deposit: `network:txHash:eventIndex`). Your job is **one atomic write that is safe to retry forever**. The SDK retries a failing handler, crash recovery (`reconcile`) re-delivers, and webhooks may arrive twice. All of that must be a no-op the second time.

The pattern people reach for (read the balance, add, write it back) **double-credits under retry**. Don't use it.

Amounts are base-unit integers (`bigint`). Never store them as floats or fixed-scale decimals: a uint256 needs 78 digits.

## Postgres (verified)

```sql
create table credits (
  credit_id  text primary key,          -- creditId or depositId
  user_id    text        not null,
  asset_id   text        not null,
  amount     numeric(78,0) not null,    -- base units, uint256 range
  created_at timestamptz not null default now()
);
create table balances (
  user_id  text not null,
  asset_id text not null,
  amount   numeric(78,0) not null default 0,
  primary key (user_id, asset_id)
);

-- atomic, and a no-op on every retry: if the insert conflicts, `ins` is empty and nothing is added
with ins as (
  insert into credits (credit_id, user_id, asset_id, amount)
  values ($1, $2, $3, $4)
  on conflict (credit_id) do nothing
  returning 1
)
insert into balances (user_id, asset_id, amount)
select $2, $3, $4 from ins
on conflict (user_id, asset_id) do update set amount = balances.amount + excluded.amount;
```

Verified on Postgres 16: the same credit three times gives one row and the correct balance, and `2^256 − 1` stores exactly. `examples/sweeper-worker` uses this statement.

## MySQL / MariaDB (reference)

MySQL has no `RETURNING` on conflict, so do both statements in one transaction and branch on the insert's affected-row count:

```sql
START TRANSACTION;
INSERT IGNORE INTO credits (credit_id, user_id, asset_id, amount) VALUES (?, ?, ?, ?);
-- application: only if affectedRows === 1, run the next statement
INSERT INTO balances (user_id, asset_id, amount) VALUES (?, ?, ?)
  ON DUPLICATE KEY UPDATE amount = amount + VALUES(amount);
COMMIT;
```

`DECIMAL` tops out at **65** digits. That holds any realistic balance (even 10^30 base units of an 18-decimal token), but not the full uint256 range. If you must accept arbitrary amounts, store `VARCHAR(78)` and add in the application inside the transaction (`SELECT … FOR UPDATE`).

## Key-value stores (reference)

Use a set-if-absent marker plus an atomic balance update in **one** transaction:

- **Redis:** `WATCH balance:{user}:{asset}`, then `SET credit:{id} 1 NX` inside `MULTI`, and set the new balance string. Retry the `WATCH` loop on conflict. **Do not use `INCRBY`**: it is 64-bit, so an 18-decimal token overflows past about 9.2 whole tokens. Keep balances as decimal strings and add them as `bigint` in the application.
- **DynamoDB:** `TransactWriteItems` with a `Put` on `credits` (`attribute_not_exists(credit_id)`) and an `Update` on the balance. If the condition fails, the whole transaction does nothing, which is the retry case. DynamoDB numbers carry up to 38 digits; use a string attribute with application-side `bigint` addition for full range.

## Reconciliation

`kit.reconcile({ userIds, networkId, fromBlock, isCredited })` compares the treasury's on-chain inbounds from your users' deposit addresses with your `credits` table. `isCredited` is a single query: `select credit_id from credits where credit_id = any($1)`. Anything in `missing` should be credited with the statement above. `watch({ recovery })` does this automatically after a restart.
