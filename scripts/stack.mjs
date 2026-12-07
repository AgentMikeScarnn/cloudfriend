#!/usr/bin/env node
// Runs the whole stack in one process without Docker: sample upstream, control, edge and dns.
// With --smoke it then runs scripts/smoke.mjs against it and exits with that result.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createControlApp } from '@cloudfriend/control';
import { Resolver, devCertificate, parseZone, startDns } from '@cloudfriend/dns';
import { Edge, pollControl } from '@cloudfriend/edge';
import { DEFAULT_SERVER_CONFIG, createOriginApp } from '@cloudfriend/fixtures';
import { serveMetrics } from '@cloudfriend/telemetry';

const env = (name, fallback) => process.env[name] ?? fallback;
const ports = {
  upstream: Number(env('UPSTREAM_PORT', 9000)),
  control: Number(env('CONTROL_PORT', 8080)),
  edge: Number(env('EDGE_PORT', 8443)),
  metrics: Number(env('METRICS_PORT', 9100)),
  doh: Number(env('DOH_PORT', 8053)),
  dot: Number(env('DOT_PORT', 8853)),
};
const secret = env('CONTROL_SECRET', 'cloudfriend-dev-secret-change-me');
const friendcheckSecret = env('FRIENDCHECK_SECRET', 'cloudfriend-dev-friendcheck-secret');
const host = '127.0.0.1';

const origin = createOriginApp({
  ...DEFAULT_SERVER_CONFIG,
  fixturesDir: fileURLToPath(new URL('../packages/fixtures/sample', import.meta.url)),
  logLevel: 'warn',
});
const originListener = await new Promise((resolve) => {
  const listener = origin.app.listen(ports.upstream, host, () => resolve(listener));
});

const control = createControlApp({ secret });
await control.app.listen({ port: ports.control, host });

const edge = new Edge({
  friendcheckSecret,
  log: (entry) => process.stdout.write(`edge ${JSON.stringify(entry)}\n`),
});
const poller = pollControl((snapshot) => edge.applyConfig(snapshot), {
  url: `http://${host}:${ports.control}`,
  secret,
  intervalMs: 500,
  onError: (error) => process.stderr.write(`edge: config poll failed: ${error.message}\n`),
});
await edge.listen(ports.edge, host);
const metrics = await serveMetrics(edge.registry, ports.metrics, host);

const zone = parseZone(fs.readFileSync(new URL('../packages/dns/zones/cloudfriend.test.zone', import.meta.url), 'utf8'));
const dns = await startDns({
  resolver: new Resolver({ zones: [zone], upstreams: [{ host: '9.9.9.9', port: 53 }], registry: edge.registry }),
  host,
  dohPort: ports.doh,
  dotPort: ports.dot,
  tls: devCertificate(['localhost']),
});

process.stdout.write(
  [
    'cloudfriend stack is up',
    `  edge      https://${host}:${ports.edge}   (send Host: app.cloudfriend.test)`,
    `  control   http://${host}:${ports.control}   (OpenAPI at /openapi.json)`,
    `  upstream  http://${host}:${ports.upstream}`,
    `  metrics   http://${host}:${ports.metrics}/metrics`,
    `  dns       DoH https://${host}:${ports.doh}/dns-query, DoT ${host}:${ports.dot}`,
    '',
  ].join('\n'),
);

async function shutdown(code) {
  poller.stop();
  metrics.close();
  origin.server.close();
  originListener.close();
  await Promise.all([edge.close(), control.app.close(), dns.close()]);
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

if (process.argv.includes('--smoke')) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./smoke.mjs', import.meta.url))], {
    stdio: 'inherit',
    env: {
      ...process.env,
      CONTROL_SECRET: secret,
      EDGE_URL: `https://${host}:${ports.edge}`,
      CONTROL_URL: `http://${host}:${ports.control}`,
      UPSTREAM_URL: `http://${host}:${ports.upstream}`,
      DOH_URL: `https://${host}:${ports.doh}/dns-query`,
      EDGE_METRICS_URL: `http://${host}:${ports.metrics}/metrics`,
    },
  });
  child.on('exit', (code) => void shutdown(code ?? 1));
}
