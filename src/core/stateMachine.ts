import type { ExecutionStatus } from '../types/index.js';
import { createStateTransitionError } from '../errors/index.js';

// ─── Valid Transitions ────────────────────────────────────────────────────────

const VALID_TRANSITIONS = new Set<string>([
  'IN_PROGRESS -> COMPLETED',
  'IN_PROGRESS -> FAILED',
  'IN_PROGRESS -> IN_PROGRESS', // expired takeover only
]);

// ─── State Machine ────────────────────────────────────────────────────────────

/**
 * Assert that a transition from one execution status to another is valid.
 * Throws a VanadiumError(STATE_TRANSITION_ERROR) on illegal transitions.
 */
export function assertValidTransition(
  from: ExecutionStatus,
  to: ExecutionStatus,
  key: string,
  adapterName: string,
  clock: () => number = Date.now,
): void {
  const transition = `${from} -> ${to}`;
  if (!VALID_TRANSITIONS.has(transition)) {
    throw createStateTransitionError(key, adapterName, from, to, clock);
  }
}

/**
 * Check if a transition is valid without throwing.
 */
export function isValidTransition(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return VALID_TRANSITIONS.has(`${from} -> ${to}`);
}

/**
 * Determine whether a stored record has expired based on current time.
 */
export function isExpired(expiresAt: number | undefined, clock: () => number = Date.now): boolean {
  if (expiresAt === undefined) return false;
  return clock() >= expiresAt;
}

/**
 * Determine whether an IN_PROGRESS record can be taken over.
 * Requires: status is IN_PROGRESS AND expiresAt has passed.
 */
export function canTakeover(
  status: ExecutionStatus,
  expiresAt: number | undefined,
  clock: () => number = Date.now,
): boolean {
  return status === 'IN_PROGRESS' && isExpired(expiresAt, clock);
}
