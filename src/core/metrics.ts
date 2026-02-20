import type { VanadiumMetrics } from '../types/index.js';

// ─── Metrics Store ────────────────────────────────────────────────────────────

/**
 * Mutable metrics container. One instance per engine.
 * Never uses global state.
 */
export class MetricsStore {
  private data: VanadiumMetrics = {
    totalExecutions: 0,
    totalDuplicates: 0,
    totalLocksAcquired: 0,
    totalLockFailures: 0,
    totalPayloadMismatches: 0,
    inProgressCount: 0,
    totalTakeovers: 0,
    totalStorageErrors: 0,
    totalFailuresCached: 0,
  };

  increment(key: keyof VanadiumMetrics, amount = 1): void {
    this.data[key] += amount;
  }

  decrement(key: keyof VanadiumMetrics, amount = 1): void {
    this.data[key] = Math.max(0, this.data[key] - amount);
  }

  get(): Readonly<VanadiumMetrics> {
    return { ...this.data };
  }

  reset(): void {
    for (const key of Object.keys(this.data) as (keyof VanadiumMetrics)[]) {
      this.data[key] = 0;
    }
  }
}
