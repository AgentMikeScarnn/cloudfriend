import { randomInt } from 'crypto';
import * as dgram from 'dgram';
import * as net from 'net';
import type { Counter, Registry } from '@cloudfriend/telemetry';
import { FLAG, RCODE, WireError, buildResponse, decodeMessage, normaliseName } from './wire';
import type { DecodedMessage } from './wire';
import { findZone } from './zone';
import type { Zone } from './zone';

export interface Upstream {
  readonly host: string;
  readonly port: number;
}

export interface CacheOptions {
  /** Maximum number of cached responses. Default 10 000. */
  readonly maxEntries?: number;
  /** TTL in seconds for responses without answer records. Default 30. */
  readonly negativeTtl?: number;
  /** Upper bound in seconds applied to every TTL. Default 86 400. */
  readonly maxTtl?: number;
}

interface CacheEntry {
  readonly response: Buffer;
  readonly ttlOffsets: readonly number[];
  readonly storedAt: number;
  readonly expiresAt: number;
}

/** Response cache keyed by question. Entries expire with the smallest TTL in the response. */
export class TtlCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly negativeTtl: number;
  private readonly maxTtl: number;

  constructor(options: CacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
    this.negativeTtl = options.negativeTtl ?? 30;
    this.maxTtl = options.maxTtl ?? 86_400;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Lifetime in seconds a response may be cached for, 0 when it must not be cached. */
  lifetime(decoded: DecodedMessage): number {
    const rcode = decoded.flags & 0x0f;
    if ((decoded.flags & FLAG.TC) !== 0 || (rcode !== RCODE.NOERROR && rcode !== RCODE.NXDOMAIN)) return 0;
    if (decoded.answers.length === 0) return this.negativeTtl;
    return Math.min(this.maxTtl, ...decoded.answers.map((record) => record.ttl));
  }

  set(key: string, response: Buffer, decoded: DecodedMessage, now: number): void {
    const lifetime = this.lifetime(decoded);
    if (lifetime <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { response: Buffer.from(response), ttlOffsets: decoded.ttlOffsets, storedAt: now, expiresAt: now + lifetime * 1000 });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }

  /** Return a copy of the cached response with every TTL reduced by its age, or null on a miss. */
  get(key: string, now: number): Buffer | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    const age = Math.floor((now - entry.storedAt) / 1000);
    const copy = Buffer.from(entry.response);
    for (const offset of entry.ttlOffsets) copy.writeUInt32BE(Math.max(0, copy.readUInt32BE(offset) - age), offset);
    return copy;
  }
}

function queryUdp(query: Buffer, upstream: Upstream, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(net.isIPv6(upstream.host) ? 'udp6' : 'udp4');
    const finish = (error: Error | null, response?: Buffer): void => {
      clearTimeout(timer);
      socket.close();
      if (error !== null || response === undefined) reject(error ?? new Error('no response'));
      else resolve(response);
    };
    const timer = setTimeout(() => finish(new Error(`upstream ${upstream.host}:${upstream.port} timed out`)), timeoutMs);
    socket.once('error', (error) => finish(error));
    socket.on('message', (message) => {
      if (message.length >= 12 && message.readUInt16BE(0) === query.readUInt16BE(0)) finish(null, message);
    });
    socket.send(query, upstream.port, upstream.host);
  });
}

function queryTcp(query: Buffer, upstream: Upstream, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(upstream.port, upstream.host);
    let buffered: Buffer = Buffer.alloc(0);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`upstream ${upstream.host}:${upstream.port} timed out over TCP`)));
    socket.once('error', reject);
    socket.once('connect', () => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(query.length);
      socket.write(Buffer.concat([length, query]));
    });
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
        resolve(buffered.subarray(2, 2 + buffered.readUInt16BE(0)));
        socket.destroy();
      }
    });
    socket.once('close', () => reject(new Error('upstream closed the TCP connection early')));
  });
}

/**
 * Send a query to the upstreams in order until one answers. Each attempt has its own timeout, and a
 * truncated UDP answer is retried over TCP against the same upstream.
 */
export async function forward(query: Buffer, upstreams: readonly Upstream[], timeoutMs: number): Promise<Buffer> {
  const failures: string[] = [];
  for (const upstream of upstreams) {
    try {
      const response = await queryUdp(query, upstream, timeoutMs);
      if ((response.readUInt16BE(2) & FLAG.TC) === 0) return response;
      return await queryTcp(query, upstream, timeoutMs);
    } catch (error: unknown) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`no upstream answered: ${failures.join('; ') || 'none configured'}`);
}

export interface ResolverOptions {
  readonly zones?: readonly Zone[];
  readonly upstreams?: readonly Upstream[];
  /** Timeout per upstream attempt in milliseconds. Default 2000. */
  readonly timeoutMs?: number;
  readonly cache?: CacheOptions;
  readonly registry?: Registry;
  readonly now?: () => number;
}

export type AnswerSource = 'zone' | 'cache' | 'upstream' | 'error';

/** Answers wire format queries from local zones, then the cache, then the upstreams. */
export class Resolver {
  readonly cache: TtlCache;
  private readonly zones: readonly Zone[];
  private readonly upstreams: readonly Upstream[];
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly queries: Counter | null;

  constructor(options: ResolverOptions = {}) {
    this.zones = options.zones ?? [];
    this.upstreams = options.upstreams ?? [];
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.cache = new TtlCache(options.cache);
    this.now = options.now ?? Date.now;
    this.queries = options.registry?.counter('dns_queries_total', 'DNS queries answered, by source of the answer') ?? null;
  }

  /** Resolve one query. Throws `WireError` only when the query is too broken to answer at all. */
  async resolve(query: Buffer): Promise<Buffer> {
    const { response, source } = await this.answer(query);
    this.queries?.inc({ source });
    return response;
  }

  async answer(query: Buffer): Promise<{ response: Buffer; source: AnswerSource }> {
    if (query.length < 12) throw new WireError('query is shorter than a header');
    let decoded: DecodedMessage;
    try {
      decoded = decodeMessage(query);
    } catch {
      const header = { id: query.readUInt16BE(0), flags: 0, questions: [], answers: [], authorities: [], additionals: [] };
      return { response: buildResponse(header, RCODE.FORMERR, [], false), source: 'error' };
    }
    const opcode = (decoded.flags >> 11) & 0x0f;
    if ((decoded.flags & FLAG.QR) !== 0 || decoded.questions.length !== 1) {
      return { response: buildResponse(decoded, RCODE.FORMERR, [], false), source: 'error' };
    }
    if (opcode !== 0) return { response: buildResponse(decoded, RCODE.NOTIMP, [], false), source: 'error' };

    const question = decoded.questions[0] as DecodedMessage['questions'][number];
    const zone = findZone(this.zones, question.name);
    if (zone !== null) {
      const local = zone.lookup(question.name, question.type);
      return { response: buildResponse(decoded, local.rcode, local.answers, true), source: 'zone' };
    }

    const key = `${normaliseName(question.name)}|${question.type}|${question.class}`;
    const cached = this.cache.get(key, this.now());
    if (cached !== null) {
      cached.writeUInt16BE(decoded.id, 0);
      return { response: cached, source: 'cache' };
    }

    try {
      const outbound = Buffer.from(query);
      outbound.writeUInt16BE(randomInt(0, 0x10000), 0);
      const response = await forward(outbound, this.upstreams, this.timeoutMs);
      const parsed = decodeMessage(response);
      const echoed = parsed.questions[0];
      if (echoed === undefined || normaliseName(echoed.name) !== normaliseName(question.name) || echoed.type !== question.type) {
        throw new WireError('upstream answered a different question');
      }
      this.cache.set(key, response, parsed, this.now());
      const out = Buffer.from(response);
      out.writeUInt16BE(decoded.id, 0);
      return { response: out, source: 'upstream' };
    } catch {
      return { response: buildResponse(decoded, RCODE.SERVFAIL, [], false), source: 'error' };
    }
  }
}
