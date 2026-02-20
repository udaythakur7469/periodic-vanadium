/**
 * OpenTelemetry-compatible metrics for @periodic/vanadium
 *
 * Peer dependency (optional): "@opentelemetry/api" >= 1.0.0
 *
 * If OpenTelemetry is not configured, all metrics gracefully no-op.
 *
 * @example
 * ```ts
 * import { VanadiumInstrumentation } from '@periodic/vanadium';
 * // or in your setup:
 * import { createVanadiumMetrics } from '@periodic/vanadium/observability';
 *
 * const metrics = createVanadiumMetrics('my-service');
 * metrics.recordExecution('payment:123', 'payments', 42);
 * ```
 */

// ─── OTel Type Shims ──────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface OtelMeter {
  createCounter(name: string, options?: any): { add(value: number, attributes?: any): void };
  createHistogram(name: string, options?: any): { record(value: number, attributes?: any): void };
  createUpDownCounter(name: string, options?: any): { add(value: number, attributes?: any): void };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ─── No-op instruments ────────────────────────────────────────────────────────

const noopCounter = { add: () => undefined };
const noopHistogram = { record: () => undefined };
const noopUpDownCounter = { add: () => undefined };

// ─── Vanadium Metrics ─────────────────────────────────────────────────────────

export interface VanadiumMetricsInstruments {
  recordExecution(key: string, adapterName: string, durationMs: number): void;
  recordDuplicate(key: string, adapterName: string): void;
  recordTakeover(key: string, adapterName: string): void;
  recordStorageError(key: string, adapterName: string): void;
  recordPayloadMismatch(key: string, adapterName: string): void;
  recordLockAcquired(key: string, adapterName: string, durationMs: number): void;
  recordLockFailed(key: string, adapterName: string, reason: string): void;
  setInProgressCount(count: number, adapterName: string): void;
}

/**
 * Create metrics instruments. Pass an OTel Meter if you have one,
 * otherwise all instruments are graceful no-ops.
 */
export function createVanadiumMetrics(
  meter?: OtelMeter,
  scopeName = 'periodic.vanadium',
): VanadiumMetricsInstruments {
  const executionTotal =
    meter?.createCounter(`${scopeName}.execution_total`, {
      description: 'Total idempotent executions',
    }) ?? noopCounter;

  const duplicateTotal =
    meter?.createCounter(`${scopeName}.duplicate_hit_total`, {
      description: 'Total duplicate execution attempts deflected',
    }) ?? noopCounter;

  const takeoverTotal =
    meter?.createCounter(`${scopeName}.takeover_total`, {
      description: 'Total expired in-progress record takeovers',
    }) ?? noopCounter;

  const storageErrorTotal =
    meter?.createCounter(`${scopeName}.storage_error_total`, {
      description: 'Total storage adapter errors',
    }) ?? noopCounter;

  const payloadMismatchTotal =
    meter?.createCounter(`${scopeName}.payload_mismatch_total`, {
      description: 'Total payload hash mismatch rejections',
    }) ?? noopCounter;

  const lockAcquiredTotal =
    meter?.createCounter(`${scopeName}.lock_acquired_total`, {
      description: 'Total distributed locks acquired',
    }) ?? noopCounter;

  const lockFailedTotal =
    meter?.createCounter(`${scopeName}.lock_failed_total`, {
      description: 'Total lock acquisition failures',
    }) ?? noopCounter;

  const executionDuration =
    meter?.createHistogram(`${scopeName}.execution_duration_ms`, {
      description: 'Duration of idempotent function executions in milliseconds',
      unit: 'ms',
    }) ?? noopHistogram;

  const lockDuration =
    meter?.createHistogram(`${scopeName}.lock_duration_ms`, {
      description: 'Duration locks were held in milliseconds',
      unit: 'ms',
    }) ?? noopHistogram;

  const inProgressGauge =
    meter?.createUpDownCounter(`${scopeName}.in_progress_count`, {
      description: 'Current number of in-progress executions',
    }) ?? noopUpDownCounter;

  return {
    recordExecution(key, adapterName, durationMs) {
      executionTotal.add(1, { 'idempotency.key': key, 'adapter.name': adapterName });
      executionDuration.record(durationMs, { 'adapter.name': adapterName });
    },
    recordDuplicate(key, adapterName) {
      duplicateTotal.add(1, { 'idempotency.key': key, 'adapter.name': adapterName });
    },
    recordTakeover(key, adapterName) {
      takeoverTotal.add(1, { 'idempotency.key': key, 'adapter.name': adapterName });
    },
    recordStorageError(key, adapterName) {
      storageErrorTotal.add(1, { 'idempotency.key': key, 'adapter.name': adapterName });
    },
    recordPayloadMismatch(key, adapterName) {
      payloadMismatchTotal.add(1, { 'idempotency.key': key, 'adapter.name': adapterName });
    },
    recordLockAcquired(key, adapterName, durationMs) {
      lockAcquiredTotal.add(1, { 'lock.key': key, 'adapter.name': adapterName });
      lockDuration.record(durationMs, { 'adapter.name': adapterName });
    },
    recordLockFailed(key, adapterName, reason) {
      lockFailedTotal.add(1, { 'lock.key': key, 'adapter.name': adapterName, reason });
    },
    setInProgressCount(count, adapterName) {
      inProgressGauge.add(count, { 'adapter.name': adapterName });
    },
  };
}
