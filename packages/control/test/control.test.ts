import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { NONCE_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, createControlApp, signRequest } from '@cloudfriend/control';
import type { ConfigSnapshot, ControlApp } from '@cloudfriend/control';

const SECRET = 'control-test-secret-0123456789';

interface Reply {
  status: number;
  json: () => unknown;
}

function harness(dataFile?: string): { control: ControlApp; time: { value: number }; call: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply> } {
  const time = { value: 1_700_000_000_000 };
  const control = createControlApp({ secret: SECRET, now: () => time.value, dataFile });
  const call = async (method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<Reply> => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const signed = headers ?? signRequest(SECRET, { method, path: url, body: payload }, time.value);
    const response = await control.app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: { ...signed, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    });
    return { status: response.statusCode, json: () => response.json() as unknown };
  };
  return { control, time, call };
}

const ZONE = { id: 'app', hostname: 'app.cloudfriend.test' };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function setup(dataFile?: string): ReturnType<typeof harness> {
  const created = harness(dataFile);
  cleanups.push(() => created.control.app.close());
  return created;
}

describe('signed requests', () => {
  it('rejects unsigned writes and reads with 401', async () => {
    const { call, control } = setup();
    expect((await call('POST', '/v1/zones', ZONE, {})).status).toBe(401);
    expect((await call('GET', '/v1/config', undefined, {})).status).toBe(401);
    expect((await call('POST', '/v1/zones', 'not even an object', {})).status).toBe(401);
    expect(control.store.list('zones')).toEqual([]);
    expect((await call('POST', '/v1/zones', ZONE)).status).toBe(201);
  });

  it('rejects a replayed request', async () => {
    const { call, control } = setup();
    const body = JSON.stringify(ZONE);
    const headers = signRequest(SECRET, { method: 'POST', path: '/v1/zones', body }, 1_700_000_000_000);
    expect((await call('POST', '/v1/zones', ZONE, headers)).status).toBe(201);
    control.store.remove('zones', 'app');
    const replay = await call('POST', '/v1/zones', ZONE, headers);
    expect(replay.status).toBe(401);
    expect(replay.json()).toMatchObject({ error: 'signature_replay' });
    expect(control.store.list('zones')).toEqual([]);
  });

  it('enforces the 60 second skew window in both directions', async () => {
    const { call, time } = setup();
    const at = (offsetMs: number): Record<string, string> => signRequest(SECRET, { method: 'GET', path: '/v1/zones' }, time.value + offsetMs);
    expect((await call('GET', '/v1/zones', undefined, at(-60_000))).status).toBe(200);
    expect((await call('GET', '/v1/zones', undefined, at(60_000))).status).toBe(200);
    const late = await call('GET', '/v1/zones', undefined, at(-61_000));
    expect(late.status).toBe(401);
    expect(late.json()).toMatchObject({ error: 'signature_skew' });
    expect((await call('GET', '/v1/zones', undefined, at(61_000))).status).toBe(401);
  });

  it('binds the signature to the secret, method, path and body', async () => {
    const { call, time } = setup();
    const body = JSON.stringify(ZONE);
    const good = (): Record<string, string> => signRequest(SECRET, { method: 'POST', path: '/v1/zones', body }, time.value);
    expect((await call('POST', '/v1/zones', { ...ZONE, hostname: 'evil.test' }, good())).status).toBe(401);
    expect((await call('POST', '/v1/upstreams', ZONE, good())).status).toBe(401);
    expect((await call('PUT', '/v1/zones', ZONE, good())).status).toBe(401);
    const other = signRequest('another-secret-0123456789', { method: 'POST', path: '/v1/zones', body }, time.value);
    expect((await call('POST', '/v1/zones', ZONE, other)).status).toBe(401);
    const partial = good();
    delete partial[NONCE_HEADER];
    expect((await call('POST', '/v1/zones', ZONE, partial)).json()).toMatchObject({ error: 'signature_missing' });
    expect((await call('POST', '/v1/zones', ZONE, { ...good(), [SIGNATURE_HEADER]: 'zz' })).json()).toMatchObject({ error: 'signature_malformed' });
    expect((await call('POST', '/v1/zones', ZONE, { ...good(), [TIMESTAMP_HEADER]: 'soon' })).status).toBe(401);
    expect((await call('POST', '/v1/zones', ZONE, good())).status).toBe(201);
  });
});

describe('resources', () => {
  it('supports create, read, list, replace and delete for all four resources', async () => {
    const { call } = setup();
    const upstream = { id: 'origin', url: 'http://127.0.0.1:9000', timeoutMs: 5000 };
    const route = { id: 'root', zoneId: 'app', pathPrefix: '/', upstreamId: 'origin' };
    const rule = { id: 'no-admin', zoneId: 'app', priority: 10, action: 'block', when: { pathRegex: '^/admin' } };
    for (const [name, item] of [['zones', ZONE], ['upstreams', upstream], ['routes', route], ['rules', rule]] as const) {
      const created = await call('POST', `/v1/${name}`, item);
      expect(created.status, name).toBe(201);
      expect(created.json()).toEqual(item);
      expect((await call('POST', `/v1/${name}`, item)).status).toBe(409);
      expect((await call('GET', `/v1/${name}/${item.id}`)).json()).toEqual(item);
      expect((await call('GET', `/v1/${name}`)).json()).toEqual([item]);
      expect((await call('GET', `/v1/${name}/missing`)).status).toBe(404);
    }
    const replaced = await call('PUT', '/v1/rules/no-admin', { ...rule, action: 'challenge' });
    expect(replaced.status).toBe(200);
    expect(replaced.json()).toMatchObject({ action: 'challenge' });
    expect((await call('PUT', '/v1/rules/other', { ...rule, id: 'other' })).status).toBe(404);
    expect((await call('PUT', '/v1/rules/no-admin', { ...rule, id: 'renamed' })).status).toBe(422);

    expect((await call('DELETE', '/v1/zones/app')).status).toBe(409);
    expect((await call('DELETE', '/v1/upstreams/origin')).status).toBe(409);
    for (const target of ['/v1/rules/no-admin', '/v1/routes/root', '/v1/upstreams/origin', '/v1/zones/app']) {
      expect((await call('DELETE', target)).status, target).toBe(204);
    }
    expect((await call('GET', '/v1/config')).json()).toMatchObject({ zones: [], routes: [], rules: [], upstreams: [] });
  });

  it('validates shape with 400 and consistency with 422', async () => {
    const { call } = setup();
    await call('POST', '/v1/zones', ZONE);
    expect((await call('POST', '/v1/zones', { id: 'Bad Id', hostname: 'x.test' })).status).toBe(400);
    expect((await call('POST', '/v1/zones', { id: 'x', hostname: 'x.test', surprise: true })).status).toBe(400);
    expect((await call('POST', '/v1/zones', { id: 'dup', hostname: 'app.cloudfriend.test' })).status).toBe(409);
    expect((await call('POST', '/v1/zones', { id: 'caps', hostname: 'Not_A_Host' })).status).toBe(422);
    expect((await call('POST', '/v1/upstreams', { id: 'u', url: 'ftp://files.test' })).status).toBe(422);
    expect((await call('POST', '/v1/upstreams', { id: 'u', url: 'http://origin.test/with/path' })).status).toBe(422);
    expect((await call('POST', '/v1/routes', { id: 'r', zoneId: 'nope', pathPrefix: '/', workerCode: '() => ({})' })).status).toBe(422);
    expect((await call('POST', '/v1/routes', { id: 'r', zoneId: 'app', pathPrefix: '/' })).status).toBe(422);
    expect((await call('POST', '/v1/routes', { id: 'r', zoneId: 'app', pathPrefix: '/', upstreamId: 'ghost' })).status).toBe(422);
    const badRegex = await call('POST', '/v1/rules', { id: 'r', zoneId: 'app', priority: 1, action: 'block', when: { pathRegex: '(' } });
    expect(badRegex.status).toBe(422);
    expect(badRegex.json()).toMatchObject({ error: 'invalid' });
    expect((await call('POST', '/v1/rules', { id: 'r', zoneId: 'app', priority: 1, action: 'throttle', when: {} })).status).toBe(422);
    expect((await call('POST', '/v1/rules', { id: 'r', zoneId: 'app', priority: 1, action: 'explode', when: {} })).status).toBe(400);
  });

  it('versions the snapshot, orders rules by priority and survives a restart', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'control-')), 'state', 'config.json');
    cleanups.push(() => fs.rmSync(path.dirname(path.dirname(file)), { recursive: true, force: true }));
    const first = setup(file);
    await first.call('POST', '/v1/zones', ZONE);
    await first.call('POST', '/v1/rules', { id: 'b', zoneId: 'app', priority: 20, action: 'log', when: {} });
    await first.call('POST', '/v1/rules', { id: 'a', zoneId: 'app', priority: 5, action: 'log', when: {} });
    await first.call('POST', '/v1/rules', { id: 'broken', zoneId: 'app', priority: 1, action: 'block', when: { pathRegex: '(' } });
    const snapshot = (await first.call('GET', '/v1/config')).json() as ConfigSnapshot;
    expect(snapshot.version).toBe(3);
    expect(snapshot.rules.map((rule) => rule.id)).toEqual(['a', 'b']);

    const second = setup(file);
    expect((await second.call('GET', '/v1/config')).json()).toEqual(snapshot);
  });
});

describe('open endpoints', () => {
  it('publishes an OpenAPI document covering every route, without a signature', async () => {
    const { control } = setup();
    const response = await control.app.inject({ method: 'GET', url: '/openapi.json' });
    expect(response.statusCode).toBe(200);
    const document = response.json() as { openapi: string; info: { version: string }; paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> } };
    expect(document.openapi).toBe('3.0.3');
    expect(document.info.version).toBe('0.4.0');
    for (const name of ['zones', 'routes', 'rules', 'upstreams']) {
      expect(Object.keys(document.paths[`/v1/${name}`] ?? {}).sort()).toEqual(['get', 'post']);
      expect(Object.keys(document.paths[`/v1/${name}/{id}`] ?? {}).sort()).toEqual(['delete', 'get', 'put']);
    }
    expect(Object.keys(document.components.schemas)).toEqual(expect.arrayContaining(['Zone', 'Route', 'Rule', 'Upstream', 'ConfigSnapshot']));
    expect(Object.keys(document.components.securitySchemes)).toEqual(['timestamp', 'nonce', 'signature']);
    expect((await control.app.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ status: 'ok', version: 0 });
  });

  it('serves real HTTP on a socket', async () => {
    const { control } = setup();
    const address = await control.app.listen({ port: 0, host: '127.0.0.1' });
    const body = JSON.stringify(ZONE);
    const response = await fetch(`${address}/v1/zones`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', ...signRequest(SECRET, { method: 'POST', path: '/v1/zones', body }, 1_700_000_000_000) },
    });
    expect(response.status).toBe(201);
    expect((await fetch(`${address}/v1/zones`)).status).toBe(401);
  });
});
