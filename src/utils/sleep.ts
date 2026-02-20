/**
 * Non-blocking async sleep.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Add ±jitter to a base delay to prevent thundering herd.
 */
export function jitter(baseMs: number, factor = 0.2): number {
  const delta = baseMs * factor;
  return baseMs + (Math.random() * 2 - 1) * delta;
}

/**
 * Sleep with jitter applied.
 */
export function sleepWithJitter(baseMs: number, factor = 0.2): Promise<void> {
  return sleep(jitter(baseMs, factor));
}
