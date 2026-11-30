import { createHmac } from 'crypto';

/**
 * Header carrying the hex signature.
 * Contract: lower case.
 * Failure mode: none.
 * Ordering: constant.
 */
export const SIGNATURE_HEADER = 'x-cloudfriend-signature';

/**
 * Header carrying the nonce.
 * Contract: lower case.
 * Failure mode: none.
 * Ordering: constant.
 */
export const NONCE_HEADER = 'x-cloudfriend-nonce';

/**
 * Build the string that is signed: `METHOD \n path \n nonce` without the spaces.
 * Contract: the method is upper cased; `path` is used verbatim and excludes the query string.
 * Failure mode: none.
 * Ordering: pure.
 */
export function canonicalString(method: string, path: string, nonce: string): string {
  return `${method.toUpperCase()}\n${path}\n${nonce}`;
}

/**
 * Sign a request with HMAC SHA256.
 * Contract: returns 64 lower case hex characters over `canonicalString(method, path, nonce)`.
 * Failure mode: never throws for string input; an empty secret still produces a signature.
 * Ordering: pure.
 */
export function sign(secret: string, method: string, path: string, nonce: string): string {
  return createHmac('sha256', secret).update(canonicalString(method, path, nonce), 'utf8').digest('hex');
}
