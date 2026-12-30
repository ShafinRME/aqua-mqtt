/** Allows a number of attempts per time window, for each key. */
export class WindowLimiter {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly windowMs: number) {}

  /** Counts the attempt first, so parallel attempts are counted too. */
  allow(key: string, max: number): boolean {
    const now = Date.now();
    if (this.attempts.size > 10_000) {
      for (const [k, entry] of this.attempts) if (entry.resetAt <= now) this.attempts.delete(k);
    }
    let entry = this.attempts.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.attempts.set(key, entry);
    }
    return ++entry.count <= max;
  }

  forget(key: string): void {
    this.attempts.delete(key);
  }
}

/**
 * Limits the average rate for each key but allows a large burst.
 * A device that was offline may send its stored readings quickly; a device
 * that never stops flooding is cut down to the average rate.
 */
export class BurstLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly burst: number, private readonly perSecond: number, private readonly now = Date.now) {}

  take(key: string): boolean {
    const now = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    bucket.tokens = Math.min(this.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
  }
}
