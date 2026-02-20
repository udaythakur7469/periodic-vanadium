import type { CircuitBreakerState, CircuitBreakerOptions } from '../types/index.js';
import type { StorageAdapter, StoredRecord } from '../types/index.js';
import { createStorageError } from '../errors/index.js';
import { sleep } from '../utils/sleep.js';

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_RESET_TIMEOUT_MS = 30_000;
const DEFAULT_HALF_OPEN_MAX_CALLS = 1;

// ─── Circuit Breaker ──────────────────────────────────────────────────────────

/**
 * Wraps a StorageAdapter with a circuit breaker pattern.
 * Protects the application from repeated storage failures.
 *
 * States:
 * - CLOSED: Normal operation. Failures counted.
 * - OPEN: Storage blocked. All calls throw immediately.
 * - HALF_OPEN: Probe mode. Limited calls allowed to test recovery.
 */
export class CircuitBreakerAdapter implements StorageAdapter {
  public readonly name: string;

  private state: CircuitBreakerState = 'CLOSED';
  private failureCount = 0;
  private successCount = 0;
  private lastFailureAt: number;
  private halfOpenCalls = 0;

  private readonly adapter: StorageAdapter;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxCalls: number;
  private readonly clock: () => number;

  constructor(
    adapter: StorageAdapter,
    options: CircuitBreakerOptions = {},
    clock: () => number = Date.now,
  ) {
    this.adapter = adapter;
    this.name = `circuit-breaker(${adapter.name})`;
    this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.resetTimeoutMs = options.resetTimeoutMs ?? DEFAULT_RESET_TIMEOUT_MS;
    this.halfOpenMaxCalls = options.halfOpenMaxCalls ?? DEFAULT_HALF_OPEN_MAX_CALLS;
    this.clock = clock;
    this.lastFailureAt = clock();
  }

  // ── StorageAdapter implementation ─────────────────────────────────────────

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    return this._execute(() => this.adapter.get<T>(key), key);
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    return this._execute(() => this.adapter.set<T>(key, value, ttlMs), key);
  }

  async delete(key: string): Promise<void> {
    return this._execute(() => this.adapter.delete(key), key);
  }

  async compareAndSet<T = unknown>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number,
  ): Promise<boolean> {
    if (!this.adapter.compareAndSet) {
      throw createStorageError(
        key,
        this.name,
        new Error('Adapter does not support compareAndSet'),
        this.clock,
      );
    }
    return this._execute(
      () => this.adapter.compareAndSet!(key, expectedOwnerToken, newValue, ttlMs),
      key,
    );
  }

  // ── State Inspection ──────────────────────────────────────────────────────

  getState(): CircuitBreakerState {
    this._checkReset();
    return this.state;
  }

  reset(): void {
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.successCount = 0;
    this.halfOpenCalls = 0;
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private async _execute<T>(fn: () => Promise<T>, key: string): Promise<T> {
    this._checkReset();

    if (this.state === 'OPEN') {
      throw createStorageError(
        key,
        this.name,
        new Error(
          `Circuit breaker is OPEN for adapter "${this.adapter.name}". Storage calls blocked.`,
        ),
        this.clock,
      );
    }

    if (this.state === 'HALF_OPEN' && this.halfOpenCalls >= this.halfOpenMaxCalls) {
      await sleep(100); // brief backoff
      throw createStorageError(
        key,
        this.name,
        new Error('Circuit breaker is HALF_OPEN. Probe call limit reached.'),
        this.clock,
      );
    }

    if (this.state === 'HALF_OPEN') {
      this.halfOpenCalls++;
    }

    try {
      const result = await fn();
      this._onSuccess();
      return result;
    } catch (err) {
      this._onFailure();
      throw err;
    }
  }

  private _onSuccess(): void {
    this.failureCount = 0;
    this.successCount++;
    if (this.state === 'HALF_OPEN') {
      this.state = 'CLOSED';
      this.halfOpenCalls = 0;
    }
  }

  private _onFailure(): void {
    this.failureCount++;
    this.lastFailureAt = this.clock();
    if (this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.halfOpenCalls = 0;
    } else if (this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
    }
  }

  private _checkReset(): void {
    if (this.state === 'OPEN') {
      const elapsed = this.clock() - this.lastFailureAt;
      if (elapsed >= this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.halfOpenCalls = 0;
      }
    }
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Wrap any StorageAdapter with a circuit breaker.
 *
 * @example
 * ```ts
 * const protectedAdapter = createCircuitBreaker(redisAdapter, {
 *   failureThreshold: 3,
 *   resetTimeoutMs: 15_000,
 * });
 * ```
 */
export function createCircuitBreaker(
  adapter: StorageAdapter,
  options?: CircuitBreakerOptions,
  clock?: () => number,
): CircuitBreakerAdapter {
  return new CircuitBreakerAdapter(adapter, options, clock);
}
