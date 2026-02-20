// ─── Core ─────────────────────────────────────────────────────────────────────
export { createIdempotency } from './idempotency/engine.js';
export { createLock } from './lock/engine.js';
export { createMemoryAdapter } from './adapters/memory/index.js';
export { createCircuitBreaker } from './resilience/circuitBreaker.js';
export { createVanadiumMetrics } from './observability/metrics.js';

// ─── Errors ───────────────────────────────────────────────────────────────────
export { VanadiumError, isVanadiumError } from './errors/index.js';

// ─── Types ────────────────────────────────────────────────────────────────────
export type {
  StorageAdapter,
  StoredRecord,
  IdempotencyOptions,
  LockOptions,
  VanadiumMetrics,
  VanadiumErrorType,
  IdempotencyHooks,
  LockHooks,
  CircuitBreakerState,
  ExecutionStatus,
} from './types/index.js';
