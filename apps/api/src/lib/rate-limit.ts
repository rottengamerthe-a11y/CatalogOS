/**
 * Small in-process fixed-window limiter used for invitation acceptance.
 *
 * The global @fastify/rate-limit instance is intentionally disabled in tests and is
 * shared by every route. Acceptance needs a stricter, token-scoped gate as well, so it
 * uses this limiter in addition to the route-level per-IP limit. It is process-local:
 * multiple API instances each enforce their own window. That is acceptable here because
 * scrypt verification is also bounded by the per-token window and the deployment uses a
 * single region; a shared store can replace this without changing callers.
 */
export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxEntries = 5_000,
  ) {}

  get size(): number {
    return this.buckets.size;
  }

  consume(key: string, now = Date.now()): RateLimitDecision {
    const existing = this.buckets.get(key);
    if (existing && existing.resetAt > now) {
      if (existing.count >= this.limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing) {
      this.buckets.delete(key);
    }

    if (this.buckets.size >= this.maxEntries) {
      this.pruneExpired(now);
    }

    if (this.buckets.size >= this.maxEntries) {
      return {
        allowed: false,
        retryAfterSeconds: this.earliestRetryAfterSeconds(now),
      };
    }

    this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset(key?: string): void {
    if (key === undefined) this.buckets.clear();
    else this.buckets.delete(key);
  }

  private pruneExpired(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  private earliestRetryAfterSeconds(now: number): number {
    let earliestReset = now + this.windowMs;
    for (const bucket of this.buckets.values()) {
      if (bucket.resetAt > now && bucket.resetAt < earliestReset) {
        earliestReset = bucket.resetAt;
      }
    }
    return Math.max(1, Math.ceil((earliestReset - now) / 1000));
  }
}
