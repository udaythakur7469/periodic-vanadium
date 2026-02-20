/**
 * PostgreSQL Storage Adapter for @periodic/vanadium
 *
 * Peer dependency: "pg" >= 8.0.0
 * Import: import { createPostgresAdapter } from '@periodic/vanadium/adapters/postgres'
 *
 * The caller MUST provide an already-created Pool or Client instance.
 * This adapter never creates or closes connections.
 *
 * Required schema:
 * ```sql
 * CREATE TABLE public.vanadium_records (
 *   key          TEXT PRIMARY KEY,
 *   status       TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED')),
 *   result       JSONB,
 *   payload_hash TEXT,
 *   owner_token  TEXT,
 *   attempts     INTEGER NOT NULL DEFAULT 0,
 *   created_at   BIGINT NOT NULL,
 *   updated_at   BIGINT NOT NULL,
 *   expires_at   BIGINT
 * );
 * CREATE INDEX idx_vanadium_expires_at ON public.vanadium_records (expires_at);
 * CREATE INDEX idx_vanadium_status_expires ON public.vanadium_records (status, expires_at);
 * ```
 */

import type { StorageAdapter, StoredRecord } from '../../types/index.js';
import { createStorageError, createConfigurationError } from '../../errors/index.js';

// ─── pg type shim (avoid hard dependency) ─────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface PgQueryable {
  query(text: string, values?: any[]): Promise<{ rows: any[]; rowCount: number | null }>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ─── Options ──────────────────────────────────────────────────────────────────

export interface PostgresAdapterOptions {
  /** Pre-created pg Pool or Client */
  client: PgQueryable & { connect?: () => Promise<PgQueryable & { release: () => void }> };
  /** Table name (default: "vanadium_records") */
  tableName?: string;
  /** Schema name (default: "public") */
  schemaName?: string;
  /** Use pg advisory locks for distributed lock mode (default: false) */
  useAdvisoryLocks?: boolean;
  /** Clock function for deterministic testing */
  clock?: () => number;
}

// ─── DB Row ───────────────────────────────────────────────────────────────────

interface VanadiumRow {
  key: string;
  status: string;
  result: unknown;
  payload_hash: string | null;
  owner_token: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

// ─── Postgres Adapter ─────────────────────────────────────────────────────────

export class PostgresAdapter implements StorageAdapter {
  public readonly name = 'postgres';

  private readonly client: PostgresAdapterOptions['client'];
  private readonly table: string;
  private readonly useAdvisoryLocks: boolean;
  private readonly clock: () => number;

  constructor(options: PostgresAdapterOptions) {
    if (!options.client) {
      throw createConfigurationError(
        '',
        'postgres',
        'Postgres adapter requires a pg Pool or Client.',
      );
    }
    this.client = options.client;
    const schema = options.schemaName ?? 'public';
    const table = options.tableName ?? 'vanadium_records';
    this.table = `${schema}.${table}`;
    this.useAdvisoryLocks = options.useAdvisoryLocks ?? false;
    this.clock = options.clock ?? Date.now;
  }

  // ── Storage Interface ─────────────────────────────────────────────────────

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    const sql = `SELECT * FROM ${this.table} WHERE key = $1 LIMIT 1`;
    try {
      const res = await this.client.query(sql, [key]);
      if (!res.rows.length) return null;
      return this._rowToRecord<T>(res.rows[0] as VanadiumRow);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    const now = this.clock();
    const expiresAt = ttlMs !== undefined ? now + ttlMs : (value.expiresAt ?? null);
    const resultJson = value.result !== undefined ? JSON.stringify(value.result) : null;

    const sql = `
      INSERT INTO ${this.table}
        (key, status, result, payload_hash, owner_token, attempts, created_at, updated_at, expires_at)
      VALUES
        ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (key) DO UPDATE
        SET status       = EXCLUDED.status,
            result       = EXCLUDED.result,
            payload_hash = EXCLUDED.payload_hash,
            owner_token  = EXCLUDED.owner_token,
            attempts     = EXCLUDED.attempts,
            updated_at   = EXCLUDED.updated_at,
            expires_at   = EXCLUDED.expires_at
    `;

    try {
      await this.client.query(sql, [
        key,
        value.status,
        resultJson,
        value.payloadHash ?? null,
        value.ownerToken ?? null,
        value.attempts,
        value.createdAt,
        value.updatedAt,
        expiresAt,
      ]);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async delete(key: string): Promise<void> {
    const sql = `DELETE FROM ${this.table} WHERE key = $1`;
    try {
      await this.client.query(sql, [key]);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async compareAndSet<T = unknown>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number,
  ): Promise<boolean> {
    const now = this.clock();
    const expiresAt = ttlMs !== undefined ? now + ttlMs : (newValue.expiresAt ?? null);
    const resultJson = newValue.result !== undefined ? JSON.stringify(newValue.result) : null;

    const sql = `
      UPDATE ${this.table}
      SET status       = $1,
          result       = $2::jsonb,
          payload_hash = $3,
          owner_token  = $4,
          attempts     = $5,
          updated_at   = $6,
          expires_at   = $7
      WHERE key = $8
        AND owner_token = $9
    `;

    try {
      const res = await this.client.query(sql, [
        newValue.status,
        resultJson,
        newValue.payloadHash ?? null,
        newValue.ownerToken ?? null,
        newValue.attempts,
        newValue.updatedAt,
        expiresAt,
        key,
        expectedOwnerToken,
      ]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  // ── Advisory Locks ────────────────────────────────────────────────────────

  async tryAdvisoryLock(key: string): Promise<boolean> {
    if (!this.useAdvisoryLocks) return false;
    const sql = `SELECT pg_try_advisory_lock(hashtext($1)) AS acquired`;
    try {
      const res = await this.client.query(sql, [key]);
      return (res.rows[0] as { acquired: boolean }).acquired === true;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async releaseAdvisoryLock(key: string): Promise<void> {
    if (!this.useAdvisoryLocks) return;
    const sql = `SELECT pg_advisory_unlock(hashtext($1))`;
    try {
      await this.client.query(sql, [key]);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  // ── Capabilities ──────────────────────────────────────────────────────────

  capabilities() {
    return {
      transactions: true,
      cas: true,
      ttl: false, // TTL enforced at application layer
      advisoryLocks: this.useAdvisoryLocks,
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private _rowToRecord<T>(row: VanadiumRow): StoredRecord<T> {
    return {
      key: row.key,
      status: row.status as StoredRecord<T>['status'],
      result: row.result as T | undefined,
      payloadHash: row.payload_hash ?? undefined,
      ownerToken: row.owner_token ?? undefined,
      attempts: row.attempts,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      expiresAt: row.expires_at !== null ? Number(row.expires_at) : undefined,
    };
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a PostgreSQL storage adapter.
 *
 * @example
 * ```ts
 * import { Pool } from 'pg';
 * import { createPostgresAdapter } from '@periodic/vanadium/adapters/postgres';
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const adapter = createPostgresAdapter({ client: pool });
 * ```
 */
export function createPostgresAdapter(options: PostgresAdapterOptions): PostgresAdapter {
  return new PostgresAdapter(options);
}
