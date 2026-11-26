/**
 * Source of uniform random numbers.
 * Contract: every call returns a value within [0, 1).
 * Failure mode: never throws.
 * Ordering: stateful; one instance must not be shared between requests that need reproducible draws.
 */
export type Prng = () => number;

/**
 * Hash a string to an unsigned 32 bit seed (FNV-1a over UTF-16 code units).
 * Contract: equal strings give equal seeds on every platform.
 * Failure mode: none, the empty string hashes to the offset basis.
 * Ordering: pure.
 */
export function hashSeed(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Create a deterministic PRNG (mulberry32) from a 32 bit seed.
 * Contract: the sequence depends only on `seed`.
 * Failure mode: none; non integer seeds are truncated to 32 bits.
 * Ordering: each call advances the internal state by one step.
 */
export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build the PRNG for one request from its seed header value.
 * Contract: a non empty header value gives a deterministic generator, so two requests with the same
 * value see the same latency and the same failure decision.
 * Failure mode: an absent or blank header falls back to `fallback`, which is not reproducible.
 * Ordering: call once per request and draw from the result in a fixed order.
 */
export function prngFromHeader(value: string | undefined, fallback: Prng = Math.random): Prng {
  if (value === undefined || value.trim() === '') return fallback;
  return createPrng(hashSeed(value.trim()));
}
