#!/usr/bin/env node
import { serveMetrics } from '@cloudfriend/telemetry';
import { Edge } from './edge';
import { pollControl } from './poll';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const edge = new Edge({
    friendcheckSecret: required('FRIENDCHECK_SECRET'),
    difficulty: Number(process.env.FRIENDCHECK_DIFFICULTY ?? 16),
    maxBodyBytes: Number(process.env.MAX_BODY_BYTES ?? 1 << 20),
    upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS ?? 15000),
    log: (entry) => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`),
  });
  const poller = pollControl((snapshot) => edge.applyConfig(snapshot), {
    url: required('CONTROL_URL'),
    secret: required('CONTROL_SECRET'),
    intervalMs: Number(process.env.POLL_INTERVAL_MS ?? 2000),
    onError: (error) => process.stderr.write(`edge: config poll failed: ${error.message}\n`),
  });
  const port = Number(process.env.PORT ?? 8443);
  const metricsPort = Number(process.env.METRICS_PORT ?? 9100);
  await edge.listen(port);
  const metrics = await serveMetrics(edge.registry, metricsPort);
  process.stdout.write(`edge: HTTPS on :${port}, metrics on :${metricsPort}/metrics\n`);

  const shutdown = (): void => {
    poller.stop();
    metrics.close();
    void edge.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(`edge failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
