import type { StorageAdapter, StoredRecord } from '../../types/index.js';
import { createStorageError } from '../../errors/index.js';

// ─── Memory Adapter Options ───────────────────────────────────────────────────

export interface MemoryAdapterOptions {
  /** Maximum number of keys before LRU eviction (default: unlimited) */
  maxKeys?: number;
  /** Clock function — injectable for deterministic testing */
  clock?: () => number;
}

// ─── LRU Entry ────────────────────────────────────────────────────────────────

interface MemoryEntry<T = unknown> {
  record: StoredRecord<T>;
  expiresAt?: number;
  lastAccessed: number;
}

// ─── Memory Storage Adapter ───────────────────────────────────────────────────

/**
 * Built-in in-memory storage adapter.
 *
 * Features:
 * - O(1) key lookup via Map
 * - Automatic TTL eviction on read
 * - Optional maxKeys with LRU eviction to prevent unbounded growth
 * - No global state — each instance is isolated
 *
 * @example
 * ```ts
 * import { createMemoryAdapter } from '@periodic/vanadium';
 * const adapter = createMemoryAdapter({ maxKeys: 10_000 });
 * ```
 */
export class MemoryAdapter implements StorageAdapter {
  public readonly name = 'memory';

  private readonly store = new Map<string, MemoryEntry>();
  private readonly maxKeys: number;
  private readonly clock: () => number;

  constructor(options: MemoryAdapterOptions = {}) {
    this.maxKeys = options.maxKeys ?? Infinity;
    this.clock = options.clock ?? Date.now;
  }

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    const entry = this.store.get(key) as MemoryEntry<T> | undefined;
    if (!entry) return null;
    const now = this.clock();
    // Return expired IN_PROGRESS records so callers can attempt takeover
    if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
      if (entry.record.status === 'IN_PROGRESS') {
        entry.lastAccessed = now;
        return { ...entry.record };
      }
      this.store.delete(key);
      return null;
    }
    entry.lastAccessed = now;
    return { ...entry.record };
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    const now = this.clock();
    const expiresAt = ttlMs !== undefined ? now + ttlMs : undefined;

    // Evict LRU entries if at capacity
    if (!this.store.has(key) && this.store.size >= this.maxKeys) {
      this._evictLRU();
    }

    this.store.set(key, {
      record: { ...value } as StoredRecord,
      expiresAt,
      lastAccessed: now,
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async compareAndSet<T = unknown>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number,
  ): Promise<boolean> {
    const entry = this.store.get(key) as MemoryEntry<T> | undefined;
    if (!entry) return false;
    if (entry.record.ownerToken !== expectedOwnerToken) return false;

    const now = this.clock();
    const expiresAt = ttlMs !== undefined ? now + ttlMs : entry.expiresAt;
    this.store.set(key, {
      record: { ...newValue } as StoredRecord,
      expiresAt,
      lastAccessed: now,
    });
    return true;
  }

  // ── Maintenance ───────────────────────────────────────────────────────────

  async setIfAbsent<T = unknown>(
    key: string,
    value: StoredRecord<T>,
    ttlMs?: number,
  ): Promise<boolean> {
    const now = this.clock();
    const existing = this.store.get(key);
    if (existing !== undefined) {
      if (existing.expiresAt === undefined || now < existing.expiresAt) {
        return false;
      }
      this.store.delete(key);
    }
    const expiresAt = ttlMs !== undefined ? now + ttlMs : undefined;
    this.store.set(key, {
      record: { ...value } as StoredRecord,
      expiresAt,
      lastAccessed: now,
    });
    return true;
  }

  /** Evict the single least-recently-accessed entry. */
  private _evictLRU(): void {
    let oldestKey: string | undefined;
    let oldestTime = Infinity;

    for (const [key, entry] of this.store) {
      if (entry.lastAccessed < oldestTime) {
        oldestTime = entry.lastAccessed;
        oldestKey = key;
      }
    }

    if (oldestKey !== undefined) {
      this.store.delete(oldestKey);
    }
  }

  /** Return current number of stored keys. */
  size(): number {
    return this.store.size;
  }

  /** Clear all stored entries. */
  clear(): void {
    this.store.clear();
  }

  /** Expose adapter capabilities. */
  capabilities() {
    return {
      transactions: false,
      cas: true,
      ttl: true,
      advisoryLocks: false,
    };
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createMemoryAdapter(options?: MemoryAdapterOptions): MemoryAdapter {
  return new MemoryAdapter(options);
}

// Suppress unused import warning — this file intentionally imports for type safety
void (createStorageError as unknown);
