/**
 * Local concurrency guard — prevents redundant concurrent calls to the
 * distributed adapter for the same key within a single process.
 *
 * This is a performance optimization ONLY. It does NOT replace the
 * distributed guarantee provided by the storage adapter.
 */
export class ConcurrencyGuard {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  /**
   * If a promise for this key is already in-flight, return it.
   * Otherwise, register the new promise and clean up when it settles.
   */
  wrap<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) {
      return existing as Promise<T>;
    }

    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Check if a key is currently in-flight locally.
   */
  isInFlight(key: string): boolean {
    return this.inFlight.has(key);
  }

  /**
   * Return the number of keys currently tracked.
   */
  size(): number {
    return this.inFlight.size;
  }

  /**
   * Clear all tracked keys (for testing / cleanup).
   */
  clear(): void {
    this.inFlight.clear();
  }
}
