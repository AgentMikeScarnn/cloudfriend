import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const TIMESTAMP_HEADER = 'x-cloudfriend-timestamp';
export const NONCE_HEADER = 'x-cloudfriend-nonce';
export const SIGNATURE_HEADER = 'x-cloudfriend-signature';
export const MAX_SKEW_SECONDS = 60;

export interface SignableRequest {
  readonly method: string;
  /** Path including the query string, exactly as sent. */
  readonly path: string;
  readonly body?: string | Uint8Array;
}

export type SignatureFailure = 'missing' | 'malformed' | 'skew' | 'mismatch' | 'replay';

/** The string covered by the signature: method, path, timestamp, nonce and the body digest. */
export function canonicalRequest(request: SignableRequest, timestamp: string, nonce: string): string {
  const digest = createHash('sha256').update(request.body ?? '').digest('hex');
  return [request.method.toUpperCase(), request.path, timestamp, nonce, digest].join('\n');
}

/** Produce the three headers that authenticate a request. Every call uses a fresh nonce. */
export function signRequest(secret: string, request: SignableRequest, nowMs: number = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const nonce = randomBytes(16).toString('hex');
  const signature = createHmac('sha256', secret).update(canonicalRequest(request, timestamp, nonce)).digest('hex');
  return { [TIMESTAMP_HEADER]: timestamp, [NONCE_HEADER]: nonce, [SIGNATURE_HEADER]: signature };
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

/**
 * Verifies signed requests. A signature is accepted once: its nonce is remembered until the
 * timestamp it was signed with leaves the skew window, after which the timestamp check rejects it.
 */
export class SignatureVerifier {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {
    if (Buffer.byteLength(secret) < 16) throw new RangeError('control secret must be at least 16 bytes');
  }

  verify(request: SignableRequest, headers: Readonly<Record<string, string | string[] | undefined>>): { ok: true } | { ok: false; reason: SignatureFailure } {
    const timestamp = single(headers[TIMESTAMP_HEADER]);
    const nonce = single(headers[NONCE_HEADER]);
    const signature = single(headers[SIGNATURE_HEADER]);
    if (timestamp === undefined || nonce === undefined || signature === undefined) return { ok: false, reason: 'missing' };
    if (!/^\d{1,12}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) {
      return { ok: false, reason: 'malformed' };
    }
    const nowSeconds = Math.floor(this.now() / 1000);
    const signedAt = Number(timestamp);
    if (Math.abs(nowSeconds - signedAt) > MAX_SKEW_SECONDS) return { ok: false, reason: 'skew' };
    const expected = createHmac('sha256', this.secret).update(canonicalRequest(request, timestamp, nonce)).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return { ok: false, reason: 'mismatch' };
    for (const [known, expiry] of this.seen) {
      if (expiry < nowSeconds) this.seen.delete(known);
    }
    if (this.seen.has(nonce)) return { ok: false, reason: 'replay' };
    this.seen.set(nonce, signedAt + MAX_SKEW_SECONDS);
    return { ok: true };
  }
}
