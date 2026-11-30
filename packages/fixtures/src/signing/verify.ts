import { createHash, timingSafeEqual } from 'crypto';
import { OriginError } from '../fixtures/errors';
import { nonceSeconds, withinSkew } from './clock';
import { sign } from './sign';

/**
 * Raised when the signature or nonce header is absent.
 * Contract: `header` names what was missing.
 * Failure mode: carries code `SIGNATURE_MISSING`.
 * Ordering: first check performed by `verify`.
 */
export class SignatureMissingError extends OriginError {
  readonly header: string;

  constructor(header: string) {
    super('SIGNATURE_MISSING', `missing ${header}`);
    this.header = header;
  }
}

/**
 * Raised when the nonce is not `<unixSeconds>.<counter>`.
 * Contract: the message does not echo the nonce.
 * Failure mode: carries code `NONCE_MALFORMED`.
 * Ordering: checked after presence, before the signature comparison.
 */
export class NonceFormatError extends OriginError {
  constructor() {
    super('NONCE_MALFORMED', 'nonce must look like <unixSeconds>.<counter>');
  }
}

/**
 * Raised when the signature does not match.
 * Contract: carries no detail about the expected value.
 * Failure mode: carries code `SIGNATURE_MISMATCH`.
 * Ordering: checked before the skew window, so an unsigned caller learns nothing about server time.
 */
export class SignatureMismatchError extends OriginError {
  constructor() {
    super('SIGNATURE_MISMATCH', 'signature does not match');
  }
}

/**
 * Raised when a correctly signed nonce lies outside the skew window.
 * Contract: `skewSeconds` is the accepted window.
 * Failure mode: carries code `SIGNATURE_SKEW`.
 * Ordering: last check performed by `verify`.
 */
export class SignatureSkewError extends OriginError {
  readonly skewSeconds: number;

  constructor(skewSeconds: number) {
    super('SIGNATURE_SKEW', `nonce is outside the ${skewSeconds} s skew window`);
    this.skewSeconds = skewSeconds;
  }
}

/**
 * Input of `verify`.
 * Contract: `nonce` and `signature` are the raw header values, `nowSeconds` the verifier clock.
 * Failure mode: none, absent headers are reported by `verify`.
 * Ordering: plain data.
 */
export interface VerifyInput {
  readonly secret: string;
  readonly method: string;
  readonly path: string;
  readonly nonce: string | undefined;
  readonly signature: string | undefined;
  readonly nowSeconds: number;
  readonly skewSeconds: number;
}

/**
 * Compare two strings in constant time.
 * Contract: both inputs are hashed first, so neither length nor content leaks through timing.
 * Failure mode: never throws.
 * Ordering: pure.
 */
export function safeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Verify a signed request.
 * Contract: returns normally only when both headers are present, the nonce is well formed, the
 * signature matches `sign(secret, method, path, nonce)` and the nonce is within the skew window.
 * Failure mode: throws `SignatureMissingError`, `NonceFormatError`, `SignatureMismatchError` or
 * `SignatureSkewError`, in that check order.
 * Ordering: pure; nonce reuse inside the window is not tracked.
 */
export function verify(input: VerifyInput): void {
  if (input.signature === undefined || input.signature === '') throw new SignatureMissingError('signature');
  if (input.nonce === undefined || input.nonce === '') throw new SignatureMissingError('nonce');
  const seconds = nonceSeconds(input.nonce);
  if (seconds === null) throw new NonceFormatError();
  const expected = sign(input.secret, input.method, input.path, input.nonce);
  if (!safeEqual(expected, input.signature.trim().toLowerCase())) throw new SignatureMismatchError();
  if (!withinSkew(seconds, input.nowSeconds, input.skewSeconds)) throw new SignatureSkewError(input.skewSeconds);
}
