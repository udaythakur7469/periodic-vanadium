import type {
  IdempotencyOptions,
  StoredRecord,
  VanadiumMetrics,
  IdempotencyEngine as IIdempotencyEngine,
} from '../types/index.js';
import {
  createDuplicateExecutionError,
  createInProgressError,
  createPayloadMismatchError,
  createStorageError,
} from '../errors/index.js';
import { MetricsStore } from '../core/metrics.js';
import { ConcurrencyGuard } from '../core/concurrencyGuard.js';
import { canTakeover, assertValidTransition } from '../core/stateMachine.js';
import { hashPayload, generateOwnerToken } from '../utils/crypto.js';
import { validateKey } from '../utils/keys.js';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_IN_PROGRESS_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes

// ─── Idempotency Engine ───────────────────────────────────────────────────────

export class IdempotencyEngineImpl implements IIdempotencyEngine {
  private readonly opts: Required<Omit<IdempotencyOptions, 'onDuplicate' | 'hooks'>> &
    Pick<IdempotencyOptions, 'onDuplicate' | 'hooks'>;
  private readonly metrics = new MetricsStore();
  private readonly guard = new ConcurrencyGuard();

  constructor(options: IdempotencyOptions) {
    this.opts = {
      adapter: options.adapter,
      ttlMs: options.ttlMs ?? DEFAULT_TTL_MS,
      inProgressExpiryMs: options.inProgressExpiryMs ?? DEFAULT_IN_PROGRESS_EXPIRY_MS,
      hashPayload: options.hashPayload ?? false,
      cacheFailures: options.cacheFailures ?? false,
      clock: options.clock ?? Date.now,
      onDuplicate: options.onDuplicate,
      hooks: options.hooks,
    };
  }

  // ── Public API ────────────────────────────────────────────────────────────

  async execute<T>(key: string, fn: () => Promise<T>, payload?: unknown): Promise<T> {
    validateKey(key, this.opts.adapter.name);
    return this.guard.wrap(key, () => this._executeInternal(key, fn, payload));
  }

  getMetrics(): VanadiumMetrics {
    return this.metrics.get();
  }

  resetMetrics(): void {
    this.metrics.reset();
  }

  // ── Core Execution Flow ───────────────────────────────────────────────────

  private async _executeInternal<T>(
    key: string,
    fn: () => Promise<T>,
    payload?: unknown,
  ): Promise<T> {
    const {
      adapter,
      clock,
      // ttlMs,
      inProgressExpiryMs,
      hashPayload: shouldHash,
      cacheFailures,
    } = this.opts;
    const now = clock();
    const ownerToken = generateOwnerToken();
    const incomingHash = shouldHash && payload !== undefined ? hashPayload(payload) : undefined;

    // ── Step 1: Check existing record ────────────────────────────────────────
    let existing: StoredRecord<T> | null = null;
    try {
      existing = await adapter.get<T>(key);
    } catch (err) {
      this.metrics.increment('totalStorageErrors');
      await this._runHook('onStorageError', err as Error, key);
      throw createStorageError(key, adapter.name, err, clock);
    }

    // ── Step 2: Handle existing record ────────────────────────────────────────
    if (existing !== null) {
      // Payload mismatch detection
      if (incomingHash !== undefined && existing.payloadHash !== undefined) {
        if (existing.payloadHash !== incomingHash) {
          this.metrics.increment('totalPayloadMismatches');
          throw createPayloadMismatchError(
            key,
            adapter.name,
            existing.payloadHash,
            incomingHash,
            clock,
          );
        }
      }

      // Completed record — return cached result
      if (existing.status === 'COMPLETED') {
        this.metrics.increment('totalDuplicates');
        this.opts.onDuplicate?.({
          key,
          status: existing.status,
          attempts: existing.attempts,
          adapterName: adapter.name,
        });
        await this._runHook('onDuplicateHit', {
          key,
          status: existing.status,
          attempts: existing.attempts,
          adapterName: adapter.name,
        });
        return existing.result as T;
      }

      // Failed record with cacheFailures enabled — rethrow cached error
      if (existing.status === 'FAILED' && cacheFailures) {
        this.metrics.increment('totalDuplicates');
        throw createDuplicateExecutionError(key, adapter.name, clock);
      }

      // IN_PROGRESS: check for expired takeover
      if (existing.status === 'IN_PROGRESS') {
        if (canTakeover(existing.status, existing.expiresAt, clock)) {
          // Takeover: increment attempts, assign new owner
          const takeoverRecord: StoredRecord<T> = {
            ...existing,
            ownerToken,
            attempts: existing.attempts + 1,
            updatedAt: now,
            expiresAt: now + inProgressExpiryMs,
          };

          assertValidTransition('IN_PROGRESS', 'IN_PROGRESS', key, adapter.name, clock);

          try {
            if (adapter.compareAndSet) {
              const success = await adapter.compareAndSet<T>(
                key,
                existing.ownerToken ?? '',
                takeoverRecord,
                inProgressExpiryMs,
              );
              if (!success) {
                // Another node beat us to the takeover
                throw createInProgressError(key, adapter.name, existing.attempts, clock);
              }
            } else {
              await adapter.set<T>(key, takeoverRecord, inProgressExpiryMs);
            }
          } catch (err) {
            if ((err as { type?: string }).type === 'IN_PROGRESS') throw err;
            this.metrics.increment('totalStorageErrors');
            throw createStorageError(key, adapter.name, err, clock);
          }

          this.metrics.increment('totalTakeovers');
          await this._runHook('onTakeover', {
            key,
            previousOwnerToken: existing.ownerToken,
            newOwnerToken: ownerToken,
            attempts: takeoverRecord.attempts,
            adapterName: adapter.name,
          });

          return this._runFunction<T>(key, fn, ownerToken, takeoverRecord.attempts, incomingHash);
        }

        // Truly in-progress — reject
        this.metrics.increment('totalDuplicates');
        throw createInProgressError(key, adapter.name, existing.attempts, clock);
      }
    }

    // ── Step 3: Claim ownership — write IN_PROGRESS ───────────────────────────
    const progressRecord: StoredRecord<T> = {
      key,
      status: 'IN_PROGRESS',
      ownerToken,
      attempts: 1,
      payloadHash: incomingHash,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + inProgressExpiryMs,
    };

    try {
      await adapter.set<T>(key, progressRecord, inProgressExpiryMs);
    } catch (err) {
      this.metrics.increment('totalStorageErrors');
      await this._runHook('onStorageError', err as Error, key);
      throw createStorageError(key, adapter.name, err, clock);
    }

    this.metrics.increment('inProgressCount');
    this.metrics.increment('totalExecutions');

    return this._runFunction<T>(key, fn, ownerToken, 1, incomingHash);
  }

  // ── Function Execution ────────────────────────────────────────────────────

  private async _runFunction<T>(
    key: string,
    fn: () => Promise<T>,
    ownerToken: string,
    attempt: number,
    incomingHash?: string,
  ): Promise<T> {
    const { adapter, clock, ttlMs, cacheFailures } = this.opts;
    const startedAt = clock();

    await this._runHook('onBeforeExecute', {
      key,
      attempt,
      adapterName: adapter.name,
      startedAt,
    });

    try {
      const result = await fn();
      const completedAt = clock();

      // Write COMPLETED record
      assertValidTransition('IN_PROGRESS', 'COMPLETED', key, adapter.name, clock);

      const completedRecord: StoredRecord<T> = {
        key,
        status: 'COMPLETED',
        result,
        ownerToken,
        attempts: attempt,
        payloadHash: incomingHash,
        createdAt: startedAt,
        updatedAt: completedAt,
        expiresAt: completedAt + ttlMs,
      };

      try {
        await adapter.set<T>(key, completedRecord, ttlMs);
      } catch (err) {
        this.metrics.increment('totalStorageErrors');
        await this._runHook('onStorageError', err as Error, key);
        throw createStorageError(key, adapter.name, err, clock);
      }

      this.metrics.decrement('inProgressCount');

      await this._runHook('onAfterExecute', {
        key,
        attempt,
        adapterName: adapter.name,
        startedAt,
        durationMs: completedAt - startedAt,
      });

      return result;
    } catch (err) {
      // If it's already a VanadiumError from storage, re-throw
      if ((err as { type?: string }).type !== undefined) throw err;

      const failedAt = clock();
      assertValidTransition('IN_PROGRESS', 'FAILED', key, adapter.name, clock);

      if (cacheFailures) {
        const failedRecord: StoredRecord<T> = {
          key,
          status: 'FAILED',
          result: undefined,
          ownerToken,
          attempts: attempt,
          createdAt: startedAt,
          updatedAt: failedAt,
        };
        try {
          await adapter.set<T>(key, failedRecord);
        } catch {
          // Best effort — don't mask original error
        }
        this.metrics.increment('totalFailuresCached');
      } else {
        try {
          await adapter.delete(key);
        } catch {
          // Best effort
        }
      }

      this.metrics.decrement('inProgressCount');
      throw err;
    }
  }

  // ── Hook Runner ───────────────────────────────────────────────────────────

  private async _runHook<K extends keyof NonNullable<IdempotencyOptions['hooks']>>(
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
        // Hooks must never break execution flow
      }
    }
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a new idempotency engine instance.
 *
 * @example
 * ```ts
 * const idempotency = createIdempotency({ adapter, ttlMs: 60_000 });
 * const result = await idempotency.execute('payment:123', () => chargeCard());
 * ```
 */
export function createIdempotency(options: IdempotencyOptions): IdempotencyEngineImpl {
  return new IdempotencyEngineImpl(options);
}
