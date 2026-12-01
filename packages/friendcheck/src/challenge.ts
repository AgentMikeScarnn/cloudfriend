import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/** Challenge handed to a client. Every field is covered by `signature`. */
export interface Challenge {
  readonly nonce: string;
  readonly difficulty: number;
  readonly expiresAt: number;
  readonly signature: string;
}

export type VerifyFailure = 'malformed' | 'bad_signature' | 'expired' | 'replayed' | 'bad_proof';

export type VerifyResult = { readonly ok: true; readonly pass: string } | { readonly ok: false; readonly reason: VerifyFailure };

export interface FriendCheckOptions {
  /** HMAC key for challenges and pass tokens. At least 16 bytes. */
  readonly secret: string | Buffer;
  /** Required leading zero bits of the proof digest. Default 16. */
  readonly difficulty?: number;
  /** Lifetime of an issued challenge in milliseconds. Default 60 000. */
  readonly challengeTtlMs?: number;
  /** Lifetime of a pass token in milliseconds. Default 30 minutes. */
  readonly passTtlMs?: number;
  readonly now?: () => number;
}

export const PASS_COOKIE = 'friendcheck_pass';
export const MAX_DIFFICULTY = 32;

function hmac(secret: string | Buffer, message: string): string {
  return createHmac('sha256', secret).update(message, 'utf8').digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Count the leading zero bits of a digest. */
export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/** Digest a proof candidate: SHA-256 over `nonce:counter`. */
export function proofDigest(nonce: string, counter: number): Buffer {
  return createHash('sha256').update(`${nonce}:${counter}`, 'utf8').digest();
}

/**
 * Find the smallest counter whose digest meets the challenge difficulty.
 * This is the client half of the protocol; the browser page performs the same search with WebCrypto.
 */
export function solveChallenge(challenge: Pick<Challenge, 'nonce' | 'difficulty'>): number {
  for (let counter = 0; counter <= Number.MAX_SAFE_INTEGER; counter += 1) {
    if (leadingZeroBits(proofDigest(challenge.nonce, counter)) >= challenge.difficulty) return counter;
  }
  throw new RangeError('no proof found within the safe integer range');
}

/**
 * Issues and verifies proof of work challenges and the pass tokens that reward them.
 * A challenge and a pass are both bound to a caller supplied string, normally the client address,
 * so neither can be solved on one machine and spent from another.
 */
export class FriendCheck {
  readonly difficulty: number;
  private readonly secret: string | Buffer;
  private readonly challengeTtlMs: number;
  private readonly passTtlMs: number;
  private readonly now: () => number;
  private readonly spent = new Map<string, number>();

  constructor(options: FriendCheckOptions) {
    if (Buffer.byteLength(options.secret) < 16) throw new RangeError('FriendCheck secret must be at least 16 bytes');
    const difficulty = options.difficulty ?? 16;
    if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > MAX_DIFFICULTY) {
      throw new RangeError(`difficulty must be an integer within [1, ${MAX_DIFFICULTY}]`);
    }
    this.secret = options.secret;
    this.difficulty = difficulty;
    this.challengeTtlMs = options.challengeTtlMs ?? 60_000;
    this.passTtlMs = options.passTtlMs ?? 30 * 60_000;
    this.now = options.now ?? Date.now;
  }

  private challengeMac(nonce: string, difficulty: number, expiresAt: number, binding: string): string {
    return hmac(this.secret, `challenge\n${nonce}\n${difficulty}\n${expiresAt}\n${binding}`);
  }

  issue(binding: string): Challenge {
    const nonce = randomBytes(16).toString('base64url');
    const expiresAt = this.now() + this.challengeTtlMs;
    return { nonce, difficulty: this.difficulty, expiresAt, signature: this.challengeMac(nonce, this.difficulty, expiresAt, binding) };
  }

  /**
   * Check a submitted proof. Order: shape, signature, expiry, single use, proof.
   * The nonce is only marked spent by a correct proof, so a wrong guess does not burn the challenge.
   */
  verify(challenge: Challenge, counter: number, binding: string): VerifyResult {
    if (
      typeof challenge.nonce !== 'string' ||
      typeof challenge.signature !== 'string' ||
      !Number.isInteger(challenge.difficulty) ||
      !Number.isSafeInteger(challenge.expiresAt) ||
      !Number.isSafeInteger(counter) ||
      counter < 0
    ) {
      return { ok: false, reason: 'malformed' };
    }
    const expected = this.challengeMac(challenge.nonce, challenge.difficulty, challenge.expiresAt, binding);
    if (!sameText(expected, challenge.signature)) return { ok: false, reason: 'bad_signature' };
    const now = this.now();
    if (now >= challenge.expiresAt) return { ok: false, reason: 'expired' };
    this.sweep(now);
    if (this.spent.has(challenge.nonce)) return { ok: false, reason: 'replayed' };
    if (leadingZeroBits(proofDigest(challenge.nonce, counter)) < challenge.difficulty) return { ok: false, reason: 'bad_proof' };
    this.spent.set(challenge.nonce, challenge.expiresAt);
    return { ok: true, pass: this.issuePass(binding) };
  }

  private sweep(now: number): void {
    for (const [nonce, expiresAt] of this.spent) {
      if (expiresAt <= now) this.spent.delete(nonce);
    }
  }

  issuePass(binding: string): string {
    const expiresAt = this.now() + this.passTtlMs;
    return `${expiresAt}.${hmac(this.secret, `pass\n${expiresAt}\n${binding}`)}`;
  }

  verifyPass(token: string | undefined, binding: string): boolean {
    if (token === undefined) return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const expiresAt = Number(token.slice(0, dot));
    if (!Number.isSafeInteger(expiresAt) || this.now() >= expiresAt) return false;
    return sameText(hmac(this.secret, `pass\n${expiresAt}\n${binding}`), token.slice(dot + 1));
  }

  /** `Set-Cookie` value carrying a pass token. */
  passCookie(pass: string): string {
    return `${PASS_COOKIE}=${pass}; Path=/; Max-Age=${Math.floor(this.passTtlMs / 1000)}; HttpOnly; Secure; SameSite=Lax`;
  }
}

/** Extract the pass token from a `Cookie` header. */
export function readPassCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === PASS_COOKIE) return rest.join('=');
  }
  return undefined;
}

/** Parse a challenge submitted as JSON, returning null when the shape is wrong. */
export function parseSubmission(body: unknown): { challenge: Challenge; counter: number } | null {
  if (typeof body !== 'object' || body === null) return null;
  const record = body as Record<string, unknown>;
  const { nonce, difficulty, expiresAt, signature, counter } = record;
  if (typeof nonce !== 'string' || typeof signature !== 'string') return null;
  if (typeof difficulty !== 'number' || typeof expiresAt !== 'number' || typeof counter !== 'number') return null;
  return { challenge: { nonce, difficulty, expiresAt, signature }, counter };
}
