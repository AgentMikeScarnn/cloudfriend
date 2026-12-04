import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'http';
import { Transform } from 'stream';
import type { TransformCallback } from 'stream';
import { PASS_COOKIE } from '@cloudfriend/friendcheck';
import type { Route } from '@cloudfriend/control';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'http2-settings',
]);

/** Raised by `ByteLimit` when a stream carries more than its budget. */
export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** Pass through stream that fails once more than `limit` bytes went through it. */
export class ByteLimit extends Transform {
  private seen = 0;

  constructor(private readonly limit: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.seen += chunk.length;
    if (this.seen > this.limit) callback(new BodyTooLargeError(this.limit));
    else callback(null, chunk);
  }
}

function withoutPassCookie(cookie: string): string {
  return cookie
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '' && !part.startsWith(`${PASS_COOKIE}=`))
    .join('; ');
}

/**
 * Headers sent to the origin: the client's end to end headers, minus the FriendCheck pass cookie,
 * plus the forwarding headers. Any forwarding header sent by the client is replaced, not extended,
 * because the edge is the first hop.
 */
export function upstreamHeaders(headers: IncomingHttpHeaders, client: string, host: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(':') || name === 'host' || HOP_BY_HOP.has(name) || name.startsWith('x-forwarded-')) continue;
    if (name === 'cookie') {
      const cookie = withoutPassCookie(Array.isArray(value) ? value.join('; ') : value);
      if (cookie !== '') out.cookie = cookie;
      continue;
    }
    out[name] = value;
  }
  out['x-forwarded-for'] = client;
  out['x-forwarded-proto'] = 'https';
  out['x-forwarded-host'] = host;
  return out;
}

/**
 * Response filter: drop hop by hop and implementation revealing headers, apply the route's `remove`
 * and `set` lists, and add the edge defaults.
 */
export function filterResponseHeaders(headers: IncomingHttpHeaders, route: Route): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  const removed = new Set((route.responseHeaders?.remove ?? []).map((name) => name.toLowerCase()));
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name === 'server' || name === 'x-powered-by' || removed.has(name)) continue;
    out[name] = value;
  }
  out.server = 'cloudfriend';
  out['x-content-type-options'] ??= 'nosniff';
  for (const [name, value] of Object.entries(route.responseHeaders?.set ?? {})) out[name.toLowerCase()] = value;
  return out;
}

/** Classify an upstream failure into the status the client should see. */
export function upstreamFailureStatus(error: unknown): 413 | 502 | 504 {
  if (error instanceof BodyTooLargeError) return 413;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 504;
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause instanceof BodyTooLargeError) return 413;
  return 502;
}
