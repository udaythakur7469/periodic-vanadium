/**
 * @periodic/vanadium — Lock Engine Test Suite
 */

import { createLock } from '../src/lock/engine.js';
import { createMemoryAdapter } from '../src/adapters/memory/index.js';
import { isVanadiumError } from '../src/errors/index.js';
import { sleep } from '../src/utils/sleep.js';

function makeClock(startMs = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

// ─── Suite: Basic Lock ────────────────────────────────────────────────────────

describe('LockEngine — basic lock-and-release', () => {
  it('executes function under lock', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 });
    const result = await lock.acquire('r1', async () => 42);
    expect(result).toBe(42);
  });

  it('releases lock after execution', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 });

    await lock.acquire('r2', async () => 'first');
    // Second acquire should succeed since lock was released
    const result = await lock.acquire('r2', async () => 'second');
    expect(result).toBe('second');
  });

  it('releases lock even if fn throws', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 });

    try {
      await lock.acquire('r3', async () => {
        throw new Error('oops');
      });
    } catch {}

    // Lock must be released — this should not throw LOCK_ACQUISITION_FAILED
    const result = await lock.acquire('r3', async () => 'recovered');
    expect(result).toBe('recovered');
  });
});

// ─── Suite: Lock Exclusivity ──────────────────────────────────────────────────

describe('LockEngine — exclusivity', () => {
  it('only one concurrent executor holds the lock', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000, maxWaitMs: 3_000, retryIntervalMs: 10 });
    let concurrent = 0;
    let maxConcurrent = 0;

    const tasks = Array.from({ length: 5 }, () =>
      lock.acquire('exclusive', async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await sleep(10);
        concurrent--;
        return 'done';
      }),
    );

    await Promise.all(tasks);
    expect(maxConcurrent).toBe(1);
  });

  it('fails immediately with no maxWaitMs', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 }); // maxWaitMs defaults to 0

    let error: unknown;
    // Manually set a record to simulate held lock
    await adapter.set(
      'held',
      {
        key: 'held',
        status: 'IN_PROGRESS',
        ownerToken: 'someone-else',
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 5_000,
      },
      5_000,
    );

    try {
      await lock.acquire('held', async () => 'x');
    } catch (err) {
      error = err;
    }

    expect(isVanadiumError(error)).toBe(true);
    expect((error as { type: string }).type).toBe('LOCK_ACQUISITION_FAILED');
  });

  it('times out with maxWaitMs exceeded', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 10_000, maxWaitMs: 100, retryIntervalMs: 200 });

    // Simulate held lock
    await adapter.set(
      'timeout-key',
      {
        key: 'timeout-key',
        status: 'IN_PROGRESS',
        ownerToken: 'holder',
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 10_000,
      },
      10_000,
    );

    await expect(lock.acquire('timeout-key', async () => 'x')).rejects.toMatchObject({
      type: 'LOCK_TIMEOUT',
    });
  });
});

// ─── Suite: TTL Expiry / Deadlock Protection ──────────────────────────────────

describe('LockEngine — deadlock protection via TTL', () => {
  it('acquires expired lock via TTL takeover', async () => {
    const clock = makeClock();
    const adapter = createMemoryAdapter({ clock: clock.now });
    const lock = createLock({ adapter, ttlMs: 1_000, clock: clock.now });

    // Set an "orphaned" lock that is already expired
    await adapter.set(
      'orphan',
      {
        key: 'orphan',
        status: 'IN_PROGRESS',
        ownerToken: 'dead',
        attempts: 1,
        createdAt: clock.now(),
        updatedAt: clock.now(),
        expiresAt: clock.now() + 500,
      },
      500,
    );

    // Advance past TTL
    clock.advance(1_000);

    // Should successfully acquire
    const result = await lock.acquire('orphan', async () => 'took-over');
    expect(result).toBe('took-over');
  });
});

// ─── Suite: Metrics ───────────────────────────────────────────────────────────

describe('LockEngine — metrics', () => {
  it('tracks acquired locks', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 });
    await lock.acquire('m1', async () => 'x');
    await lock.acquire('m2', async () => 'y');
    const m = lock.getMetrics();
    expect(m.totalLocksAcquired).toBe(2);
    expect(m.totalLockFailures).toBe(0);
  });

  it('tracks lock failures', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 });

    await adapter.set(
      'fail-key',
      {
        key: 'fail-key',
        status: 'IN_PROGRESS',
        ownerToken: 'holder',
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 5_000,
      },
      5_000,
    );

    try {
      await lock.acquire('fail-key', async () => 'x');
    } catch {}

    expect(lock.getMetrics().totalLockFailures).toBe(1);
  });
});

// ─── Suite: Key Validation ────────────────────────────────────────────────────

describe('LockEngine — key validation', () => {
  it('rejects empty key', async () => {
    const adapter = createMemoryAdapter();
    const lock = createLock({ adapter, ttlMs: 5_000 });
    await expect(lock.acquire('', async () => 'x')).rejects.toMatchObject({
      name: 'VanadiumError',
    });
  });
});

// ─── Suite: Lock Hooks ────────────────────────────────────────────────────────

describe('LockEngine — lifecycle hooks', () => {
  it('calls onLockAcquired and onLockReleased', async () => {
    const adapter = createMemoryAdapter();
    const events: string[] = [];
    const lock = createLock({
      adapter,
      ttlMs: 5_000,
      hooks: {
        onLockAcquired: async () => {
          events.push('acquired');
        },
        onLockReleased: async () => {
          events.push('released');
        },
      },
    });

    await lock.acquire('h1', async () => 'ok');
    expect(events).toEqual(['acquired', 'released']);
  });

  it('calls onLockFailed on failure', async () => {
    const adapter = createMemoryAdapter();
    const events: string[] = [];
    const lock = createLock({
      adapter,
      ttlMs: 5_000,
      hooks: {
        onLockFailed: async (key, reason) => {
          events.push(`fail:${key}:${reason}`);
        },
      },
    });

    await adapter.set(
      'blocked',
      {
        key: 'blocked',
        status: 'IN_PROGRESS',
        ownerToken: 'other',
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
      60_000,
    );

    try {
      await lock.acquire('blocked', async () => 'x');
    } catch {}

    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toContain('blocked');
  });
});
