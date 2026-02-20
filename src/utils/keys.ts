import { createConfigurationError } from '../errors/index.js';

const MAX_KEY_LENGTH = 512;
const VALID_KEY_PATTERN = /^[\w\-:.@/]+$/;

/**
 * Validate an idempotency key for safety and format correctness.
 * Throws a VanadiumError (CONFIGURATION_ERROR) on invalid input.
 */
export function validateKey(key: string, adapterName: string): void {
  if (!key || key.trim().length === 0) {
    throw createConfigurationError(key, adapterName, 'Idempotency key must be a non-empty string.');
  }
  if (key.length > MAX_KEY_LENGTH) {
    throw createConfigurationError(
      key,
      adapterName,
      `Idempotency key exceeds maximum length of ${MAX_KEY_LENGTH} characters. Got ${key.length}.`,
    );
  }
  if (!VALID_KEY_PATTERN.test(key)) {
    throw createConfigurationError(
      key,
      adapterName,
      `Idempotency key "${key}" contains invalid characters. ` +
        `Allowed: alphanumeric, hyphens, underscores, colons, dots, @, and forward slashes.`,
    );
  }
}

/**
 * Build a namespaced key: prefix + namespace + key.
 * Example: "vanadium:payments:order_123"
 */
export function buildNamespacedKey(key: string, prefix = '', namespace = ''): string {
  const parts = [prefix, namespace, key].filter(Boolean);
  return parts.join(':');
}

/**
 * Assert the key is valid and return it unchanged (for chaining).
 */
export function assertValidKey(key: string, adapterName: string): string {
  validateKey(key, adapterName);
  return key;
}
