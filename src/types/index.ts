/**
 * @periodic/vanadium — Core Type Definitions
 * Deterministic idempotency and distributed lock engine
 */

// ─── Execution Status ────────────────────────────────────────────────────────

export type ExecutionStatus = 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';

// ─── Stored Record ───────────────────────────────────────────────────────────

export interface StoredRecord<T = unknown> {
  /** The idempotency key */
  key: string;
  /** Current execution status */
  status: ExecutionStatus;
  /** Stored result on completion */
  result?: T;
  /** SHA-256 hash of payload for mismatch detection */
  payloadHash?: string;
  /** Lock ownership token (UUID) */
  ownerToken?: string;
  /** Number of execution attempts (for crash recovery) */
  attempts: number;
  /** Unix epoch ms — record creation time */
  createdAt: number;
  /** Unix epoch ms — last update time */
  updatedAt: number;
  /** Unix epoch ms — record expiry time */
  expiresAt?: number;
}

// ─── Storage Adapter ─────────────────────────────────────────────────────────

export interface StorageAdapter {
  /** Human-readable adapter name for error attribution */
  readonly name: string;

  /** Retrieve a stored record by key. Returns null if not found. */
  get<T = unknown>(key: string): Promise<StoredRecord<T> | null>;

  /** Persist a record. ttlMs controls expiry. */
  set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void>;

  /** Remove a record by key. */
  delete(key: string): Promise<void>;

  /**
   * Atomic compare-and-set. Only updates if the current record's ownerToken
   * matches expectedOwnerToken. Returns true on success, false on mismatch.
   */
  compareAndSet?<T = unknown>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number,
  ): Promise<boolean>;
}

// ─── Adapter Capabilities ────────────────────────────────────────────────────

export interface AdapterCapabilities {
  transactions: boolean;
  cas: boolean;
  ttl: boolean;
  advisoryLocks: boolean;
}

// ─── Idempotency Options ─────────────────────────────────────────────────────

export interface IdempotencyOptions {
  /** Storage adapter to use */
  adapter: StorageAdapter;
  /** Record TTL in milliseconds (default: 24 hours) */
  ttlMs?: number;
  /** How long to treat an IN_PROGRESS record as alive before allowing takeover */
  inProgressExpiryMs?: number;
  /** Called when a duplicate execution attempt is detected */
  onDuplicate?: (context: DuplicateContext) => void;
  /** Whether to hash the payload and detect mismatches */
  hashPayload?: boolean;
  /** Whether to cache function failures (default: false) */
  cacheFailures?: boolean;
  /** Clock function — injectable for deterministic testing */
  clock?: () => number;
  /** Lifecycle event hooks */
  hooks?: IdempotencyHooks;
}

// ─── Lock Options ─────────────────────────────────────────────────────────────

export interface LockOptions {
  /** Storage adapter to use */
  adapter: StorageAdapter;
  /** Lock TTL in milliseconds */
  ttlMs: number;
  /** Interval between retry attempts (default: 50ms) */
  retryIntervalMs?: number;
  /** Maximum time to wait for lock acquisition */
  maxWaitMs?: number;
  /** Clock function — injectable for deterministic testing */
  clock?: () => number;
  /** Lifecycle event hooks */
  hooks?: LockHooks;
}

// ─── Context Types ────────────────────────────────────────────────────────────

export interface DuplicateContext {
  key: string;
  status: ExecutionStatus;
  attempts: number;
  adapterName: string;
}

export interface TakeoverContext {
  key: string;
  previousOwnerToken: string | undefined;
  newOwnerToken: string;
  attempts: number;
  adapterName: string;
}

export interface ExecutionContext {
  key: string;
  attempt: number;
  adapterName: string;
  startedAt: number;
}

export interface LockContext {
  key: string;
  ownerToken: string;
  adapterName: string;
  acquiredAt: number;
  ttlMs: number;
}

// ─── Lifecycle Hooks ──────────────────────────────────────────────────────────

export interface IdempotencyHooks {
  onBeforeExecute?: (ctx: ExecutionContext) => Promise<void> | void;
  onAfterExecute?: (ctx: ExecutionContext & { durationMs: number }) => Promise<void> | void;
  onDuplicateHit?: (ctx: DuplicateContext) => Promise<void> | void;
  onTakeover?: (ctx: TakeoverContext) => Promise<void> | void;
  onStorageError?: (error: Error, key: string) => Promise<void> | void;
}

export interface LockHooks {
  onLockAcquired?: (ctx: LockContext) => Promise<void> | void;
  onLockReleased?: (ctx: LockContext & { durationMs: number }) => Promise<void> | void;
  onLockFailed?: (key: string, reason: string) => Promise<void> | void;
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

export interface VanadiumMetrics {
  totalExecutions: number;
  totalDuplicates: number;
  totalLocksAcquired: number;
  totalLockFailures: number;
  totalPayloadMismatches: number;
  inProgressCount: number;
  totalTakeovers: number;
  totalStorageErrors: number;
  totalFailuresCached: number;
}

// ─── Error Types ─────────────────────────────────────────────────────────────

export type VanadiumErrorType =
  | 'DUPLICATE_EXECUTION'
  | 'LOCK_ACQUISITION_FAILED'
  | 'LOCK_TIMEOUT'
  | 'PAYLOAD_MISMATCH'
  | 'CONFIGURATION_ERROR'
  | 'STORAGE_ERROR'
  | 'IN_PROGRESS'
  | 'STATE_TRANSITION_ERROR';

// ─── Execution Result ─────────────────────────────────────────────────────────

export interface ExecutionResult<T = unknown> {
  result: T;
  fromCache: boolean;
  attempts: number;
  durationMs: number;
}

// ─── Health Check ─────────────────────────────────────────────────────────────

export interface HealthCheckResult {
  status: 'healthy' | 'degraded' | 'unhealthy';
  latencyMs: number;
  adapterName: string;
  lastError?: string;
  checkedAt: number;
}

// ─── Idempotency Engine Interface ─────────────────────────────────────────────

export interface IdempotencyEngine {
  execute<T>(key: string, fn: () => Promise<T>, payload?: unknown): Promise<T>;
  getMetrics(): VanadiumMetrics;
  resetMetrics(): void;
}

// ─── Lock Engine Interface ────────────────────────────────────────────────────

export interface LockEngine {
  acquire<T>(key: string, fn: () => Promise<T>): Promise<T>;
  getMetrics(): Pick<VanadiumMetrics, 'totalLocksAcquired' | 'totalLockFailures'>;
}

// ─── Cleanup Engine Options ───────────────────────────────────────────────────

export interface CleanupOptions {
  adapter: StorageAdapter;
  intervalMs?: number;
  staleThresholdMs?: number;
  deleteOnClean?: boolean;
  clock?: () => number;
}

// ─── Circuit Breaker ──────────────────────────────────────────────────────────

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenMaxCalls?: number;
}

// ─── State Machine ────────────────────────────────────────────────────────────

export type StateTransition = `${ExecutionStatus} -> ${ExecutionStatus}`;

export const VALID_TRANSITIONS: readonly StateTransition[] = [
  'IN_PROGRESS -> COMPLETED',
  'IN_PROGRESS -> FAILED',
  'IN_PROGRESS -> IN_PROGRESS', // expired takeover
] as const;
