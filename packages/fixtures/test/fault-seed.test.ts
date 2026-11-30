import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrng, hashSeed, prngFromHeader } from '@cloudfriend/fixtures';

const SEED_VALUE = 'run-42';

function take(count: number, next: () => number): number[] {
  return Array.from({ length: count }, () => next());
}

describe('seed', () => {
  it('produces the same sequence for the same header value', () => {
    const first = take(8, prngFromHeader(SEED_VALUE));
    const second = take(8, prngFromHeader(SEED_VALUE));
    expect(first).toEqual(second);
    expect(first.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(new Set(first).size).toBe(8);
  });

  it('falls back to the supplied generator when the header is absent or blank', () => {
    const fallback = (): number => 0.25;
    expect(prngFromHeader(undefined, fallback)()).toBe(0.25);
    expect(prngFromHeader('   ', fallback)()).toBe(0.25);
  });

  it('pins the hash and separates neighbouring seeds', () => {
    expect(hashSeed('')).toBe(0x811c9dc5);
    expect(hashSeed('abc')).toBe(0x1a47e90b);
    expect(take(4, createPrng(1))).not.toEqual(take(4, createPrng(2)));
    expect(take(4, prngFromHeader(' run-42 '))).toEqual(take(4, prngFromHeader(SEED_VALUE)));
  });
});
