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
  ) {}

  consume(key: string, now = Date.now()): RateLimitDecision {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      this.prune(now);
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (bucket.count >= this.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    }

    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset(key?: string): void {
    if (key === undefined) this.buckets.clear();
    else this.buckets.delete(key);
  }

  private prune(now: number): void {
    if (this.buckets.size <= 5000) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}
