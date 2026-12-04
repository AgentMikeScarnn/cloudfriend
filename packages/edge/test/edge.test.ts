import * as http from 'http';
import * as http2 from 'http2';
import * as https from 'https';
import type { AddressInfo } from 'net';
import * as tls from 'tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createControlApp, signRequest } from '@cloudfriend/control';
import type { ConfigSnapshot, ControlApp } from '@cloudfriend/control';
import { DEFAULT_CERT_NAME, Edge, pollControl } from '@cloudfriend/edge';
import { PASS_COOKIE, solveChallenge } from '@cloudfriend/friendcheck';
import type { Challenge } from '@cloudfriend/friendcheck';

const BROWSER: Record<string, string> = {
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  accept: 'application/json',
  'accept-language': 'en-US,en;q=0.5',
  'accept-encoding': 'identity',
};

interface Answer {
  status: number;
  headers: http2.IncomingHttpHeaders;
  body: string;
}

let origin: http.Server;
let originUrl = '';
let edge: Edge;
let port = 0;
const logs: Array<Readonly<Record<string, unknown>>> = [];
const sessions: http2.ClientHttp2Session[] = [];

function startOrigin(): Promise<void> {
  origin = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/slow') {
        setTimeout(() => res.end('late'), 1500);
        return;
      }
      if (path === '/big') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.alloc(300_000, 0x61));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-powered-by': 'origin-framework', server: 'origin/1.0', 'x-internal-trace': 'abc' });
      res.end(JSON.stringify({ path: req.url, method: req.method, headers: req.headers, received: Buffer.concat(chunks).length }));
    });
  });
  return new Promise((resolve) => {
    origin.listen(0, '127.0.0.1', () => {
      originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

function snapshot(version = 1): ConfigSnapshot {
  return {
    version,
    zones: [
      { id: 'app', hostname: 'app.cloudfriend.test' },
      { id: 'guarded', hostname: 'guarded.cloudfriend.test', underAttack: true },
    ],
    upstreams: [
      { id: 'origin', url: originUrl },
      { id: 'impatient', url: originUrl, timeoutMs: 300 },
      { id: 'dead', url: 'http://127.0.0.1:1' },
    ],
    routes: [
      { id: 'root', zoneId: 'app', pathPrefix: '/', upstreamId: 'origin', responseHeaders: { remove: ['X-Internal-Trace'], set: { 'x-frame-options': 'DENY' } } },
      { id: 'slow', zoneId: 'app', pathPrefix: '/slow', upstreamId: 'impatient' },
      { id: 'dead', zoneId: 'app', pathPrefix: '/dead', upstreamId: 'dead' },
      { id: 'small', zoneId: 'app', pathPrefix: '/small', upstreamId: 'origin', maxBodyBytes: 1024 },
      { id: 'fn', zoneId: 'app', pathPrefix: '/fn', workerCode: `(request) => ({ status: 200, headers: { 'x-fn': 'yes' }, body: { echoed: request.body, url: request.url } })` },
      { id: 'spin', zoneId: 'app', pathPrefix: '/spin', workerCode: `() => { for (;;) {} }` },
      { id: 'guarded-root', zoneId: 'guarded', pathPrefix: '/', upstreamId: 'origin' },
    ],
    rules: [
      { id: 'audit', zoneId: 'app', priority: 1, action: 'log', when: { pathRegex: '^/admin' } },
      { id: 'no-admin', zoneId: 'app', priority: 2, action: 'block', when: { pathRegex: '^/admin' } },
      { id: 'limited', zoneId: 'app', priority: 3, action: 'throttle', when: { pathRegex: '^/limited' }, throttle: { limit: 5, windowMs: 60_000 } },
      { id: 'no-xml', zoneId: 'app', priority: 4, action: 'block', when: { methods: ['POST'], contentTypes: ['application/xml'] } },
    ],
  };
}

function connect(host: string): http2.ClientHttp2Session {
  const session = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false, servername: host });
  session.on('error', () => undefined);
  sessions.push(session);
  return session;
}

function send(session: http2.ClientHttp2Session, host: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer; bare?: boolean } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const stream = session.request({
      ':method': options.method ?? 'GET',
      ':path': path,
      ':authority': host,
      ...(options.bare === true ? {} : BROWSER),
      ...options.headers,
    });
    let headers: http2.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];
    stream.on('response', (received) => {
      headers = received;
    });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve({ status: Number(headers[':status']), headers, body: Buffer.concat(chunks).toString('utf8') }));
    stream.on('error', reject);
    stream.end(options.body);
  });
}

function get(host: string, path: string, options: Parameters<typeof send>[3] = {}): Promise<Answer> {
  return send(connect(host), host, path, options);
}

beforeAll(async () => {
  await startOrigin();
  edge = new Edge({ friendcheckSecret: 'edge-test-secret-0123456789', difficulty: 8, compute: { size: 2, timeoutMs: 300 }, log: (entry) => logs.push(entry) });
  edge.applyConfig(snapshot());
  port = (await edge.listen(0, '127.0.0.1')).port;
});

afterAll(async () => {
  for (const session of sessions) session.destroy();
  await edge.close();
  origin.close();
});

describe('proxying', () => {
  it('forwards a clean HTTP/2 request and filters the response', async () => {
    const answer = await get('app.cloudfriend.test', '/api/items?page=2', { headers: { 'x-forwarded-for': '6.6.6.6', cookie: `theme=dark; ${PASS_COOKIE}=stale` } });
    expect(answer.status).toBe(200);
    const seen = JSON.parse(answer.body) as { path: string; method: string; headers: Record<string, string> };
    expect(seen.path).toBe('/api/items?page=2');
    expect(seen.headers['x-forwarded-for']).toBe('127.0.0.1');
    expect(seen.headers['x-forwarded-proto']).toBe('https');
    expect(seen.headers['x-forwarded-host']).toBe('app.cloudfriend.test');
    expect(seen.headers.cookie).toBe('theme=dark');
    expect(answer.headers.server).toBe('cloudfriend');
    expect(answer.headers['x-powered-by']).toBeUndefined();
    expect(answer.headers['x-internal-trace']).toBeUndefined();
    expect(answer.headers['x-frame-options']).toBe('DENY');
    expect(answer.headers['x-content-type-options']).toBe('nosniff');
  });

  it('serves HTTP/1.1 clients on the same port', async () => {
    const answer = await new Promise<{ status: number; version: string; body: string }>((resolve, reject) => {
      https
        .get({ host: '127.0.0.1', port, path: '/h1', servername: 'app.cloudfriend.test', rejectUnauthorized: false, headers: { ...BROWSER, host: 'app.cloudfriend.test' } }, (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, version: res.httpVersion, body }));
        })
        .on('error', reject);
    });
    expect(answer.status).toBe(200);
    expect(answer.version).toBe('1.1');
    expect((JSON.parse(answer.body) as { path: string }).path).toBe('/h1');
  });

  it('streams request and response bodies', async () => {
    const posted = await get('app.cloudfriend.test', '/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(200_000, 1) });
    expect((JSON.parse(posted.body) as { received: number }).received).toBe(200_000);
    const big = await get('app.cloudfriend.test', '/big');
    expect(big.status).toBe(200);
    expect(big.body).toHaveLength(300_000);
  });

  it('caps request bodies, declared or not', async () => {
    const declared = await get('app.cloudfriend.test', '/small/a', { method: 'POST', headers: { 'content-length': '5000' }, body: Buffer.alloc(5000) });
    expect(declared.status).toBe(413);
    const undeclared = await get('app.cloudfriend.test', '/small/b', { method: 'POST', body: Buffer.alloc(5000) });
    expect(undeclared.status).toBe(413);
    const fits = await get('app.cloudfriend.test', '/small/c', { method: 'POST', body: Buffer.alloc(1000) });
    expect(fits.status).toBe(200);
  });

  it('answers 504 for a slow upstream, 502 for a dead one, 404 without a route and 421 for an unknown host', async () => {
    const started = Date.now();
    const slow = await get('app.cloudfriend.test', '/slow');
    expect(slow.status).toBe(504);
    expect(Date.now() - started).toBeLessThan(1400);
    expect((await get('app.cloudfriend.test', '/dead/x')).status).toBe(502);
    const unknown = await get('nobody.cloudfriend.test', '/');
    expect(unknown.status).toBe(421);
    edge.applyConfig({ ...snapshot(2), routes: snapshot().routes.filter((route) => route.id !== 'root') });
    expect((await get('app.cloudfriend.test', '/nothing-here')).status).toBe(404);
    edge.applyConfig(snapshot(3));
    expect((await get('app.cloudfriend.test', '/nothing-here')).status).toBe(200);
  });
});

describe('SNI', () => {
  function certificateName(servername: string | undefined): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port, servername, rejectUnauthorized: false, ALPNProtocols: ['h2'] }, () => {
        const subject = socket.getPeerCertificate().subject.CN;
        socket.destroy();
        resolve(String(subject));
      });
      socket.on('error', reject);
    });
  }

  it('selects a certificate per zone and a default for unknown names', async () => {
    expect(await certificateName('app.cloudfriend.test')).toBe('app.cloudfriend.test');
    expect(await certificateName('guarded.cloudfriend.test')).toBe('guarded.cloudfriend.test');
    expect(await certificateName('nobody.cloudfriend.test')).toBe(DEFAULT_CERT_NAME);
  });
});

describe('shield pipeline', () => {
  it('blocks by rule with 403 and reports logged rules', async () => {
    logs.length = 0;
    const blocked = await get('app.cloudfriend.test', '/admin/users');
    expect(blocked.status).toBe(403);
    expect(JSON.parse(blocked.body)).toEqual({ error: 'blocked', reason: 'rule', rule: 'no-admin' });
    expect(logs).toContainEqual(expect.objectContaining({ event: 'rule_logged', rule: 'audit', path: '/admin/users' }));
    const xml = await get('app.cloudfriend.test', '/api', { method: 'POST', headers: { 'content-type': 'application/xml; charset=utf-8' }, body: '<a/>' });
    expect(xml.status).toBe(403);
    expect((await get('app.cloudfriend.test', '/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
  });

  it('throttles a burst with 429 and Retry-After', async () => {
    const session = connect('app.cloudfriend.test');
    const answers = await Promise.all(Array.from({ length: 12 }, () => send(session, 'app.cloudfriend.test', '/limited')));
    const statuses = answers.map((answer) => answer.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(7);
    const limited = answers.find((answer) => answer.status === 429);
    expect(Number(limited?.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await send(session, 'app.cloudfriend.test', '/elsewhere')).status).toBe(200);
  });

  it('blocks a client without browser signals before any challenge', async () => {
    const bare = await get('guarded.cloudfriend.test', '/', { bare: true });
    expect(bare.status).toBe(403);
    expect(JSON.parse(bare.body)).toMatchObject({ error: 'blocked', reason: 'anomaly_score' });
    expect(bare.headers['x-friendcheck']).toBeUndefined();
  });

  it('completes a challenge round trip in under attack mode', async () => {
    const host = 'guarded.cloudfriend.test';
    const session = connect(host);
    const first = await send(session, host, '/account');
    expect(first.status).toBe(403);
    expect(first.headers['x-friendcheck']).toBe('challenge');
    const { challenge, verify } = JSON.parse(first.body) as { challenge: Challenge; verify: string };

    const wrong = await send(session, host, verify, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...challenge, counter: -5 }) });
    expect(wrong.status).toBe(403);

    const solved = await send(session, host, verify, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...challenge, counter: solveChallenge(challenge) }),
    });
    expect(solved.status).toBe(204);
    const cookie = String(solved.headers['set-cookie']).split(';')[0] ?? '';
    expect(cookie.startsWith(`${PASS_COOKIE}=`)).toBe(true);

    const passed = await send(session, host, '/account', { headers: { cookie } });
    expect(passed.status).toBe(200);
    expect((JSON.parse(passed.body) as { headers: Record<string, string> }).headers.cookie).toBeUndefined();

    const replay = await send(session, host, verify, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...challenge, counter: solveChallenge(challenge) }),
    });
    expect(JSON.parse(replay.body)).toEqual({ error: 'challenge_failed', reason: 'replayed' });
    expect((await send(session, host, '/account', { headers: { cookie: `${PASS_COOKIE}=1.forged` } })).status).toBe(403);
  });

  it('serves the interstitial page to browsers with a nonce bound CSP', async () => {
    const page = await get('guarded.cloudfriend.test', '/', { headers: { accept: 'text/html,application/xhtml+xml' } });
    expect(page.status).toBe(403);
    expect(page.headers['content-type']).toContain('text/html');
    const nonce = /script-src 'nonce-([^']+)'/.exec(String(page.headers['content-security-policy']))?.[1];
    expect(nonce).toBeDefined();
    expect(page.body).toContain(`<script nonce="${nonce}">`);
  });
});

describe('compute routes', () => {
  it('runs a handler at the edge and maps a runaway handler to 504', async () => {
    const answer = await get('app.cloudfriend.test', '/fn/hello?x=1', { method: 'POST', body: 'payload' });
    expect(answer.status).toBe(200);
    expect(answer.headers['x-fn']).toBe('yes');
    expect(JSON.parse(answer.body)).toEqual({ echoed: 'payload', url: '/fn/hello?x=1' });
    expect((await get('app.cloudfriend.test', '/spin')).status).toBe(504);
    expect((await get('app.cloudfriend.test', '/fn/again')).status).toBe(200);
  });
});

describe('telemetry', () => {
  it('records every stage and the outcome of each request', async () => {
    await get('app.cloudfriend.test', '/metrics-probe');
    const text = edge.registry.expose();
    for (const stage of ['match', 'shield', 'route', 'upstream', 'compute', 'friendcheck']) {
      expect(text).toMatch(new RegExp(`edge_stage_seconds_count\\{stage="${stage}"\\} [1-9]`));
    }
    expect(text).toMatch(/edge_requests_total\{status="200",zone="app"\} [1-9]/);
    expect(text).toMatch(/edge_requests_total\{status="429",zone="app"\} 7/);
    expect(text).toMatch(/edge_shield_decisions_total\{action="challenge",zone="guarded"\} [1-9]/);
    expect(text).toContain('edge_stage_seconds_quantile{stage="shield",quantile="0.99"}');
    expect(text).toMatch(/edge_config_version 3/);
  });
});

describe('control plane integration', () => {
  let control: ControlApp;
  let controlUrl = '';
  const secret = 'edge-control-secret-0123456789';

  async function write(method: string, path: string, body: unknown): Promise<number> {
    const payload = JSON.stringify(body);
    const response = await fetch(`${controlUrl}${path}`, { method, body: payload, headers: { 'content-type': 'application/json', ...signRequest(secret, { method, path, body: payload }) } });
    return response.status;
  }

  beforeAll(async () => {
    control = createControlApp({ secret });
    controlUrl = await control.app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(() => control.app.close());

  it('picks up signed configuration changes without a restart', async () => {
    const second = new Edge({ friendcheckSecret: 'second-edge-secret-0123456789' });
    const errors: Error[] = [];
    const poller = pollControl((config) => second.applyConfig(config), { url: controlUrl, secret, intervalMs: 50, onError: (error) => errors.push(error) });
    const secondPort = (await second.listen(0, '127.0.0.1')).port;
    const ask = async (path: string): Promise<number> => {
      const session = http2.connect(`https://127.0.0.1:${secondPort}`, { rejectUnauthorized: false, servername: 'live.cloudfriend.test' });
      try {
        return (await send(session, 'live.cloudfriend.test', path)).status;
      } finally {
        session.destroy();
      }
    };
    const until = async (path: string, status: number): Promise<void> => {
      const deadline = Date.now() + 5000;
      while ((await ask(path)) !== status) {
        if (Date.now() > deadline) throw new Error(`${path} never answered ${status}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    try {
      await poller.ready;
      expect(await ask('/')).toBe(421);
      expect(await write('POST', '/v1/zones', { id: 'live', hostname: 'live.cloudfriend.test' })).toBe(201);
      expect(await write('POST', '/v1/upstreams', { id: 'origin', url: originUrl })).toBe(201);
      expect(await write('POST', '/v1/routes', { id: 'root', zoneId: 'live', pathPrefix: '/', upstreamId: 'origin' })).toBe(201);
      await until('/private', 200);
      expect(await write('POST', '/v1/rules', { id: 'private', zoneId: 'live', priority: 1, action: 'block', when: { pathRegex: '^/private' } })).toBe(201);
      await until('/private', 403);
      expect(await ask('/public')).toBe(200);
      expect(errors).toEqual([]);

      const wrongSecret = pollControl(() => undefined, { url: controlUrl, secret: 'not-the-right-secret-000000', intervalMs: 1000, onError: (error) => errors.push(error) });
      await new Promise((resolve) => setTimeout(resolve, 200));
      wrongSecret.stop();
      expect(errors[0]?.message).toMatch(/401/);
    } finally {
      poller.stop();
      await second.close();
    }
  });
});
