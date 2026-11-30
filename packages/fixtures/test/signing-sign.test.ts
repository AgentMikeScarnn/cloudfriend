import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNonceClock, nonceSeconds } from '@cloudfriend/fixtures';
import { canonicalString, sign } from '@cloudfriend/fixtures';

const SECRET = 'test-secret';
const NONCE = '1700000000.0';
const EXPECTED = '693f0bfeaa6e498bf506b90a450dcdd539eaece01cebab350da79e75503f4b25';

describe('sign', () => {
  it('signs METHOD, path and nonce with HMAC SHA256', () => {
    expect(canonicalString('get', '/users/1', NONCE)).toBe('GET\n/users/1\n1700000000.0');
    expect(sign(SECRET, 'GET', '/users/1', NONCE)).toBe(EXPECTED);
    expect(sign(SECRET, 'get', '/users/1', NONCE)).toBe(EXPECTED);
  });

  it('changes when any signed part or the secret changes', () => {
    const variants = [
      sign('other-secret', 'GET', '/users/1', NONCE),
      sign(SECRET, 'POST', '/users/1', NONCE),
      sign(SECRET, 'GET', '/users/2', NONCE),
      sign(SECRET, 'GET', '/users/1', '1700000000.1'),
    ];
    expect(variants.includes(EXPECTED)).toBe(false);
    expect(new Set(variants).size).toBe(4);
  });

  it('signs an empty path, and relies on the nonce format to keep the three parts unambiguous', () => {
    expect(sign(SECRET, 'GET', '', NONCE)).toMatch(/^[0-9a-f]{64}$/);
    // A line break could move between path and nonce without changing the signed string,
    // which is why verification only accepts nonces of the form <unixSeconds>.<counter>.
    expect(canonicalString('GET', '/a\nb', 'c')).toBe(canonicalString('GET', '/a', 'b\nc'));
    expect(nonceSeconds('b\nc')).toBeNull();
  });
});

describe('createNonceClock', () => {
  it('issues strictly increasing nonces within one second', () => {
    const clock = createNonceClock(() => 1_700_000_000_250);
    expect([clock.next(), clock.next(), clock.next()]).toEqual(['1700000000.0', '1700000000.1', '1700000000.2']);
  });

  it('stays monotonic when the wall clock steps backwards', () => {
    const times = [1_700_000_005_000, 1_700_000_001_000, 1_700_000_006_000];
    let index = 0;
    const clock = createNonceClock(() => times[Math.min(index++, times.length - 1)] ?? 0);
    expect([clock.next(), clock.next(), clock.next()]).toEqual(['1700000005.0', '1700000005.1', '1700000006.0']);
  });

  it('parses its own nonces and rejects malformed ones', () => {
    expect(nonceSeconds(NONCE)).toBe(1_700_000_000);
    expect(nonceSeconds('1700000000')).toBeNull();
    expect(nonceSeconds('abc.1')).toBeNull();
    expect(nonceSeconds('')).toBeNull();
  });
});
