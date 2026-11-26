/**
 * Issuer of nonces for outgoing signed requests.
 * Contract: `next` returns `<unixSeconds>.<counter>`; successive values are strictly increasing when
 * compared as (seconds, counter).
 * Failure mode: never throws.
 * Ordering: stateful, use one clock per signing client.
 */
export interface NonceClock {
  next(): string;
}

const NONCE_PATTERN = /^(\d{1,12})\.(\d{1,9})$/;

/**
 * Create a monotonic nonce clock.
 * Contract: when the wall clock steps backwards the last issued second is kept and only the counter
 * advances, so nonces never repeat or go back.
 * Failure mode: never throws; `now` is expected to return milliseconds.
 * Ordering: single threaded; each call mutates the internal counter.
 */
export function createNonceClock(now: () => number = Date.now): NonceClock {
  let lastSecond = -1;
  let counter = 0;
  return {
    next: () => {
      const second = Math.floor(now() / 1000);
      if (second > lastSecond) {
        lastSecond = second;
        counter = 0;
      } else {
        counter += 1;
      }
      return `${lastSecond}.${counter}`;
    },
  };
}

/**
 * Read the unix second out of a nonce.
 * Contract: returns the seconds part of a well formed `<unixSeconds>.<counter>` nonce.
 * Failure mode: returns null for anything else, never throws.
 * Ordering: pure.
 */
export function nonceSeconds(nonce: string): number | null {
  const match = NONCE_PATTERN.exec(nonce);
  return match ? Number(match[1]) : null;
}

/**
 * Check a nonce time against the skew window.
 * Contract: true when `|nowSeconds - nonceSecondsValue| <= skewSeconds`; the bound is inclusive.
 * Failure mode: returns false for non finite input.
 * Ordering: pure.
 */
export function withinSkew(nonceSecondsValue: number, nowSeconds: number, skewSeconds: number): boolean {
  const distance = Math.abs(nowSeconds - nonceSecondsValue);
  return Number.isFinite(distance) && distance <= skewSeconds;
}
