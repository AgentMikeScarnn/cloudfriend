#!/usr/bin/env node
import * as fs from 'fs';
import { Registry, serveMetrics } from '@cloudfriend/telemetry';
import { Resolver } from './resolver';
import type { Upstream } from './resolver';
import { devCertificate, startDns } from './server';
import type { TlsMaterial } from './server';
import { parseZone } from './zone';

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');
}

function parseUpstream(value: string): Upstream {
  const at = value.lastIndexOf(':');
  const hasPort = at > 0 && !value.endsWith(']') && value.indexOf(':') === at;
  const host = (hasPort ? value.slice(0, at) : value).replace(/^\[|\]$/g, '');
  return { host, port: hasPort ? Number(value.slice(at + 1)) : 53 };
}

async function main(): Promise<void> {
  const registry = new Registry();
  const zones = list(process.env.ZONE_FILES).map((file) => parseZone(fs.readFileSync(file, 'utf8')));
  const upstreams = list(process.env.UPSTREAMS ?? '9.9.9.9:53,8.8.8.8:53').map(parseUpstream);
  const resolver = new Resolver({ zones, upstreams, timeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS ?? 2000), registry });

  const keyFile = process.env.TLS_KEY_FILE;
  const certFile = process.env.TLS_CERT_FILE;
  const material: TlsMaterial =
    keyFile !== undefined && certFile !== undefined
      ? { key: fs.readFileSync(keyFile, 'utf8'), cert: fs.readFileSync(certFile, 'utf8') }
      : devCertificate(list(process.env.TLS_NAMES ?? 'localhost,dns'));

  const dohPort = Number(process.env.DOH_PORT ?? 8053);
  const dotPort = Number(process.env.DOT_PORT ?? 853);
  const servers = await startDns({ resolver, dohPort, dotPort, tls: material });
  const metrics = await serveMetrics(registry, Number(process.env.METRICS_PORT ?? 9153));
  process.stdout.write(
    `dns: DoH on :${dohPort}/dns-query, DoT on :${dotPort}, ${zones.length} zone(s), upstreams ${upstreams.map((u) => `${u.host}:${u.port}`).join(', ')}\n`,
  );

  const shutdown = (): void => {
    metrics.close();
    void servers.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(`dns failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
