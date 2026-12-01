import { createHash } from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import type { Socket } from 'net';
import { TLSSocket } from 'tls';

/** What the scorer looks at for one request. */
export interface RequestSignals {
  /** Stable client identity, normally the remote address. */
  readonly client: string;
  /** Lower case header map as Node delivers it. */
  readonly headers: IncomingHttpHeaders;
  /** Header names in arrival order. */
  readonly headerOrder: readonly string[];
  /** Negotiated TLS parameters, absent on a plaintext connection. */
  readonly tls?: { readonly version: string | null; readonly cipher: string | null };
}

export interface SignalScore {
  /** 0 is a plausible browser, 100 is certainly automated. */
  readonly score: number;
  readonly reasons: readonly string[];
}

export interface ScorerOptions {
  /** Score at or above which a request is blocked without a challenge. Default 70. */
  readonly blockThreshold?: number;
  /** Maximum number of clients whose header order is remembered. Default 10 000. */
  readonly maxClients?: number;
}

const WEIGHTS = {
  missing_user_agent: 30,
  missing_accept: 15,
  missing_accept_language: 15,
  missing_accept_encoding: 10,
  header_order_changed: 20,
  tls_legacy_version: 25,
  tls_weak_cipher: 15,
  sec_fetch_incomplete: 20,
  sec_fetch_contradiction: 25,
  sec_fetch_expected: 15,
  accept_language_malformed: 20,
} as const;

export type SignalReason = keyof typeof WEIGHTS;

const LANGUAGE_RANGE = /^(\*|[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*)(\s*;\s*q=(0(\.\d{1,3})?|1(\.0{1,3})?))?$/;
const VOLATILE = new Set(['cookie', 'content-length', 'content-type', 'referer', 'origin', 'range', 'if-none-match', 'if-modified-since', 'authorization']);
const SEC_FETCH_SITES = new Set(['same-origin', 'same-site', 'cross-site', 'none']);
const SEC_FETCH_MODES = new Set(['navigate', 'cors', 'no-cors', 'same-origin', 'websocket']);

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** True when every comma separated element is a well formed language range with an optional q value. */
export function isWellFormedAcceptLanguage(value: string): boolean {
  const parts = value.split(',').map((part) => part.trim());
  return parts.length > 0 && parts.every((part) => LANGUAGE_RANGE.test(part));
}

/** Fingerprint of the order of the headers a client sends on every request. */
export function headerOrderFingerprint(headerOrder: readonly string[]): string {
  const stable = headerOrder.map((name) => name.toLowerCase()).filter((name) => !name.startsWith(':') && !VOLATILE.has(name));
  return createHash('sha256').update(stable.join('\n')).digest('hex').slice(0, 16);
}

/** Read signals from a Node request. Works for HTTP/1.1 and for HTTP/2 compatibility requests. */
export function extractSignals(req: { headers: IncomingHttpHeaders; rawHeaders: readonly string[]; socket: Socket }): RequestSignals {
  const headerOrder: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) headerOrder.push(req.rawHeaders[i] ?? '');
  const socket = req.socket;
  const tls = socket instanceof TLSSocket ? { version: socket.getProtocol(), cipher: socket.getCipher()?.name ?? null } : undefined;
  return { client: socket.remoteAddress ?? 'unknown', headers: req.headers, headerOrder, tls };
}

/**
 * Turns request signals into an anomaly score. The only state is the header order last seen per
 * client, kept in a bounded map; everything else is a pure function of the request.
 */
export class SignalScorer {
  readonly blockThreshold: number;
  private readonly maxClients: number;
  private readonly orders = new Map<string, string>();

  constructor(options: ScorerOptions = {}) {
    this.blockThreshold = options.blockThreshold ?? 70;
    this.maxClients = options.maxClients ?? 10_000;
  }

  score(signals: RequestSignals): SignalScore {
    const reasons: SignalReason[] = [];
    const { headers } = signals;
    const userAgent = first(headers['user-agent']);

    if (userAgent === undefined || userAgent.trim() === '') reasons.push('missing_user_agent');
    if (headers.accept === undefined) reasons.push('missing_accept');
    if (headers['accept-encoding'] === undefined) reasons.push('missing_accept_encoding');

    const language = first(headers['accept-language']);
    if (language === undefined) reasons.push('missing_accept_language');
    else if (!isWellFormedAcceptLanguage(language)) reasons.push('accept_language_malformed');

    if (this.orderChanged(signals)) reasons.push('header_order_changed');

    if (signals.tls !== undefined) {
      const version = signals.tls.version;
      if (version !== null && version !== 'TLSv1.2' && version !== 'TLSv1.3') reasons.push('tls_legacy_version');
      const cipher = signals.tls.cipher;
      if (cipher !== null && !/GCM|CHACHA20|CCM/i.test(cipher)) reasons.push('tls_weak_cipher');
    }

    reasons.push(...this.secFetch(headers, userAgent, signals.tls !== undefined));

    const score = Math.min(100, reasons.reduce((total, reason) => total + WEIGHTS[reason], 0));
    return { score, reasons };
  }

  shouldBlock(score: SignalScore): boolean {
    return score.score >= this.blockThreshold;
  }

  private orderChanged(signals: RequestSignals): boolean {
    const fingerprint = headerOrderFingerprint(signals.headerOrder);
    const previous = this.orders.get(signals.client);
    this.orders.delete(signals.client);
    this.orders.set(signals.client, fingerprint);
    if (this.orders.size > this.maxClients) {
      const oldest = this.orders.keys().next();
      if (!oldest.done) this.orders.delete(oldest.value);
    }
    return previous !== undefined && previous !== fingerprint;
  }

  private secFetch(headers: IncomingHttpHeaders, userAgent: string | undefined, secure: boolean): SignalReason[] {
    const site = first(headers['sec-fetch-site']);
    const mode = first(headers['sec-fetch-mode']);
    const dest = first(headers['sec-fetch-dest']);
    const present = [site, mode, dest].filter((value) => value !== undefined).length;
    const out: SignalReason[] = [];
    if (present === 0) {
      const claimsChromium = userAgent !== undefined && /Chrome\/\d+/.test(userAgent);
      // Chromium sends fetch metadata on every request made over TLS.
      if (claimsChromium && secure) out.push('sec_fetch_expected');
      return out;
    }
    if (site === undefined || mode === undefined) out.push('sec_fetch_incomplete');
    const contradiction =
      (site !== undefined && !SEC_FETCH_SITES.has(site)) ||
      (mode !== undefined && !SEC_FETCH_MODES.has(mode)) ||
      (dest === 'document' && mode !== undefined && mode !== 'navigate') ||
      (mode === 'navigate' && dest !== undefined && !['document', 'iframe', 'frame', 'embed', 'object'].includes(dest)) ||
      (headers['sec-fetch-user'] !== undefined && mode !== 'navigate');
    if (contradiction) out.push('sec_fetch_contradiction');
    return out;
  }
}
