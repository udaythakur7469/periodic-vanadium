/**
 * Redis Storage Adapter for @periodic/vanadium
 *
 * Peer dependency: "redis" >= 4.0.0
 * Import: import { createRedisAdapter } from '@periodic/vanadium/adapters/redis'
 *
 * The caller is responsible for creating and connecting the Redis client.
 * This adapter NEVER creates its own connection.
 */

import type { StorageAdapter, StoredRecord } from '../../types/index.js';
import { createStorageError, createConfigurationError } from '../../errors/index.js';
import { safeJsonStringify, safeJsonParse } from '../../utils/crypto.js';
import { buildNamespacedKey } from '../../utils/keys.js';

// ─── Redis Client Type (loose, to avoid hard dependency) ─────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
type RedisClientLike = {
  set(key: string, value: string, options?: any): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(key: string | string[]): Promise<number>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<any>;
  evalSha?(sha: string, options: { keys: string[]; arguments: string[] }): Promise<any>;
  scriptLoad?(script: string): Promise<string>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

// ─── Options ──────────────────────────────────────────────────────────────────

export interface RedisAdapterOptions {
  /** Pre-connected Redis client (redis >= 4.0.0) */
  client: RedisClientLike;
  /** Key prefix (default: "vanadium:") */
  keyPrefix?: string;
  /** Optional namespace segment */
  namespace?: string;
  /** Use Lua scripts for atomic compare-and-set (default: true) */
  useLua?: boolean;
  /** Clock function for deterministic testing */
  clock?: () => number;
}

// ─── Lua Scripts ─────────────────────────────────────────────────────────────

/** Atomic CAS: compare ownerToken, replace if match */
const LUA_CAS = `
local current = redis.call('GET', KEYS[1])
if current == false then return 0 end
local record = cjson.decode(current)
if record['ownerToken'] ~= ARGV[1] then return 0 end
local ttl = tonumber(ARGV[3])
if ttl > 0 then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ttl)
else
  redis.call('SET', KEYS[1], ARGV[2])
end
return 1
`;

/** Safe delete: only delete if ownerToken matches */
const LUA_SAFE_DELETE = `
local current = redis.call('GET', KEYS[1])
if current == false then return 0 end
local record = cjson.decode(current)
if record['ownerToken'] ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`;

// ─── Redis Adapter ────────────────────────────────────────────────────────────

export class RedisAdapter implements StorageAdapter {
  public readonly name = 'redis';

  private readonly client: RedisClientLike;
  private readonly keyPrefix: string;
  private readonly namespace: string;
  private readonly useLua: boolean;
  private readonly clock: () => number;

  constructor(options: RedisAdapterOptions) {
    if (!options.client) {
      throw createConfigurationError('', 'redis', 'Redis adapter requires a connected client.');
    }
    this.client = options.client;
    this.keyPrefix = options.keyPrefix ?? 'vanadium:';
    this.namespace = options.namespace ?? '';
    this.useLua = options.useLua ?? true;
    this.clock = options.clock ?? Date.now;
  }

  // ── Storage Interface ─────────────────────────────────────────────────────

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    const redisKey = this._buildKey(key);
    try {
      const raw = await this.client.get(redisKey);
      if (raw === null) return null;
      return safeJsonParse<StoredRecord<T>>(raw, `redis:${key}`);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    const redisKey = this._buildKey(key);
    let serialized: string;
    try {
      serialized = safeJsonStringify(value);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }

    try {
      if (ttlMs !== undefined && ttlMs > 0) {
        await this.client.set(redisKey, serialized, { PX: ttlMs });
      } else {
        await this.client.set(redisKey, serialized);
      }
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async delete(key: string): Promise<void> {
    const redisKey = this._buildKey(key);
    try {
      await this.client.del(redisKey);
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
    const redisKey = this._buildKey(key);
    let serialized: string;
    try {
      serialized = safeJsonStringify(newValue);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }

    try {
      if (this.useLua) {
        const result = await this.client.eval(LUA_CAS, {
          keys: [redisKey],
          arguments: [expectedOwnerToken, serialized, String(ttlMs ?? 0)],
        });
        return result === 1;
      }

      // Fallback: non-atomic (less safe — only for adapters without Lua)
      const current = await this.client.get(redisKey);
      if (!current) return false;
      const existing = safeJsonParse<StoredRecord<T>>(current, `cas:${key}`);
      if (existing.ownerToken !== expectedOwnerToken) return false;
      await this.set(key, newValue, ttlMs);
      return true;
    } catch (err) {
      if ((err as { type?: string }).type !== undefined) throw err;
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  /**
   * Safe owner-only delete using Lua. Use in lock release.
   */
  async safeDelete(key: string, ownerToken: string): Promise<boolean> {
    const redisKey = this._buildKey(key);
    try {
      const result = await this.client.eval(LUA_SAFE_DELETE, {
        keys: [redisKey],
        arguments: [ownerToken],
      });
      return result === 1;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  // ── Capabilities ──────────────────────────────────────────────────────────

  capabilities() {
    return {
      transactions: false,
      cas: true,
      ttl: true,
      advisoryLocks: false,
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private _buildKey(key: string): string {
    return buildNamespacedKey(key, this.keyPrefix, this.namespace);
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a Redis storage adapter.
 *
 * @example
 * ```ts
 * import { createClient } from 'redis';
 * import { createRedisAdapter } from '@periodic/vanadium/adapters/redis';
 *
 * const client = createClient({ url: process.env.REDIS_URL });
 * await client.connect();
 *
 * const adapter = createRedisAdapter({ client, namespace: 'payments' });
 * ```
 */
export function createRedisAdapter(options: RedisAdapterOptions): RedisAdapter {
  return new RedisAdapter(options);
}
