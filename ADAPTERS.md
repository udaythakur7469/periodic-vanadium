# 🗄️ Storage Adapter Guide

Complete reference for all storage adapters in **@periodic/vanadium**.

---

## Overview

Every adapter implements the same `StorageAdapter` interface. Application code never talks to storage directly — it talks to the engine, and the engine talks to the adapter. This means you can swap backends without changing a single line of business logic.

```typescript
interface StorageAdapter {
  readonly name: string;
  get<T>(key: string): Promise<StoredRecord<T> | null>;
  set<T>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<void>;
  compareAndSet?<T>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number
  ): Promise<boolean>;
}
```

`compareAndSet` is optional but strongly recommended for production adapters. Without it, crash recovery takeovers fall back to a non-atomic read-modify-write, which is safe under low contention but not under high concurrency.

---

## Choosing an Adapter

| Adapter | Best For | `compareAndSet` | Dependencies |
|---------|----------|:---------------:|-------------|
| `createMemoryAdapter` | Development, testing, single-process apps | ✅ Atomic (in-process) | None |
| `createRedisAdapter` | Production — recommended default | ✅ Atomic (Lua) | `redis >= 4` |
| `createPostgresAdapter` | Already using PostgreSQL, want no extra infra | ✅ Atomic (SQL) | `pg >= 8` |
| `createMongoAdapter` | Already using MongoDB native driver | ✅ Atomic (findOneAndUpdate) | `mongodb >= 5` |
| `createMongooseAdapter` | Already using Mongoose | ✅ Atomic (findOneAndUpdate) | `mongoose >= 7` |
| `createPrismaAdapter` | Already using Prisma | ✅ Atomic (interactive tx) | `@prisma/client >= 5` |

**Rule of thumb:** Use `createMemoryAdapter` locally and in tests. Use `createRedisAdapter` in production unless you already have PostgreSQL or MongoDB and want to avoid the extra infrastructure.

---

## Memory Adapter

**Built-in. Zero dependencies. Development and testing.**

Source: `src/adapters/memory/index.ts`

```typescript
import { createMemoryAdapter } from '@periodic/vanadium';

const adapter = createMemoryAdapter({
  maxKeys: 50_000,   // LRU eviction when limit reached (default: unlimited)
  clock: Date.now,   // Injectable for deterministic testing
});
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `maxKeys` | `number` | `Infinity` | Maximum keys before LRU eviction |
| `clock` | `() => number` | `Date.now` | Injectable clock for testing |

### Behaviour

- O(1) key lookup via `Map`
- Automatic TTL expiration checked on every `get`
- LRU eviction when `maxKeys` is reached — oldest accessed key is dropped first
- `compareAndSet` is fully atomic within the process (no race conditions)
- No persistence — all records are lost on process restart

### Testing with a Controlled Clock

```typescript
let now = 1_000_000;
const adapter = createMemoryAdapter({ clock: () => now });

const idempotency = createIdempotency({ adapter, ttlMs: 60_000 });

await idempotency.execute('key', async () => 'result');

// Fast-forward past TTL
now += 61_000;

// Now the record is expired and a new execution can run
await idempotency.execute('key', async () => 'new result');
```

---

## Redis Adapter

**Recommended for production.**

Source: `src/adapters/redis/index.ts`

```bash
npm install redis
```

```typescript
import { createClient } from 'redis';
import { createRedisAdapter } from '@periodic/vanadium/adapters/redis';

const client = createClient({ url: process.env.REDIS_URL });
await client.connect();

const adapter = createRedisAdapter({
  client,
  keyPrefix: 'vanadium:',   // Prefix applied to all keys
  namespace: 'payments',    // Optional namespace → "vanadium:payments:key"
  useLua: true,             // Atomic Lua scripts for compareAndSet (recommended)
  clock: Date.now,
});
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `RedisClient` | required | Connected `redis` client instance |
| `keyPrefix` | `string` | `'vanadium:'` | Prefix applied to all stored keys |
| `namespace` | `string` | — | Optional sub-namespace appended after prefix |
| `useLua` | `boolean` | `true` | Use Lua scripts for atomic CAS operations |
| `clock` | `() => number` | `Date.now` | Injectable clock for testing |

### Key Format

```
{keyPrefix}{namespace}:{key}
→ vanadium:payments:order_123
```

### Production Guarantees

- Atomic ownership via `SET NX PX` — only the first caller wins
- `compareAndSet` via Lua script — no read-modify-write race under any concurrency
- Owner-safe delete via Lua — non-owners cannot accidentally release a lock
- Explicit TTL on every key — no reliance on Redis eviction policy
- Network errors are caught and wrapped as `VanadiumError(STORAGE_ERROR)`

### Notes

- Requires `redis >= 4` (the modern `redis` package, not `ioredis`)
- `useLua: false` is available but not recommended — CAS becomes non-atomic
- If the Redis connection drops, the circuit breaker adapter can protect your app (see below)

---

## PostgreSQL Adapter

Source: `src/adapters/postgres/index.ts`

```bash
npm install pg
```

```typescript
import { Pool } from 'pg';
import { createPostgresAdapter } from '@periodic/vanadium/adapters/postgres';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const adapter = createPostgresAdapter({
  client: pool,
  tableName: 'vanadium_records',
  schemaName: 'public',
  useAdvisoryLocks: false,
  clock: Date.now,
});
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `Pool` | required | `pg` Pool instance |
| `tableName` | `string` | `'vanadium_records'` | Table name for stored records |
| `schemaName` | `string` | `'public'` | PostgreSQL schema name |
| `useAdvisoryLocks` | `boolean` | `false` | Use `pg_try_advisory_lock` for lock mode |
| `clock` | `() => number` | `Date.now` | Injectable clock for testing |

### Required Migration

Run this once before using the adapter:

```sql
CREATE TABLE public.vanadium_records (
  key          TEXT PRIMARY KEY,
  status       TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
  result       JSONB,
  payload_hash TEXT,
  owner_token  TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  expires_at   BIGINT
);

CREATE INDEX idx_vanadium_expires_at
  ON public.vanadium_records (expires_at);

CREATE INDEX idx_vanadium_status_expires
  ON public.vanadium_records (status, expires_at);
```

### Production Guarantees

- Atomic upsert with `INSERT ... ON CONFLICT` for race-safe first-write
- `compareAndSet` via `UPDATE WHERE key = $1 AND owner_token = $2` — atomic at the database level
- Optional `pg_try_advisory_lock` for distributed lock mode
- All SQL errors caught and wrapped as `VanadiumError(STORAGE_ERROR)`

### Notes

- The `expires_at` index is important — without it, cleanup queries and expiry checks will do full table scans
- If you use a custom schema, make sure your `pg` connection has `search_path` set correctly, or use a fully qualified `tableName` like `myschema.vanadium_records`

---

## MongoDB Adapter

Source: `src/adapters/mongodb/index.ts`

```bash
npm install mongodb
```

```typescript
import { MongoClient } from 'mongodb';
import { createMongoAdapter } from '@periodic/vanadium/adapters/mongodb';

const client = new MongoClient(process.env.MONGO_URL!);
await client.connect();

const adapter = createMongoAdapter({
  client,
  dbName: 'myapp',
  collectionName: 'vanadium_records',
  useTransactions: true,
  writeConcern: { w: 'majority' },
  clock: Date.now,
});
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `MongoClient` | required | Connected `MongoClient` instance |
| `dbName` | `string` | required | MongoDB database name |
| `collectionName` | `string` | `'vanadium_records'` | Collection name |
| `useTransactions` | `boolean` | `false` | Use multi-document transactions (requires replica set) |
| `writeConcern` | `WriteConcern` | `{ w: 'majority' }` | Write concern for all operations |
| `clock` | `() => number` | `Date.now` | Injectable clock for testing |

### Required Indexes

```js
db.vanadium_records.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
db.vanadium_records.createIndex({ status: 1, expiresAt: 1 });
```

The first index uses MongoDB's native TTL mechanism to automatically delete expired records. The second speeds up expiry checks and cleanup queries.

### Production Guarantees

- Atomic first-write via `insertOne` — duplicate key error means the record already exists
- `compareAndSet` via `findOneAndUpdate` with `ownerToken` filter — atomic at the document level
- Expired crash recovery via conditional `findOneAndUpdate`
- Majority write concern enforced by default
- Driver errors caught and wrapped as `VanadiumError(STORAGE_ERROR)`

### Notes

- `useTransactions: true` requires a replica set or sharded cluster — it will not work on standalone MongoDB
- If you are on MongoDB Atlas, transactions are available on all M10+ clusters

---

## Mongoose Adapter

Source: `src/adapters/mongoose/index.ts`

```bash
npm install mongoose
```

```typescript
import mongoose from 'mongoose';
import { createMongooseAdapter, createVanadiumSchema } from '@periodic/vanadium/adapters/mongoose';

const VanadiumRecord = mongoose.model(
  'VanadiumRecord',
  createVanadiumSchema(mongoose.Schema),
);

const adapter = createMongooseAdapter({
  model: VanadiumRecord,
  useTransactions: true,
  clock: Date.now,
});
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `model` | `Model` | required | Mongoose model built with `createVanadiumSchema` |
| `useTransactions` | `boolean` | `false` | Use Mongoose sessions/transactions (requires replica set) |
| `clock` | `() => number` | `Date.now` | Injectable clock for testing |

### Schema Helper

Always use `createVanadiumSchema` to build the model — it sets the correct field types, indexes, and TTL configuration:

```typescript
import { createVanadiumSchema } from '@periodic/vanadium/adapters/mongoose';

const schema = createVanadiumSchema(mongoose.Schema);
const VanadiumRecord = mongoose.model('VanadiumRecord', schema);
```

### Production Guarantees

- Same atomicity guarantees as the MongoDB adapter — Mongoose is a thin wrapper here
- `compareAndSet` via `findOneAndUpdate` with `ownerToken` filter

### Notes

> ⚠️ **Middleware warning:** Pre/post hooks on the Mongoose model must not mutate `status`, `ownerToken`, `expiresAt`, or `attempts`. These fields are managed exclusively by Vanadium. Adding hooks that touch these fields will cause undefined behaviour.

- Requires `mongoose >= 7`
- If you are already using Mongoose in your app, this adapter lets you store Vanadium records in the same database without adding any new infrastructure

---

## Prisma Adapter

Source: `src/adapters/prisma/index.ts`

```bash
npm install @prisma/client
```

### Required Schema

Add this model to your `schema.prisma`:

```prisma
model VanadiumRecord {
  key         String  @id
  status      String
  result      Json?
  payloadHash String?
  ownerToken  String?
  attempts    Int     @default(0)
  createdAt   BigInt
  updatedAt   BigInt
  expiresAt   BigInt?

  @@map("vanadium_records")
  @@index([expiresAt])
  @@index([status, expiresAt])
}
```

Then run:

```bash
npx prisma migrate dev --name add-vanadium-records
```

```typescript
import { PrismaClient } from '@prisma/client';
import { createPrismaAdapter } from '@periodic/vanadium/adapters/prisma';

const prisma = new PrismaClient();

const adapter = createPrismaAdapter({
  prisma,
  modelName: 'vanadiumRecord',
  useInteractiveTransactions: true,
  clock: Date.now,
});
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `prisma` | `PrismaClient` | required | Prisma client instance |
| `modelName` | `string` | `'vanadiumRecord'` | Prisma model accessor name (camelCase) |
| `useInteractiveTransactions` | `boolean` | `false` | Use Prisma interactive transactions for CAS |
| `clock` | `() => number` | `Date.now` | Injectable clock for testing |

### Production Guarantees

- Atomic upsert via Prisma's `upsert` with conflict handling
- `compareAndSet` via `update` with `ownerToken` in the `where` clause
- All Prisma errors caught and wrapped as `VanadiumError(STORAGE_ERROR)`

### Notes

- The `modelName` must match the camelCase Prisma accessor — for a model named `VanadiumRecord`, this is `vanadiumRecord`
- Requires `@prisma/client >= 5`
- If you use `useInteractiveTransactions: true`, make sure your Prisma provider supports it (PostgreSQL, MySQL, and MongoDB do; SQLite does not)

---

## Circuit Breaker

The circuit breaker is not a storage adapter itself — it wraps any adapter to protect against storage failures cascading into application outages.

Source: `src/resilience/circuitBreaker.ts`

```typescript
import { createCircuitBreaker } from '@periodic/vanadium';

const protectedAdapter = createCircuitBreaker(redisAdapter, {
  failureThreshold: 5,      // open after 5 consecutive failures
  resetTimeoutMs: 30_000,   // try again after 30s
  halfOpenMaxCalls: 1,      // allow 1 probe call in HALF_OPEN state
});

const idempotency = createIdempotency({ adapter: protectedAdapter, ttlMs: 60_000 });
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `failureThreshold` | `number` | `5` | Consecutive failures before opening the circuit |
| `resetTimeoutMs` | `number` | `30_000` | Time in OPEN state before allowing a probe |
| `halfOpenMaxCalls` | `number` | `1` | Probe calls allowed in HALF_OPEN state |

### States

| State | Behaviour |
|-------|-----------|
| `CLOSED` | Normal operation. Failures are counted toward the threshold. |
| `OPEN` | All calls immediately throw `VanadiumError(STORAGE_ERROR)`. Storage is not contacted. |
| `HALF_OPEN` | One probe call is allowed. Success → `CLOSED`. Failure → back to `OPEN`. |

```typescript
protectedAdapter.getState(); // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
protectedAdapter.reset();    // Force back to CLOSED (e.g. after a manual fix)
```

### When to Use It

Wrap your adapter in a circuit breaker whenever the storage backend is a network service (Redis, PostgreSQL, MongoDB). If the storage layer goes down, the circuit breaker prevents every incoming request from blocking on a timeout — it fails fast immediately, keeping your app responsive while the backend recovers.

---

## Writing a Custom Adapter

Any object that satisfies the `StorageAdapter` interface works with Vanadium:

```typescript
import type { StorageAdapter, StoredRecord } from '@periodic/vanadium';

const myAdapter: StorageAdapter = {
  name: 'my-custom-adapter',

  async get<T>(key: string): Promise<StoredRecord<T> | null> {
    // Return the record or null if not found
  },

  async set<T>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    // Store the record, applying TTL if provided
  },

  async delete(key: string): Promise<void> {
    // Delete the record
  },

  async compareAndSet<T>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number
  ): Promise<boolean> {
    // Atomically update only if current ownerToken matches expectedOwnerToken
    // Return true if updated, false if not (token mismatch or key not found)
  },
};
```

**Requirements for a correct adapter implementation:**

- `get` must return `null` for missing keys, never throw
- `set` must apply `ttlMs` if provided — records must expire
- `compareAndSet` must be atomic — if your storage supports transactions or Lua, use them
- All errors must propagate as-is — Vanadium will wrap them in `VanadiumError(STORAGE_ERROR)`
- Never mutate `StoredRecord` fields — treat them as read-only input

---

## Related

- [Quick Start Guide](QUICKSTART.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [@periodic/vanadium on npm](https://www.npmjs.com/package/@periodic/vanadium)