/**
 * @periodic/vanadium — Idempotency Engine Test Suite
 * Target coverage: >= 90%
 */

import { createIdempotency } from '../src/idempotency/engine.js';
import { createMemoryAdapter } from '../src/adapters/memory/index.js';
import type { StorageAdapter, StoredRecord } from '../src/types/index.js';

// ─── Test Clock ───────────────────────────────────────────────────────────────

function makeClock(startMs = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

// ─── Suite: Basic Idempotency ─────────────────────────────────────────────────

describe('IdempotencyEngine — basic execution', () => {
  it('executes function once and returns result', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    let calls = 0;
    const result = await idempotency.execute('k1', async () => {
      calls++;
      return 'hello';
    });
    expect(result).toBe('hello');
    expect(calls).toBe(1);
  });

  it('returns cached result on duplicate call', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    let calls = 0;
    await idempotency.execute('k1', async () => {
      calls++;
      return 42;
    });
    const result = await idempotency.execute('k1', async () => {
      calls++;
      return 99;
    });
    expect(result).toBe(42);
    expect(calls).toBe(1);
  });

  it('different keys execute independently', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    const a = await idempotency.execute('a', async () => 'A');
    const b = await idempotency.execute('b', async () => 'B');
    expect(a).toBe('A');
    expect(b).toBe('B');
  });

  it('works with generic types', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    const result = await idempotency.execute<{ id: number; name: string }>('typed', async () => ({
      id: 1,
      name: 'vanadium',
    }));
    expect(result.id).toBe(1);
    expect(result.name).toBe('vanadium');
  });
});

// ─── Suite: Duplicate Prevention ─────────────────────────────────────────────

describe('IdempotencyEngine — duplicate prevention', () => {
  it('prevents duplicate execution under concurrent calls', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 60_000, inProgressExpiryMs: 30_000 });
    let executions = 0;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        idempotency.execute('concurrent', async () => {
          executions++;
          return 'done';
        }),
      ),
    );

    expect(executions).toBe(1);
    expect(results.every((r) => r === 'done')).toBe(true);
  });

  it('calls onDuplicate hook on duplicate', async () => {
    const adapter = createMemoryAdapter();
    let duplicateCalled = false;
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 10_000,
      onDuplicate: () => {
        duplicateCalled = true;
      },
    });

    await idempotency.execute('k1', async () => 'value');
    await idempotency.execute('k1', async () => 'value');
    expect(duplicateCalled).toBe(true);
  });

  it('tracks duplicate count in metrics', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    await idempotency.execute('dup', async () => 'x');
    await idempotency.execute('dup', async () => 'x');
    await idempotency.execute('dup', async () => 'x');
    const m = idempotency.getMetrics();
    expect(m.totalExecutions).toBe(1);
    expect(m.totalDuplicates).toBe(2);
  });
});

// ─── Suite: Payload Hashing ───────────────────────────────────────────────────

describe('IdempotencyEngine — payload hash protection', () => {
  it('accepts same payload on duplicate', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000, hashPayload: true });
    const payload = { amount: 100, currency: 'USD' };
    await idempotency.execute('p1', async () => 'charged', payload);
    const result = await idempotency.execute('p1', async () => 'charged again', payload);
    expect(result).toBe('charged');
  });

  it('throws PAYLOAD_MISMATCH for same key, different payload', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000, hashPayload: true });

    await idempotency.execute('p1', async () => 'ok', { amount: 100 });

    await expect(
      idempotency.execute('p1', async () => 'ok', { amount: 999 }),
    ).rejects.toMatchObject({ type: 'PAYLOAD_MISMATCH' });
  });

  it('tracks payload mismatches in metrics', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000, hashPayload: true });
    await idempotency.execute('p2', async () => 'ok', { x: 1 });
    try {
      await idempotency.execute('p2', async () => 'ok', { x: 2 });
    } catch {}
    expect(idempotency.getMetrics().totalPayloadMismatches).toBe(1);
  });
});

// ─── Suite: TTL & Expiry ──────────────────────────────────────────────────────

describe('IdempotencyEngine — TTL expiration', () => {
  it('re-executes after TTL expires', async () => {
    const clock = makeClock();
    const adapter = createMemoryAdapter({ clock: clock.now });
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 1_000,
      inProgressExpiryMs: 500,
      clock: clock.now,
    });

    let calls = 0;
    await idempotency.execute('ttl', async () => {
      calls++;
      return 'v1';
    });
    expect(calls).toBe(1);

    // Advance past TTL
    clock.advance(2_000);

    await idempotency.execute('ttl', async () => {
      calls++;
      return 'v2';
    });
    expect(calls).toBe(2);
  });
});

// ─── Suite: Failure Handling ──────────────────────────────────────────────────

describe('IdempotencyEngine — failure semantics', () => {
  it('re-throws function errors', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    await expect(
      idempotency.execute('err', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('cleans up record on failure when cacheFailures=false', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000, cacheFailures: false });

    try {
      await idempotency.execute('fail', async () => {
        throw new Error('x');
      });
    } catch {}

    // Should be deletable — re-execution should work
    let calls = 0;
    const result = await idempotency.execute('fail', async () => {
      calls++;
      return 'recovered';
    });
    expect(result).toBe('recovered');
    expect(calls).toBe(1);
  });

  it('caches failure when cacheFailures=true', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000, cacheFailures: true });

    try {
      await idempotency.execute('cf', async () => {
        throw new Error('fail');
      });
    } catch {}

    await expect(idempotency.execute('cf', async () => 'should not run')).rejects.toMatchObject({
      name: 'VanadiumError',
    });
  });
});

// ─── Suite: Key Validation ────────────────────────────────────────────────────

describe('IdempotencyEngine — key validation', () => {
  it('rejects empty key', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    await expect(idempotency.execute('', async () => 'x')).rejects.toMatchObject({
      name: 'VanadiumError',
    });
  });

  it('rejects key exceeding max length', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    const longKey = 'a'.repeat(600);
    await expect(idempotency.execute(longKey, async () => 'x')).rejects.toMatchObject({
      name: 'VanadiumError',
    });
  });
});

// ─── Suite: Metrics ───────────────────────────────────────────────────────────

describe('IdempotencyEngine — metrics', () => {
  it('tracks total executions', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    await idempotency.execute('a', async () => 1);
    await idempotency.execute('b', async () => 2);
    expect(idempotency.getMetrics().totalExecutions).toBe(2);
  });

  it('resets metrics', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    await idempotency.execute('x', async () => 'y');
    idempotency.resetMetrics();
    expect(idempotency.getMetrics().totalExecutions).toBe(0);
  });

  it('returns immutable snapshot of metrics', () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 10_000 });
    const m1 = idempotency.getMetrics();
    const m2 = idempotency.getMetrics();
    expect(m1).not.toBe(m2); // different references
    expect(m1).toEqual(m2); // same values
  });
});

// ─── Suite: Lifecycle Hooks ───────────────────────────────────────────────────

describe('IdempotencyEngine — lifecycle hooks', () => {
  it('calls onBeforeExecute and onAfterExecute', async () => {
    const adapter = createMemoryAdapter();
    const events: string[] = [];
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 10_000,
      hooks: {
        onBeforeExecute: async () => {
          events.push('before');
        },
        onAfterExecute: async () => {
          events.push('after');
        },
      },
    });

    await idempotency.execute('h1', async () => 'ok');
    expect(events).toEqual(['before', 'after']);
  });

  it('calls onDuplicateHit on duplicate', async () => {
    const adapter = createMemoryAdapter();
    const events: string[] = [];
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 10_000,
      hooks: {
        onDuplicateHit: async () => {
          events.push('dup');
        },
      },
    });

    await idempotency.execute('h2', async () => 'x');
    await idempotency.execute('h2', async () => 'x');
    expect(events).toContain('dup');
  });

  it('does not propagate hook errors', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 10_000,
      hooks: {
        onBeforeExecute: async () => {
          throw new Error('hook error');
        },
      },
    });

    // Should still execute without crashing
    const result = await idempotency.execute('safe', async () => 'ok');
    expect(result).toBe('ok');
  });
});

// ─── Suite: Storage Adapter Errors ───────────────────────────────────────────

describe('IdempotencyEngine — storage error handling', () => {
  it('wraps storage errors in VanadiumError(STORAGE_ERROR)', async () => {
    const brokenAdapter: StorageAdapter = {
      name: 'broken',
      get: async () => {
        throw new Error('DB down');
      },
      set: async () => {
        throw new Error('DB down');
      },
      delete: async () => {
        throw new Error('DB down');
      },
    };
    const idempotency = createIdempotency({ adapter: brokenAdapter, ttlMs: 10_000 });
    await expect(idempotency.execute('k', async () => 'x')).rejects.toMatchObject({
      type: 'STORAGE_ERROR',
      adapterName: 'broken',
    });
  });
});

// ─── Suite: Crash Recovery ────────────────────────────────────────────────────

describe('IdempotencyEngine — crash recovery (IN_PROGRESS expiry)', () => {
  it('takes over expired IN_PROGRESS record', async () => {
    const clock = makeClock();
    const adapter = createMemoryAdapter({ clock: clock.now });
    const inProgressExpiryMs = 1_000;
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 60_000,
      inProgressExpiryMs,
      clock: clock.now,
    });

    // Simulate a crashed execution: manually write an IN_PROGRESS record
    const fakeRecord: StoredRecord = {
      key: 'crash',
      status: 'IN_PROGRESS',
      ownerToken: 'dead-owner',
      attempts: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
      expiresAt: clock.now() + inProgressExpiryMs,
    };
    await adapter.set('crash', fakeRecord, inProgressExpiryMs);

    // Advance past expiry
    clock.advance(2_000);

    let calls = 0;
    const result = await idempotency.execute('crash', async () => {
      calls++;
      return 'recovered';
    });

    expect(result).toBe('recovered');
    expect(calls).toBe(1);
    expect(idempotency.getMetrics().totalTakeovers).toBe(1);
  });

  it('rejects execution when IN_PROGRESS is NOT expired', async () => {
    const clock = makeClock();
    const adapter = createMemoryAdapter({ clock: clock.now });
    const idempotency = createIdempotency({
      adapter,
      ttlMs: 60_000,
      inProgressExpiryMs: 60_000,
      clock: clock.now,
    });

    const fakeRecord: StoredRecord = {
      key: 'live',
      status: 'IN_PROGRESS',
      ownerToken: 'live-owner',
      attempts: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
      expiresAt: clock.now() + 60_000,
    };
    await adapter.set('live', fakeRecord, 60_000);

    await expect(idempotency.execute('live', async () => 'x')).rejects.toMatchObject({
      type: 'IN_PROGRESS',
    });
  });
});

// ─── Suite: 100 Concurrent Attempts ──────────────────────────────────────────

describe('IdempotencyEngine — 100 concurrent attempts, only one executes', () => {
  it('exactly one execution out of 100 concurrent calls', async () => {
    const adapter = createMemoryAdapter();
    const idempotency = createIdempotency({ adapter, ttlMs: 60_000, inProgressExpiryMs: 30_000 });
    let executions = 0;

    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) =>
        idempotency.execute('stress', async () => {
          executions++;
          return `result-${i}`;
        }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(executions).toBe(1);
    // All fulfilled results should be identical
    const values = fulfilled.map((r) => (r as PromiseFulfilledResult<string>).value);
    expect(new Set(values).size).toBe(1);
  });
});
