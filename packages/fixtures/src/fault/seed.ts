/**
 * Source of uniform random numbers.
 * Contract: every call returns a value within [0, 1).
 * Failure mode: never throws.
 * Ordering: stateful; one instance must not be shared between requests that need reproducible draws.
 */
export type Prng = () => number;

/**
 * Hash a string to an unsigned 32 bit seed (sdbm mixing over UTF-16 code units).
 * Contract: equal strings give equal seeds on every platform.
 * Failure mode: none, the empty string hashes to the FNV-1a offset basis.
 * Ordering: pure.
 */
export function hashSeed(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Advance a 32 bit state once and return the new state with a mixed output.
 * Contract: the returned state feeds the next call, the returned value seeds the generator state.
 * Failure mode: none.
 * Ordering: pure, the caller threads the state through.
 */
function mix32(state: number): [number, number] {
  const advanced = (state + 0x9e3779b9) >>> 0;
  let mixed = Math.imul(advanced ^ (advanced >>> 16), 0x21f0aaad) >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97) >>> 0;
  return [advanced, (mixed ^ (mixed >>> 15)) >>> 0];
}

/**
 * Create a deterministic PRNG (xoshiro128**) from a 32 bit seed.
 * Contract: the sequence depends only on `seed`; the state is expanded from it before the first draw.
 * Failure mode: none; non integer seeds are truncated to 32 bits.
 * Ordering: each call advances the state by one step.
 */
export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    const [advanced, value] = mix32(state);
    state = advanced;
    return value;
  };

  let a = next();
  let b = next() | 1;
  let c = next();
  let d = next();

  return () => {
    const rotated = Math.imul(b, 5) >>> 0;
    const result = Math.imul(((rotated << 7) | (rotated >>> 25)) >>> 0, 9) >>> 0;

    const shifted = (b << 9) >>> 0;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= shifted;
    d = ((d << 11) | (d >>> 21)) >>> 0;

    a >>>= 0;
    b >>>= 0;
    c >>>= 0;

    return result / 4294967296;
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
