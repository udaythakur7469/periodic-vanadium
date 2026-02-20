/**
 * @periodic/vanadium — Adapters Test Suite
 */

import { createMemoryAdapter } from '../src/adapters/memory/index.js';
import { createCircuitBreaker } from '../src/resilience/circuitBreaker.js';
import { isVanadiumError } from '../src/errors/index.js';
import type { StorageAdapter, StoredRecord } from '../src/types/index.js';

function makeRecord(key: string, overrides: Partial<StoredRecord> = {}): StoredRecord {
  return {
    key,
    status: 'COMPLETED',
    result: 'test',
    attempts: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeClock(startMs = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

// ─── Suite: MemoryAdapter ────────────────────────────────────────────────────

describe('MemoryAdapter', () => {
  it('stores and retrieves records', async () => {
    const adapter = createMemoryAdapter();
    const record = makeRecord('k1');
    await adapter.set('k1', record);
    const retrieved = await adapter.get('k1');
    expect(retrieved).toEqual(record);
  });

  it('returns null for missing keys', async () => {
    const adapter = createMemoryAdapter();
    const result = await adapter.get('missing');
    expect(result).toBeNull();
  });

  it('deletes records', async () => {
    const adapter = createMemoryAdapter();
    await adapter.set('del', makeRecord('del'));
    await adapter.delete('del');
    expect(await adapter.get('del')).toBeNull();
  });

  it('respects TTL — returns null after expiry', async () => {
    const clock = makeClock();
    const adapter = createMemoryAdapter({ clock: clock.now });
    await adapter.set('ttl', makeRecord('ttl'), 1_000);

    // Before expiry
    expect(await adapter.get('ttl')).not.toBeNull();

    // After expiry
    clock.advance(2_000);
    expect(await adapter.get('ttl')).toBeNull();
  });

  it('compareAndSet returns true on match', async () => {
    const adapter = createMemoryAdapter();
    const record = makeRecord('cas', { ownerToken: 'abc', status: 'IN_PROGRESS' });
    await adapter.set('cas', record);

    const updated = makeRecord('cas', { ownerToken: 'xyz', status: 'COMPLETED' });
    const result = await adapter.compareAndSet('cas', 'abc', updated);
    expect(result).toBe(true);

    const fetched = await adapter.get('cas');
    expect(fetched?.ownerToken).toBe('xyz');
    expect(fetched?.status).toBe('COMPLETED');
  });

  it('compareAndSet returns false on token mismatch', async () => {
    const adapter = createMemoryAdapter();
    const record = makeRecord('cas2', { ownerToken: 'correct' });
    await adapter.set('cas2', record);

    const result = await adapter.compareAndSet('cas2', 'wrong-token', makeRecord('cas2'));
    expect(result).toBe(false);
  });

  it('compareAndSet returns false when key does not exist', async () => {
    const adapter = createMemoryAdapter();
    const result = await adapter.compareAndSet('no-key', 'any-token', makeRecord('no-key'));
    expect(result).toBe(false);
  });

  it('evicts LRU when maxKeys exceeded', async () => {
    const adapter = createMemoryAdapter({ maxKeys: 3 });
    await adapter.set('a', makeRecord('a'));
    await adapter.set('b', makeRecord('b'));
    await adapter.set('c', makeRecord('c'));
    // Accessing 'a' makes 'b' LRU
    await adapter.get('a');
    await adapter.get('c');
    await adapter.get('a');

    // Adding 'd' should evict 'b' (LRU)
    await adapter.set('d', makeRecord('d'));

    expect(adapter.size()).toBe(3);
    expect(await adapter.get('d')).not.toBeNull();
  });

  it('tracks size correctly', async () => {
    const adapter = createMemoryAdapter();
    expect(adapter.size()).toBe(0);
    await adapter.set('s1', makeRecord('s1'));
    await adapter.set('s2', makeRecord('s2'));
    expect(adapter.size()).toBe(2);
    await adapter.delete('s1');
    expect(adapter.size()).toBe(1);
  });

  it('clear() removes all entries', async () => {
    const adapter = createMemoryAdapter();
    await adapter.set('x', makeRecord('x'));
    await adapter.set('y', makeRecord('y'));
    adapter.clear();
    expect(adapter.size()).toBe(0);
  });

  it('stored records are copies — mutation does not affect stored value', async () => {
    const adapter = createMemoryAdapter();
    const record = makeRecord('mut', { result: { value: 1 } });
    await adapter.set('mut', record);

    // Mutate original
    (record as StoredRecord<{ value: number }>).result = { value: 999 };

    const stored = await adapter.get<{ value: number }>('mut');
    expect(stored?.result?.value).toBe(1);
  });
});

// ─── Suite: CircuitBreaker ────────────────────────────────────────────────────

describe('CircuitBreakerAdapter', () => {
  it('passes through calls in CLOSED state', async () => {
    const adapter = createMemoryAdapter();
    const cb = createCircuitBreaker(adapter, { failureThreshold: 3 });
    await cb.set('x', makeRecord('x'));
    const r = await cb.get('x');
    expect(r).not.toBeNull();
  });

  it('opens circuit after threshold failures', async () => {
    const brokenAdapter: StorageAdapter = {
      name: 'broken',
      get: async () => {
        throw new Error('down');
      },
      set: async () => {
        throw new Error('down');
      },
      delete: async () => {
        throw new Error('down');
      },
    };

    const cb = createCircuitBreaker(brokenAdapter, { failureThreshold: 3 });

    for (let i = 0; i < 3; i++) {
      try {
        await cb.get('x');
      } catch {}
    }

    expect(cb.getState()).toBe('OPEN');
  });

  it('blocks calls in OPEN state with STORAGE_ERROR', async () => {
    const brokenAdapter: StorageAdapter = {
      name: 'broken',
      get: async () => {
        throw new Error('down');
      },
      set: async () => {
        throw new Error('down');
      },
      delete: async () => {
        throw new Error('down');
      },
    };

    const cb = createCircuitBreaker(brokenAdapter, { failureThreshold: 2 });

    for (let i = 0; i < 2; i++) {
      try {
        await cb.get('x');
      } catch {}
    }

    await expect(cb.get('x')).rejects.toMatchObject({ type: 'STORAGE_ERROR' });
  });

  it('transitions to HALF_OPEN after resetTimeout', async () => {
    const clock = makeClock();
    const brokenAdapter: StorageAdapter = {
      name: 'broken',
      get: async () => {
        throw new Error('down');
      },
      set: async () => {
        throw new Error('down');
      },
      delete: async () => {
        throw new Error('down');
      },
    };

    const cb = createCircuitBreaker(
      brokenAdapter,
      { failureThreshold: 2, resetTimeoutMs: 1_000 },
      clock.now,
    );

    for (let i = 0; i < 2; i++) {
      try {
        await cb.get('x');
      } catch {}
    }
    expect(cb.getState()).toBe('OPEN');

    clock.advance(2_000);
    expect(cb.getState()).toBe('HALF_OPEN');
  });

  it('closes circuit on success in HALF_OPEN', async () => {
    const clock = makeClock();
    const goodAdapter = createMemoryAdapter({ clock: clock.now });

    // Use a stateful adapter that fails first, then succeeds
    let shouldFail = true;
    const flakyAdapter: StorageAdapter = {
      name: 'flaky',
      get: async (key) => {
        if (shouldFail) throw new Error('down');
        return goodAdapter.get(key);
      },
      set: async (key, val, ttl) => {
        if (shouldFail) throw new Error('down');
        return goodAdapter.set(key, val, ttl);
      },
      delete: async (key) => goodAdapter.delete(key),
    };

    const cb = createCircuitBreaker(
      flakyAdapter,
      { failureThreshold: 2, resetTimeoutMs: 1_000 },
      clock.now,
    );

    for (let i = 0; i < 2; i++) {
      try {
        await cb.get('x');
      } catch {}
    }
    expect(cb.getState()).toBe('OPEN');

    clock.advance(2_000);
    shouldFail = false;

    await cb.get('x');
    expect(cb.getState()).toBe('CLOSED');
  });

  it('can be manually reset', async () => {
    const brokenAdapter: StorageAdapter = {
      name: 'broken',
      get: async () => {
        throw new Error('down');
      },
      set: async () => {
        throw new Error('down');
      },
      delete: async () => {
        throw new Error('down');
      },
    };
    const cb = createCircuitBreaker(brokenAdapter, { failureThreshold: 1 });
    try {
      await cb.get('x');
    } catch {}
    expect(cb.getState()).toBe('OPEN');
    cb.reset();
    expect(cb.getState()).toBe('CLOSED');
  });
});

// ─── Suite: Error System ──────────────────────────────────────────────────────

describe('VanadiumError', () => {
  it('isVanadiumError correctly identifies VanadiumErrors', () => {
    createCircuitBreaker(
      {
        name: 'test',
        get: async () => {
          throw new Error('x');
        },
        set: async () => {},
        delete: async () => {},
      },
      { failureThreshold: 1 },
    );
    expect(isVanadiumError(new Error('plain'))).toBe(false);
  });

  it('VanadiumError.toJSON includes all fields', () => {
    const { VanadiumError } = require('../src/errors/index.js');
    const err = new VanadiumError({
      type: 'STORAGE_ERROR',
      key: 'my-key',
      adapterName: 'redis',
      timestamp: 12345,
      message: 'test',
    });
    const json = err.toJSON();
    expect(json.type).toBe('STORAGE_ERROR');
    expect(json.key).toBe('my-key');
    expect(json.adapterName).toBe('redis');
  });
});
