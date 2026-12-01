import type { WindowLimit } from './rules';

interface Window {
  start: number;
  current: number;
  previous: number;
}

/**
 * Sliding window counter: the current fixed window plus the previous one weighted by how much of
 * it still overlaps the sliding window. Memory is two integers per key.
 */
export class SlidingWindowCounter {
  private readonly windows = new Map<string, Window>();

  constructor(readonly windowMs: number) {
    if (!(windowMs > 0)) throw new RangeError('windowMs must be positive');
  }

  private roll(key: string, now: number): Window {
    const start = Math.floor(now / this.windowMs) * this.windowMs;
    let entry = this.windows.get(key);
    if (entry === undefined) {
      entry = { start, current: 0, previous: 0 };
      this.windows.set(key, entry);
    } else if (entry.start !== start) {
      entry.previous = start - entry.start === this.windowMs ? entry.current : 0;
      entry.current = 0;
      entry.start = start;
    }
    return entry;
  }

  /** Estimated number of events inside the window ending at `now`. */
  estimate(key: string, now: number): number {
    const entry = this.roll(key, now);
    const overlap = 1 - (now - entry.start) / this.windowMs;
    return entry.current + entry.previous * overlap;
  }

  /** Record one event and return the estimate including it. */
  hit(key: string, now: number): number {
    this.roll(key, now).current += 1;
    return this.estimate(key, now);
  }

  /** Milliseconds until the estimate for `key` falls below `limit`, at most one full window. */
  retryAfterMs(key: string, now: number, limit: number): number {
    const entry = this.roll(key, now);
    const windowEnd = entry.start + this.windowMs;
    if (entry.current >= limit || entry.previous === 0) return windowEnd - now;
    const neededOverlap = (limit - entry.current) / entry.previous;
    return Math.max(0, Math.ceil(entry.start + (1 - neededOverlap) * this.windowMs - now));
  }

  /** Drop keys that have been idle for two windows. */
  sweep(now: number): void {
    for (const [key, entry] of this.windows) {
      if (now - entry.start >= 2 * this.windowMs) this.windows.delete(key);
    }
  }

  get size(): number {
    return this.windows.size;
  }
}

/** Token bucket per key: `capacity` tokens, refilled continuously at `refillPerSecond`. */
export class TokenBucket {
  private readonly buckets = new Map<string, { tokens: number; updated: number }>();

  constructor(
    readonly capacity: number,
    readonly refillPerSecond: number,
  ) {
    if (!(capacity >= 1)) throw new RangeError('capacity must be at least 1');
    if (!(refillPerSecond > 0)) throw new RangeError('refillPerSecond must be positive');
  }

  private refill(key: string, now: number): { tokens: number; updated: number } {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = { tokens: this.capacity, updated: now };
      this.buckets.set(key, bucket);
      return bucket;
    }
    const elapsed = Math.max(0, now - bucket.updated);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + (elapsed / 1000) * this.refillPerSecond);
    bucket.updated = now;
    return bucket;
  }

  /** Take one token. Returns false, taking nothing, when the bucket is empty. */
  take(key: string, now: number): boolean {
    const bucket = this.refill(key, now);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  tokens(key: string, now: number): number {
    return this.refill(key, now).tokens;
  }

  /** Milliseconds until one token is available. */
  retryAfterMs(key: string, now: number): number {
    const missing = 1 - this.refill(key, now).tokens;
    return missing <= 0 ? 0 : Math.ceil((missing / this.refillPerSecond) * 1000);
  }

  /** Drop buckets that are full again; they are indistinguishable from new ones. */
  sweep(now: number): void {
    for (const key of [...this.buckets.keys()]) {
      if (this.refill(key, now).tokens >= this.capacity) this.buckets.delete(key);
    }
  }
}

export interface RateLimitSpec {
  /** Sliding window per client address. */
  readonly perClient: WindowLimit;
  /** Sliding window over the whole zone. */
  readonly perZone?: WindowLimit;
  /** Token bucket per client bounding short bursts inside the window. */
  readonly burst?: { readonly capacity: number; readonly refillPerSecond: number };
}

export type RateVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly scope: 'burst' | 'client' | 'zone'; readonly retryAfterMs: number };

/** Combines the zone window, the client window and the burst bucket for one zone. */
export class RateLimiter {
  private readonly clients: SlidingWindowCounter;
  private readonly zone: SlidingWindowCounter | null;
  private readonly bucket: TokenBucket | null;
  private checks = 0;

  constructor(readonly spec: RateLimitSpec) {
    this.clients = new SlidingWindowCounter(spec.perClient.windowMs);
    this.zone = spec.perZone === undefined ? null : new SlidingWindowCounter(spec.perZone.windowMs);
    this.bucket = spec.burst === undefined ? null : new TokenBucket(spec.burst.capacity, spec.burst.refillPerSecond);
  }

  check(client: string, now: number): RateVerdict {
    this.checks += 1;
    if (this.checks % 1024 === 0) {
      this.clients.sweep(now);
      this.bucket?.sweep(now);
    }
    if (this.zone !== null && this.spec.perZone !== undefined && this.zone.hit('zone', now) > this.spec.perZone.limit) {
      return { allowed: false, scope: 'zone', retryAfterMs: this.zone.retryAfterMs('zone', now, this.spec.perZone.limit) };
    }
    if (this.clients.hit(client, now) > this.spec.perClient.limit) {
      return { allowed: false, scope: 'client', retryAfterMs: this.clients.retryAfterMs(client, now, this.spec.perClient.limit) };
    }
    if (this.bucket !== null && !this.bucket.take(client, now)) {
      return { allowed: false, scope: 'burst', retryAfterMs: this.bucket.retryAfterMs(client, now) };
    }
    return { allowed: true };
  }
}

/** Keys banned until a deadline. Expired entries are removed when they are looked up. */
export class BanList {
  private readonly bans = new Map<string, number>();

  ban(key: string, ttlMs: number, now: number): void {
    if (!(ttlMs > 0)) throw new RangeError('ttlMs must be positive');
    this.bans.set(key, Math.max(this.bans.get(key) ?? 0, now + ttlMs));
  }

  unban(key: string): boolean {
    return this.bans.delete(key);
  }

  /** Milliseconds the ban still lasts, 0 when the key is not banned. */
  remainingMs(key: string, now: number): number {
    const until = this.bans.get(key);
    if (until === undefined) return 0;
    if (until <= now) {
      this.bans.delete(key);
      return 0;
    }
    return until - now;
  }

  isBanned(key: string, now: number): boolean {
    return this.remainingMs(key, now) > 0;
  }

  entries(now: number): Array<{ key: string; remainingMs: number }> {
    return [...this.bans.keys()].map((key) => ({ key, remainingMs: this.remainingMs(key, now) })).filter((entry) => entry.remainingMs > 0);
  }
}
