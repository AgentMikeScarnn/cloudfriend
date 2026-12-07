#!/usr/bin/env node
// End to end smoke test. Seeds configuration through the signed control API, waits for the edge
// to pick it up, then proves: clean request 200, rule block 403, burst 429, challenge round trip.
import http2 from 'node:http2';
import https from 'node:https';
import { signRequest } from '@cloudfriend/control';
import { solveChallenge } from '@cloudfriend/friendcheck';

const EDGE_URL = process.env.EDGE_URL ?? 'https://127.0.0.1:8443';
const CONTROL_URL = process.env.CONTROL_URL ?? 'http://127.0.0.1:8080';
const UPSTREAM_URL = process.env.UPSTREAM_URL ?? 'http://127.0.0.1:9000';
const SECRET = process.env.CONTROL_SECRET ?? 'cloudfriend-dev-secret-change-me';
const DOH_URL = process.env.DOH_URL;
const METRICS_URL = process.env.EDGE_METRICS_URL;

const APP = 'app.cloudfriend.test';
const GUARDED = 'guarded.cloudfriend.test';
const BROWSER = {
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  accept: 'application/json',
  'accept-language': 'en-US,en;q=0.5',
  'accept-encoding': 'identity',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}\n`);
}

async function control(method, path, body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { ...signRequest(SECRET, { method, path, body: payload }) };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${CONTROL_URL}${path}`, { method, body: payload, headers });
  return response.status;
}

/** Create the resource, or replace it when it already exists, so the smoke test can be rerun. */
async function upsert(kind, item) {
  let status = await control('POST', `/v1/${kind}`, item);
  if (status === 409) status = await control('PUT', `/v1/${kind}/${item.id}`, item);
  if (status !== 200 && status !== 201) throw new Error(`could not write ${kind}/${item.id}: control answered ${status}`);
}

function request(host, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const session = http2.connect(EDGE_URL, { rejectUnauthorized: false, servername: host });
    session.on('error', reject);
    const stream = session.request({ ':method': method, ':path': path, ':authority': host, ...BROWSER, ...headers });
    let responseHeaders = {};
    const chunks = [];
    stream.on('response', (received) => {
      responseHeaders = received;
    });
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      session.close();
      resolve({ status: Number(responseHeaders[':status']), headers: responseHeaders, body: Buffer.concat(chunks).toString('utf8') });
    });
    stream.on('error', reject);
    stream.end(body);
  });
}

async function waitFor(description, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    try {
      if (await probe()) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}${last === '' ? '' : `: ${last}`}`);
    await sleep(500);
  }
}

async function seed() {
  await upsert('zones', { id: 'app', hostname: APP });
  await upsert('zones', { id: 'guarded', hostname: GUARDED, underAttack: true });
  await upsert('upstreams', { id: 'sample', url: UPSTREAM_URL });
  await upsert('routes', { id: 'app-root', zoneId: 'app', pathPrefix: '/', upstreamId: 'sample' });
  await upsert('routes', { id: 'guarded-root', zoneId: 'guarded', pathPrefix: '/', upstreamId: 'sample' });
  await upsert('routes', {
    id: 'app-hello',
    zoneId: 'app',
    pathPrefix: '/hello',
    workerCode: "(request) => ({ status: 200, body: { hello: 'from the edge', url: request.url } })",
  });
  await upsert('rules', { id: 'block-admin', zoneId: 'app', priority: 10, action: 'block', when: { pathRegex: '^/admin' } });
  await upsert('rules', {
    id: 'throttle-limited',
    zoneId: 'app',
    priority: 20,
    action: 'throttle',
    when: { pathRegex: '^/limited' },
    throttle: { limit: 5, windowMs: 60000 },
  });
}

async function main() {
  await waitFor('the control API', async () => (await fetch(`${CONTROL_URL}/healthz`)).ok);
  check('unsigned config write is rejected with 401', (await fetch(`${CONTROL_URL}/v1/zones`, { method: 'POST', body: '{}' })).status === 401);
  await seed();
  await waitFor('the edge to serve the seeded zones', async () => (await request(APP, '/')).status === 200 && (await request(GUARDED, '/')).status === 403);

  const clean = await request(APP, '/');
  check('clean request returns 200', clean.status === 200, `status ${clean.status}`);

  const blocked = await request(APP, '/admin');
  check('rule-blocked request returns 403', blocked.status === 403 && blocked.body.includes('block-admin'), `status ${blocked.status}`);

  const burst = await Promise.all(Array.from({ length: 20 }, () => request(APP, '/limited')));
  const statuses = burst.map((answer) => answer.status);
  const throttled = statuses.filter((status) => status === 429).length;
  check('burst returns 429', throttled >= 15 && statuses.every((status) => status === 200 || status === 429), `${throttled} of 20 throttled`);

  const first = await request(GUARDED, '/');
  const offered = first.status === 403 && first.headers['x-friendcheck'] === 'challenge';
  let passed = false;
  let detail = `challenge status ${first.status}`;
  if (offered) {
    const { challenge, verify } = JSON.parse(first.body);
    const solved = await request(GUARDED, verify, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...challenge, counter: solveChallenge(challenge) }),
    });
    const cookie = String(solved.headers['set-cookie'] ?? '').split(';')[0];
    const after = await request(GUARDED, '/', { headers: { cookie } });
    passed = solved.status === 204 && after.status === 200;
    detail = `verify ${solved.status}, retry ${after.status}`;
  }
  check('challenge round trip succeeds', offered && passed, detail);

  const hello = await request(APP, '/hello');
  check('compute route answers from the worker pool', hello.status === 200 && hello.body.includes('from the edge'), `status ${hello.status}`);

  if (DOH_URL !== undefined) {
    const { encodeQuery, decodeMessage, formatAddress, TYPE } = await import('@cloudfriend/dns');
    const query = encodeQuery(0, APP, TYPE.A);
    const response = await new Promise((resolve, reject) => {
      https
        .get(`${DOH_URL}?dns=${query.toString('base64url')}`, { rejectUnauthorized: false }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        })
        .on('error', reject);
    });
    const answers = response.status === 200 ? decodeMessage(response.body).answers : [];
    check('DoH resolves the sample zone', answers.length === 1 && formatAddress(answers[0]) === '127.0.0.1', `status ${response.status}`);
  }
  if (METRICS_URL !== undefined) {
    const text = await (await fetch(METRICS_URL)).text();
    check('edge exports stage histograms', /edge_stage_seconds_bucket\{stage="shield",le="\+Inf"\} [1-9]/.test(text));
  }

  process.stdout.write(failures === 0 ? '\nsmoke: all checks passed\n' : `\nsmoke: ${failures} check(s) failed\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(`smoke: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
