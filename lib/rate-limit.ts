// Lightweight in-memory sliding-window rate limiter for proxy Route Handlers.
// Zero external dependencies; bounds map size to prevent unbounded memory growth.

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

const MAX_BUCKETS = 2048;
const buckets = new Map<string, number[]>();

export function checkRateLimit(
  key: string,
  options: { limit: number; windowMs: number; nowMs?: number },
): RateLimitResult {
  const now = options.nowMs ?? Date.now();
  const cutoff = now - options.windowMs;
  const existing = buckets.get(key) ?? [];
  const active = existing.filter((ts) => ts > cutoff);

  if (active.length >= options.limit) {
    const oldest = active[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
    buckets.set(key, active);
    return { allowed: false, retryAfterSeconds };
  }

  active.push(now);
  if (!buckets.has(key) && buckets.size >= MAX_BUCKETS) {
    // Evict stale or oldest entries when approaching the memory cap.
    for (const [bucketKey, timestamps] of buckets) {
      if (!timestamps.length || timestamps[timestamps.length - 1] <= cutoff) {
        buckets.delete(bucketKey);
      }
      if (buckets.size < MAX_BUCKETS) break;
    }
    if (buckets.size >= MAX_BUCKETS) {
      const firstKey = buckets.keys().next().value;
      if (firstKey !== undefined) buckets.delete(firstKey);
    }
  }
  buckets.set(key, active);
  return { allowed: true, retryAfterSeconds: 0 };
}

export function clearRateLimitBuckets(): void {
  buckets.clear();
}
