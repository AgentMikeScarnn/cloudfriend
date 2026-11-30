import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sign } from '@cloudfriend/fixtures';
import {
  NonceFormatError,
  SignatureMismatchError,
  SignatureMissingError,
  SignatureSkewError,
  safeEqual,
  verify,
} from '@cloudfriend/fixtures';
import type { VerifyInput } from '@cloudfriend/fixtures';

const SECRET = 'test-secret';
const NONCE = '1700000000.0';
const NOW = 1_700_000_000;

function input(overrides: Partial<VerifyInput> = {}): VerifyInput {
  return {
    secret: SECRET,
    method: 'POST',
    path: '/orders',
    nonce: NONCE,
    signature: sign(SECRET, 'POST', '/orders', NONCE),
    nowSeconds: NOW,
    skewSeconds: 30,
    ...overrides,
  };
}

describe('verify', () => {
  it('accepts a correctly signed request inside the window', () => {
    expect(() => verify(input())).not.toThrow();
    expect(() => verify(input({ signature: sign(SECRET, 'POST', '/orders', NONCE).toUpperCase() }))).not.toThrow();
  });

  it('rejects tampering, missing headers and malformed nonces with distinct codes', () => {
    expect(() => verify(input({ path: '/orders/1' }))).toThrow(SignatureMismatchError);
    expect(() => verify(input({ secret: 'other' }))).toThrow(SignatureMismatchError);
    expect(() => verify(input({ signature: undefined }))).toThrow(SignatureMissingError);
    expect(() => verify(input({ nonce: '' }))).toThrow(SignatureMissingError);
    expect(() => verify(input({ nonce: 'yesterday' }))).toThrow(NonceFormatError);
    try {
      verify(input({ signature: 'deadbeef' }));
    } catch (error: unknown) {
      expect(error instanceof SignatureMismatchError ? error.code : '').toBe('SIGNATURE_MISMATCH');
    }
  });

  it('enforces the skew window in seconds, inclusive at the edge', () => {
    expect(() => verify(input({ nowSeconds: NOW + 30 }))).not.toThrow();
    expect(() => verify(input({ nowSeconds: NOW - 30 }))).not.toThrow();
    expect(() => verify(input({ nowSeconds: NOW + 31 }))).toThrow(SignatureSkewError);
    expect(() => verify(input({ nowSeconds: NOW - 31 }))).toThrow(SignatureSkewError);
    expect(() => verify(input({ skewSeconds: 0, nowSeconds: NOW + 1 }))).toThrow(SignatureSkewError);
  });

  it('reports a bad signature before the skew, so time is not leaked to unsigned callers', () => {
    expect(() => verify(input({ signature: 'deadbeef', nowSeconds: NOW + 9999 }))).toThrow(SignatureMismatchError);
  });
});

describe('safeEqual', () => {
  it('compares equal and unequal strings of any length without throwing', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
  });
});
