import type { VanadiumErrorType } from '../types/index.js';

// ─── VanadiumError ─────────────────────────────────────────────────────────────

export interface VanadiumErrorDetails {
  type: VanadiumErrorType;
  key: string;
  adapterName: string;
  timestamp: number;
  message: string;
  originalError?: unknown;
  attempts?: number;
  payloadHash?: string;
}

export class VanadiumError extends Error {
  public readonly type: VanadiumErrorType;
  public readonly key: string;
  public readonly adapterName: string;
  public readonly timestamp: number;
  public readonly originalError?: unknown;
  public readonly attempts?: number;
  public readonly payloadHash?: string;

  constructor(details: VanadiumErrorDetails) {
    super(details.message);
    this.name = 'VanadiumError';
    this.type = details.type;
    this.key = details.key;
    this.adapterName = details.adapterName;
    this.timestamp = details.timestamp;
    this.originalError = details.originalError;
    this.attempts = details.attempts;
    this.payloadHash = details.payloadHash;

    // Maintain proper prototype chain
    Object.setPrototypeOf(this, VanadiumError.prototype);

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, VanadiumError);
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      type: this.type,
      message: this.message,
      key: this.key,
      adapterName: this.adapterName,
      timestamp: this.timestamp,
      attempts: this.attempts,
      payloadHash: this.payloadHash,
    };
  }
}

// ─── Error Factories ──────────────────────────────────────────────────────────

export function createDuplicateExecutionError(
  key: string,
  adapterName: string,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'DUPLICATE_EXECUTION',
    key,
    adapterName,
    timestamp: clock(),
    message: `Duplicate execution detected for key "${key}". Returning cached result.`,
  });
}

export function createInProgressError(
  key: string,
  adapterName: string,
  attempts: number,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'IN_PROGRESS',
    key,
    adapterName,
    timestamp: clock(),
    attempts,
    message: `Execution for key "${key}" is currently in progress (attempt ${attempts}). Another node owns execution.`,
  });
}

export function createLockAcquisitionFailedError(
  key: string,
  adapterName: string,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'LOCK_ACQUISITION_FAILED',
    key,
    adapterName,
    timestamp: clock(),
    message: `Failed to acquire lock for key "${key}".`,
  });
}

export function createLockTimeoutError(
  key: string,
  adapterName: string,
  maxWaitMs: number,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'LOCK_TIMEOUT',
    key,
    adapterName,
    timestamp: clock(),
    message: `Timed out waiting to acquire lock for key "${key}" after ${maxWaitMs}ms.`,
  });
}

export function createPayloadMismatchError(
  key: string,
  adapterName: string,
  storedHash: string | undefined,
  incomingHash: string,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'PAYLOAD_MISMATCH',
    key,
    adapterName,
    timestamp: clock(),
    payloadHash: incomingHash,
    message:
      `Payload mismatch for key "${key}". ` +
      `Stored hash: "${storedHash ?? 'none'}", Incoming hash: "${incomingHash}". ` +
      `The same idempotency key cannot be used with different payloads.`,
  });
}

export function createConfigurationError(
  key: string,
  adapterName: string,
  message: string,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'CONFIGURATION_ERROR',
    key,
    adapterName,
    timestamp: clock(),
    message,
  });
}

export function createStorageError(
  key: string,
  adapterName: string,
  originalError: unknown,
  clock: () => number = Date.now,
): VanadiumError {
  const msg = originalError instanceof Error ? originalError.message : String(originalError);
  return new VanadiumError({
    type: 'STORAGE_ERROR',
    key,
    adapterName,
    timestamp: clock(),
    originalError,
    message: `Storage error for key "${key}" in adapter "${adapterName}": ${msg}`,
  });
}

export function createStateTransitionError(
  key: string,
  adapterName: string,
  from: string,
  to: string,
  clock: () => number = Date.now,
): VanadiumError {
  return new VanadiumError({
    type: 'STATE_TRANSITION_ERROR',
    key,
    adapterName,
    timestamp: clock(),
    message: `Invalid state transition for key "${key}": ${from} -> ${to}`,
  });
}

// ─── Type Guard ───────────────────────────────────────────────────────────────

export function isVanadiumError(err: unknown): err is VanadiumError {
  return err instanceof VanadiumError;
}
