# @periodic/vanadium — Quick Start

Get running in under 5 minutes.

## Install

```bash
npm install @periodic/vanadium
```

## Basic Idempotency (in-memory)

```ts
import { createIdempotency, createMemoryAdapter } from '@periodic/vanadium';

const adapter = createMemoryAdapter();
const idempotency = createIdempotency({ adapter, ttlMs: 86_400_000 });

// Execute once — safe to call multiple times with same key
const result = await idempotency.execute('payment:order_123', async () => {
  return chargeCard({ amount: 100 });
});
```

## Distributed Lock (in-memory)

```ts
import { createLock, createMemoryAdapter } from '@periodic/vanadium';

const lock = createLock({
  adapter: createMemoryAdapter(),
  ttlMs: 10_000,
  maxWaitMs: 5_000,
});

await lock.acquire('inventory:prod_001', async () => {
  await updateInventory('prod_001');
});
```

## With Redis

```bash
npm install redis
```

```ts
import { createClient } from 'redis';
import { createRedisAdapter } from '@periodic/vanadium/adapters/redis';
import { createIdempotency } from '@periodic/vanadium';

const client = createClient({ url: process.env.REDIS_URL });
await client.connect();

const adapter = createRedisAdapter({ client, namespace: 'payments' });
const idempotency = createIdempotency({ adapter, ttlMs: 3_600_000 });
```

## With PostgreSQL

```bash
npm install pg
```

```ts
import { Pool } from 'pg';
import { createPostgresAdapter } from '@periodic/vanadium/adapters/postgres';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = createPostgresAdapter({ client: pool });
```

Run the migration first:
```sql
CREATE TABLE public.vanadium_records (
  key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED')),
  result JSONB,
  payload_hash TEXT,
  owner_token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expires_at BIGINT
);
CREATE INDEX idx_vanadium_expires_at ON public.vanadium_records (expires_at);
```

## Webhook Deduplication (Express)

```ts
import express from 'express';
import { createIdempotency, createMemoryAdapter } from '@periodic/vanadium';
import { vanadiumMiddleware } from '@periodic/vanadium/http/express';

const app = express();
const idempotency = createIdempotency({ adapter: createMemoryAdapter(), ttlMs: 86_400_000 });

app.post('/webhook', vanadiumMiddleware(idempotency), async (req, res) => {
  await processWebhook(req.body);
  res.sendStatus(200);
});
```

## Next Steps

See the full [README](./README.md) for all adapters, options, error handling, and production patterns.