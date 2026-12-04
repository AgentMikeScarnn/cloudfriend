import { randomBytes } from 'crypto';
import * as http2 from 'http2';
import type { AddressInfo } from 'net';
import { pipeline } from 'stream/promises';
import type { TLSSocket } from 'tls';
import { Agent, request as undiciRequest } from 'undici';
import { ComputeBudgetError, ComputeTimeoutError, ComputeUnavailableError, WorkerPool } from '@cloudfriend/compute';
import type { PoolOptions } from '@cloudfriend/compute';
import type { ConfigSnapshot, Route } from '@cloudfriend/control';
import { FriendCheck, VERIFY_PATH, challengePage, extractSignals, parseSubmission } from '@cloudfriend/friendcheck';
import type { RequestSignals } from '@cloudfriend/friendcheck';
import { Shield } from '@cloudfriend/shield';
import type { Decision } from '@cloudfriend/shield';
import { Registry } from '@cloudfriend/telemetry';
import type { Counter, Gauge, Histogram } from '@cloudfriend/telemetry';
import { BodyTooLargeError, ByteLimit, filterResponseHeaders, upstreamFailureStatus, upstreamHeaders } from './proxy';
import { CertStore, RoutingTable, matchRoute } from './routing';
import type { ZoneEntry } from './routing';

export interface EdgeOptions {
  /** HMAC key for FriendCheck challenges and pass tokens. At least 16 bytes. */
  readonly friendcheckSecret: string;
  /** Proof of work difficulty in leading zero bits. Default 16. */
  readonly difficulty?: number;
  readonly registry?: Registry;
  /** Default request body cap in bytes; a route may set its own. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** Response body cap in bytes. Default 64 MiB. */
  readonly maxResponseBytes?: number;
  /** Default time an upstream has to send headers, and the idle time allowed between body chunks. Default 15 s. */
  readonly upstreamTimeoutMs?: number;
  /** Idle time after which a client connection is closed. Default 60 s. */
  readonly idleTimeoutMs?: number;
  readonly compute?: PoolOptions;
  /** Receives one structured entry per rejected request, logged rule and internal failure. */
  readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
}

type Req = http2.Http2ServerRequest;
type Res = http2.Http2ServerResponse;
export type Stage = 'match' | 'shield' | 'route' | 'upstream' | 'compute' | 'friendcheck';

const STAGE_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const NO_BODY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function hostOf(req: Req): string {
  const authority = req.headers[':authority'] ?? req.headers.host ?? '';
  const value = Array.isArray(authority) ? (authority[0] ?? '') : authority;
  return value.replace(/:\d+$/, '').toLowerCase();
}

function clientOf(signals: RequestSignals): string {
  return signals.client.replace(/^::ffff:/, '');
}

async function readBody(req: Req, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLargeError(limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * TLS terminating reverse proxy. One request passes through these stages, each timed into the
 * `edge_stage_seconds` histogram:
 *
 *   match     host name to zone
 *   shield    ban list, anomaly score, rules, rate limits, challenge decision
 *   route     longest path prefix to an upstream or a compute handler
 *   upstream  streamed forward with body caps and timeouts, then the response filter
 *   compute   handler run in the worker pool (instead of upstream)
 */
export class Edge {
  readonly server: http2.Http2SecureServer;
  readonly registry: Registry;
  readonly shield: Shield;
  readonly certs = new CertStore();
  private readonly friendcheck: FriendCheck;
  private readonly agent: Agent;
  private readonly pool: WorkerPool;
  private readonly options: EdgeOptions;
  private table = new RoutingTable({ version: -1, zones: [], routes: [], rules: [], upstreams: [] });
  private readonly requests: Counter;
  private readonly decisions: Counter;
  private readonly stages: Histogram;
  private readonly inFlight: Gauge;
  private readonly configVersion: Gauge;
  private readonly sockets = new Set<TLSSocket>();

  constructor(options: EdgeOptions) {
    this.options = options;
    this.registry = options.registry ?? new Registry();
    this.friendcheck = new FriendCheck({ secret: options.friendcheckSecret, difficulty: options.difficulty });
    this.shield = new Shield({ friendcheck: this.friendcheck });
    this.agent = new Agent({ connect: { timeout: 5000 }, keepAliveTimeout: 10_000 });
    this.pool = new WorkerPool(options.compute);
    this.requests = this.registry.counter('edge_requests_total', 'Requests answered by the edge, by zone and status');
    this.decisions = this.registry.counter('edge_shield_decisions_total', 'Shield decisions, by zone and action');
    this.stages = this.registry.histogram('edge_stage_seconds', 'Time spent in each pipeline stage', STAGE_BUCKETS);
    this.inFlight = this.registry.gauge('edge_requests_in_flight', 'Requests currently being handled');
    this.configVersion = this.registry.gauge('edge_config_version', 'Version of the configuration snapshot in use');

    this.server = http2.createSecureServer({ allowHTTP1: true, minVersion: 'TLSv1.2', SNICallback: this.certs.sniCallback, ...this.certs.fallbackPem }, (req, res) => {
      void this.handle(req, res);
    });
    this.server.setTimeout(options.idleTimeoutMs ?? 60_000);
    this.server.on('timeout', (connection: { destroy(): void }) => connection.destroy());
    this.server.on('secureConnection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server.on('sessionError', () => undefined);
    this.server.on('tlsClientError', () => undefined);
  }

  /**
   * Switch to a new configuration snapshot. Certificates are prepared first; a zone whose shield
   * policy does not compile keeps its previous policy and is reported through `log`.
   */
  applyConfig(snapshot: ConfigSnapshot): void {
    const table = new RoutingTable(snapshot);
    this.certs.sync(snapshot.zones);
    const live = new Set<string>();
    for (const entry of table.zones()) {
      live.add(entry.zone.id);
      try {
        this.shield.configure(entry.zone.id, entry.policy);
      } catch (error: unknown) {
        this.log({ event: 'policy_rejected', zone: entry.zone.id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const zone of this.shield.zoneNames()) {
      if (!live.has(zone)) this.shield.removeZone(zone);
    }
    this.table = table;
    this.configVersion.set(snapshot.version);
  }

  get version(): number {
    return this.table.version;
  }

  listen(port: number, host = '0.0.0.0'): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve(this.server.address() as AddressInfo));
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      for (const socket of this.sockets) socket.destroy();
    });
    await Promise.all([this.pool.close(), this.agent.close()]);
  }

  private log(entry: Readonly<Record<string, unknown>>): void {
    this.options.log?.(entry);
  }

  private async timed<T>(stage: Stage, work: () => T | Promise<T>): Promise<T> {
    const stop = this.stages.startTimer({ stage });
    try {
      return await work();
    } finally {
      stop();
    }
  }

  private send(req: Req, res: Res, status: number, headers: http2.OutgoingHttpHeaders, body: string | Buffer): void {
    if (res.headersSent) return;
    res.writeHead(status, { server: 'cloudfriend', 'content-length': Buffer.byteLength(body), ...headers });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  private json(req: Req, res: Res, status: number, payload: unknown, headers: http2.OutgoingHttpHeaders = {}): void {
    this.send(req, res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }, JSON.stringify(payload));
  }

  private async handle(req: Req, res: Res): Promise<void> {
    this.inFlight.inc();
    let zoneLabel = 'unknown';
    res.once('close', () => {
      this.inFlight.dec();
      this.requests.inc({ zone: zoneLabel, status: String(res.statusCode) });
    });
    try {
      const host = hostOf(req);
      const entry = await this.timed('match', () => this.table.zoneFor(host));
      if (entry === undefined) {
        this.json(req, res, 421, { error: 'unknown_zone', message: `no zone is configured for host "${host}"` });
        return;
      }
      zoneLabel = entry.zone.id;
      const signals = extractSignals(req);
      const client = clientOf(signals);
      const pathname = (req.url.split('?')[0] ?? '/') || '/';

      if (pathname === VERIFY_PATH) {
        await this.timed('friendcheck', () => this.verifyChallenge(req, res, client));
        return;
      }

      const declared = Number(req.headers['content-length'] ?? 0);
      const decision = await this.timed('shield', () =>
        this.shield.inspect({
          zone: entry.zone.id,
          method: req.method,
          path: pathname,
          bodySize: Number.isFinite(declared) ? declared : 0,
          signals: { ...signals, client },
        }),
      );
      this.decisions.inc({ zone: entry.zone.id, action: decision.action });
      for (const ruleId of decision.logged) this.log({ event: 'rule_logged', zone: entry.zone.id, rule: ruleId, client, method: req.method, path: pathname });
      if (decision.action !== 'allow') {
        this.log({ event: 'rejected', zone: entry.zone.id, action: decision.action, reason: decision.reason, rule: decision.ruleId, client, path: pathname });
        this.reject(req, res, decision);
        return;
      }

      const route = await this.timed('route', () => matchRoute(entry, pathname));
      if (route === undefined) {
        this.json(req, res, 404, { error: 'no_route', message: 'no route matches this path' });
        return;
      }
      if (route.workerCode !== undefined) await this.timed('compute', () => this.runWorker(req, res, route, route.workerCode as string));
      else await this.timed('upstream', () => this.forward(req, res, entry, route, client, host));
    } catch (error: unknown) {
      this.log({ event: 'internal_error', zone: zoneLabel, message: error instanceof Error ? error.message : String(error) });
      if (res.headersSent) res.stream?.destroy();
      else this.json(req, res, 500, { error: 'internal', message: 'the edge failed to handle the request' });
      if (res.headersSent && res.stream === undefined) res.socket?.destroy();
    }
  }

  private reject(req: Req, res: Res, decision: Decision): void {
    if (decision.action === 'challenge' && decision.challenge !== null) {
      const accept = req.headers.accept ?? '';
      if (accept.includes('text/html')) {
        const nonce = randomBytes(16).toString('base64');
        this.send(
          req,
          res,
          403,
          {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'`,
            'x-friendcheck': 'challenge',
          },
          challengePage(decision.challenge, nonce),
        );
      } else {
        this.json(req, res, 403, { error: 'challenge', challenge: decision.challenge, verify: VERIFY_PATH }, { 'x-friendcheck': 'challenge' });
      }
      return;
    }
    const retry: http2.OutgoingHttpHeaders = decision.retryAfterSeconds === null ? {} : { 'retry-after': String(decision.retryAfterSeconds) };
    if (decision.action === 'throttle') {
      this.json(req, res, 429, { error: 'rate_limited', rule: decision.ruleId }, retry);
      return;
    }
    const reason = decision.reason.startsWith('anomaly_score') ? 'anomaly_score' : decision.reason;
    this.json(req, res, 403, { error: 'blocked', reason, rule: decision.ruleId }, retry);
  }

  private async verifyChallenge(req: Req, res: Res, client: string): Promise<void> {
    if (req.method !== 'POST') {
      this.json(req, res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }
    let submission: ReturnType<typeof parseSubmission> = null;
    try {
      submission = parseSubmission(JSON.parse((await readBody(req, 4096)).toString('utf8')));
    } catch {
      submission = null;
    }
    if (submission === null) {
      this.json(req, res, 400, { error: 'malformed_submission' });
      return;
    }
    const result = this.friendcheck.verify(submission.challenge, submission.counter, client);
    if (!result.ok) {
      this.json(req, res, 403, { error: 'challenge_failed', reason: result.reason });
      return;
    }
    this.send(req, res, 204, { 'set-cookie': this.friendcheck.passCookie(result.pass), 'cache-control': 'no-store' }, '');
  }

  private bodyLimit(route: Route): number {
    return route.maxBodyBytes ?? this.options.maxBodyBytes ?? 1 << 20;
  }

  private async forward(req: Req, res: Res, entry: ZoneEntry, route: Route, client: string, host: string): Promise<void> {
    const upstream = route.upstreamId === undefined ? undefined : this.table.upstream(route.upstreamId);
    if (upstream === undefined) {
      this.json(req, res, 502, { error: 'no_upstream', message: 'the route has no upstream' });
      return;
    }
    const limit = this.bodyLimit(route);
    const hasBody = !NO_BODY_METHODS.has(req.method);
    if (hasBody && Number(req.headers['content-length'] ?? 0) > limit) {
      this.json(req, res, 413, { error: 'body_too_large', limit });
      return;
    }
    const timeout = upstream.timeoutMs ?? this.options.upstreamTimeoutMs ?? 15_000;
    const limiter = hasBody ? req.pipe(new ByteLimit(limit)) : null;
    let response: Awaited<ReturnType<typeof undiciRequest>>;
    try {
      response = await undiciRequest(new URL(req.url, upstream.url), {
        method: req.method as 'GET',
        headers: upstreamHeaders(req.headers, client, host),
        body: limiter,
        dispatcher: this.agent,
        headersTimeout: timeout,
        bodyTimeout: timeout,
      });
    } catch (error: unknown) {
      const status = limiter?.errored instanceof BodyTooLargeError ? 413 : upstreamFailureStatus(error);
      this.log({ event: 'upstream_failed', zone: entry.zone.id, upstream: upstream.id, status, message: error instanceof Error ? error.message : String(error) });
      const payload = status === 413 ? { error: 'body_too_large', limit } : { error: status === 504 ? 'upstream_timeout' : 'upstream_unreachable' };
      this.json(req, res, status, payload);
      return;
    }
    res.writeHead(response.statusCode, filterResponseHeaders(response.headers, route));
    if (req.method === 'HEAD' || response.statusCode === 204 || response.statusCode === 304) {
      response.body.destroy();
      res.end();
      return;
    }
    try {
      await pipeline(response.body, new ByteLimit(this.options.maxResponseBytes ?? 64 << 20), res);
    } catch (error: unknown) {
      this.log({ event: 'upstream_stream_failed', zone: entry.zone.id, upstream: upstream.id, message: error instanceof Error ? error.message : String(error) });
      res.stream?.destroy();
      res.socket?.destroy();
    }
  }

  private async runWorker(req: Req, res: Res, route: Route, code: string): Promise<void> {
    const limit = this.bodyLimit(route);
    let body: Buffer;
    try {
      body = NO_BODY_METHODS.has(req.method) ? Buffer.alloc(0) : await readBody(req, limit);
    } catch (error: unknown) {
      if (!(error instanceof BodyTooLargeError)) throw error;
      this.json(req, res, 413, { error: 'body_too_large', limit });
      return;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !name.startsWith(':')) headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    try {
      const result = await this.pool.run(code, { method: req.method, url: req.url, headers, body: body.toString('utf8') });
      this.send(req, res, result.status, filterResponseHeaders(result.headers, route), result.body);
    } catch (error: unknown) {
      const status = error instanceof ComputeTimeoutError ? 504 : error instanceof ComputeUnavailableError ? 503 : 502;
      const kind = error instanceof ComputeTimeoutError ? 'compute_timeout' : error instanceof ComputeBudgetError ? 'compute_budget' : 'compute_failed';
      this.log({ event: kind, route: route.id, message: error instanceof Error ? error.message : String(error) });
      this.json(req, res, status, { error: kind });
    }
  }
}
