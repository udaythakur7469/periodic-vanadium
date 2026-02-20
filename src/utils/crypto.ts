import { createHash, randomUUID } from 'node:crypto';

/**
 * Deterministically hash an arbitrary payload using SHA-256.
 * JSON.stringify order is normalized using sorted keys for determinism.
 */
export function hashPayload(payload: unknown): string {
  const normalized = JSON.stringify(sortKeys(payload));
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Recursively sort object keys for deterministic JSON serialization.
 */
function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

/**
 * Generate a cryptographically secure owner token (UUID v4).
 */
export function generateOwnerToken(): string {
  return randomUUID();
}

/**
 * Safely serialize a value to JSON string.
 * Throws STORAGE_ERROR compatible message on failure.
 */
export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`JSON serialization failed: ${msg}`);
  }
}

/**
 * Safely parse a JSON string.
 * Throws STORAGE_ERROR compatible message on failure.
 */
export function safeJsonParse<T = unknown>(raw: string, context = 'record'): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`JSON parse failure in ${context}: ${msg}`);
  }
}
