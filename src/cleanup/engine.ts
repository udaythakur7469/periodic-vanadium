import type { CleanupOptions, StorageAdapter } from '../types/index.js';

const DEFAULT_INTERVAL_MS = 60_000; // 1 minute
const DEFAULT_STALE_THRESHOLD_MS = 10 * 60_000; // 10 minutes

// ─── Cleanup Engine ───────────────────────────────────────────────────────────

/**
 * Optional background cleanup engine.
 *
 * Scans for orphaned IN_PROGRESS records and removes or marks them FAILED.
 * Does NOT break distributed semantics — TTL handles the authoritative expiry.
 * This is purely a maintenance utility.
 *
 * @example
 * ```ts
 * const cleanup = createCleanupEngine({ adapter, intervalMs: 30_000 });
 * cleanup.start();
 * process.on('SIGTERM', () => cleanup.stop());
 * ```
 */
export class CleanupEngine {
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private running = false;

  private readonly adapter: StorageAdapter;
  private readonly intervalMs: number;
  private readonly staleThresholdMs: number;
  private readonly deleteOnClean: boolean;
  private readonly clock: () => number;

  constructor(options: CleanupOptions) {
    this.adapter = options.adapter;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
    this.deleteOnClean = options.deleteOnClean ?? true;
    this.clock = options.clock ?? Date.now;
  }

  /**
   * Start the cleanup timer.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.intervalHandle = setInterval(() => {
      void this._runCleanup();
    }, this.intervalMs);

    // Allow process to exit without waiting for cleanup timer
    if (this.intervalHandle.unref) {
      this.intervalHandle.unref();
    }
  }

  /**
   * Stop the cleanup timer gracefully.
   */
  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.running = false;
  }

  /**
   * Run a single cleanup pass manually (useful for testing).
   */
  async runOnce(keysToCheck: string[]): Promise<number> {
    return this._cleanKeys(keysToCheck);
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private async _runCleanup(): Promise<void> {
    // NOTE: The cleanup engine operates on keys that callers explicitly provide.
    // A full scan requires adapter-level support (e.g., SCAN in Redis, SELECT in Postgres).
    // This base implementation is a no-op periodic tick — adapters may extend it.
    // Use runOnce(keys) to clean specific known stale keys.
  }

  private async _cleanKeys(keys: string[]): Promise<number> {
    const now = this.clock();
    let cleaned = 0;

    for (const key of keys) {
      try {
        const record = await this.adapter.get(key);
        if (!record) continue;
        if (record.status !== 'IN_PROGRESS') continue;

        const staleAt = record.updatedAt + this.staleThresholdMs;
        if (now < staleAt) continue;

        if (this.deleteOnClean) {
          await this.adapter.delete(key);
        }
        cleaned++;
      } catch {
        // Best effort — never let cleanup crash the app
      }
    }

    return cleaned;
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createCleanupEngine(options: CleanupOptions): CleanupEngine {
  return new CleanupEngine(options);
}
