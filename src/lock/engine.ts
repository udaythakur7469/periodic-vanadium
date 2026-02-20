import type { LockOptions, VanadiumMetrics, StoredRecord } from '../types/index.js';
import {
  createLockAcquisitionFailedError,
  createLockTimeoutError,
  createStorageError,
} from '../errors/index.js';
import { MetricsStore } from '../core/metrics.js';
import { generateOwnerToken } from '../utils/crypto.js';
import { validateKey } from '../utils/keys.js';
import { sleep } from '../utils/sleep.js';

const DEFAULT_RETRY_INTERVAL_MS = 50;
const DEFAULT_MAX_WAIT_MS = 0; // 0 = no wait, fail immediately

// ─── Lock Engine ──────────────────────────────────────────────────────────────

export class LockEngineImpl {
  private readonly opts: Required<Omit<LockOptions, 'hooks'>> & Pick<LockOptions, 'hooks'>;
  private readonly metrics = new MetricsStore();

  constructor(options: LockOptions) {
    this.opts = {
      adapter: options.adapter,
      ttlMs: options.ttlMs,
      retryIntervalMs: options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS,
      maxWaitMs: options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
      clock: options.clock ?? Date.now,
      hooks: options.hooks,
    };
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Acquire an exclusive lock for `key`, execute `fn`, then release the lock.
   * Guarantees only one concurrent execution per key across all nodes.
   *
   * @throws {VanadiumError} LOCK_ACQUISITION_FAILED | LOCK_TIMEOUT
   */
  async acquire<T>(key: string, fn: () => Promise<T>): Promise<T> {
    validateKey(key, this.opts.adapter.name);

    const ownerToken = generateOwnerToken();
    const { adapter, ttlMs, retryIntervalMs, maxWaitMs, clock } = this.opts;
    const startedAt = clock();
    const deadline = maxWaitMs > 0 ? startedAt + maxWaitMs : null;

    // ── Acquire Phase ─────────────────────────────────────────────────────────
    while (true) {
      const acquired = await this._tryAcquire(key, ownerToken, ttlMs);

      if (acquired) {
        break;
      }

      const now = clock();
      if (deadline !== null && now >= deadline) {
        this.metrics.increment('totalLockFailures');
        await this._runHook('onLockFailed', key, 'timeout');
        throw createLockTimeoutError(key, adapter.name, maxWaitMs, clock);
      }

      if (deadline === null) {
        // No wait — fail immediately
        this.metrics.increment('totalLockFailures');
        await this._runHook('onLockFailed', key, 'immediate_fail');
        throw createLockAcquisitionFailedError(key, adapter.name, clock);
      }

      await sleep(retryIntervalMs);
    }

    const acquiredAt = clock();
    this.metrics.increment('totalLocksAcquired');

    await this._runHook('onLockAcquired', {
      key,
      ownerToken,
      adapterName: adapter.name,
      acquiredAt,
      ttlMs,
    });

    // ── Execution Phase ───────────────────────────────────────────────────────
    try {
      return await fn();
    } finally {
      // ── Release Phase (always) ────────────────────────────────────────────
      await this._safeRelease(key, ownerToken);

      const releasedAt = clock();
      await this._runHook('onLockReleased', {
        key,
        ownerToken,
        adapterName: adapter.name,
        acquiredAt,
        durationMs: releasedAt - acquiredAt,
        ttlMs,
      });
    }
  }

  getMetrics(): Pick<VanadiumMetrics, 'totalLocksAcquired' | 'totalLockFailures'> {
    const m = this.metrics.get();
    return {
      totalLocksAcquired: m.totalLocksAcquired,
      totalLockFailures: m.totalLockFailures,
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private async _tryAcquire(key: string, ownerToken: string, ttlMs: number): Promise<boolean> {
    const { adapter, clock } = this.opts;
    const now = clock();

    try {
      const existing = await adapter.get(key);

      if (existing !== null) {
        // Lock is held — check if TTL has expired (deadlock protection)
        if (existing.expiresAt !== undefined && now >= existing.expiresAt) {
          // Expired lock — attempt CAS takeover
          if (adapter.compareAndSet) {
            const lockRecord: StoredRecord = {
              key,
              status: 'IN_PROGRESS',
              ownerToken,
              attempts: (existing.attempts ?? 0) + 1,
              createdAt: existing.createdAt,
              updatedAt: now,
              expiresAt: now + ttlMs,
            };
            const taken = await adapter.compareAndSet(
              key,
              existing.ownerToken ?? '',
              lockRecord,
              ttlMs,
            );
            return taken;
          }
          // No CAS support — overwrite (less safe, but acceptable for memory adapter)
        } else {
          return false;
        }
      }

      const lockRecord: StoredRecord = {
        key,
        status: 'IN_PROGRESS',
        ownerToken,
        attempts: 1,
        createdAt: now,
        updatedAt: now,
        expiresAt: now + ttlMs,
      };

      // Use setIfAbsent if available for atomic initial acquisition
      if ((adapter as any).setIfAbsent) {
        return await (adapter as any).setIfAbsent(key, lockRecord, ttlMs);
      }
      await adapter.set(key, lockRecord, ttlMs);
      return true;
      return true;
    } catch (err) {
      if ((err as { type?: string }).type !== undefined) throw err;
      throw createStorageError(key, adapter.name, err, clock);
    }
  }

  private async _safeRelease(key: string, ownerToken: string): Promise<void> {
    const { adapter, clock } = this.opts;
    try {
      const existing = await adapter.get(key);
      // Only release if we still own the lock
      if (existing?.ownerToken === ownerToken) {
        await adapter.delete(key);
      }
    } catch {
      // Best-effort release — TTL will handle cleanup
      void clock; // reference to avoid unused var
    }
  }

  // ── Hook Runner ───────────────────────────────────────────────────────────

  private async _runHook<K extends keyof NonNullable<LockOptions['hooks']>>(
    hookName: K,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
  ): Promise<void> {
    const hook = this.opts.hooks?.[hookName] as
      | ((...a: unknown[]) => Promise<void> | void)
      | undefined;
    if (hook) {
      try {
        await hook(...(args as unknown[]));
      } catch {
        // Hooks must never break execution
      }
    }
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a new distributed lock engine.
 *
 * @example
 * ```ts
 * const lock = createLock({ adapter, ttlMs: 10_000, maxWaitMs: 5_000 });
 * const result = await lock.acquire('order:123', () => processOrder());
 * ```
 */
export function createLock(options: LockOptions): LockEngineImpl {
  return new LockEngineImpl(options);
}
