import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTENT_TYPE, Registry, serveMetrics } from '@cloudfriend/telemetry';
import type * as http from 'http';

describe('exposition format', () => {
  it('renders counters, gauges and cumulative histogram buckets', () => {
    const registry = new Registry();
    const requests = registry.counter('edge_requests_total', 'Requests seen');
    requests.inc({ zone: 'a', status: '200' });
    requests.inc({ status: '200', zone: 'a' }, 2);
    requests.inc({ zone: 'b "quoted"', status: '403' });
    registry.gauge('pool_workers', 'Live workers').set(4);
    const latency = registry.histogram('stage_seconds', 'Stage latency', [0.1, 0.5, 1]);
    for (const value of [0.05, 0.05, 0.3, 0.7, 4]) latency.observe(value, { stage: 'shield' });

    const text = registry.expose();
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.trimEnd().split('\n');
    expect(lines).toContain('# HELP edge_requests_total Requests seen');
    expect(lines).toContain('# TYPE edge_requests_total counter');
    expect(lines).toContain('edge_requests_total{status="200",zone="a"} 3');
    expect(lines).toContain('edge_requests_total{status="403",zone="b \\"quoted\\""} 1');
    expect(lines).toContain('# TYPE pool_workers gauge');
    expect(lines).toContain('pool_workers 4');
    expect(lines).toContain('# TYPE stage_seconds histogram');
    expect(lines).toContain('stage_seconds_bucket{stage="shield",le="0.1"} 2');
    expect(lines).toContain('stage_seconds_bucket{stage="shield",le="0.5"} 3');
    expect(lines).toContain('stage_seconds_bucket{stage="shield",le="1"} 4');
    expect(lines).toContain('stage_seconds_bucket{stage="shield",le="+Inf"} 5');
    expect(lines).toContain('stage_seconds_count{stage="shield"} 5');
    expect(lines.find((entry) => entry.startsWith('stage_seconds_sum'))).toMatch(/ 5\.1\d*$/);
    for (const entry of lines) {
      expect(entry).toMatch(/^(# (HELP|TYPE) [a-zA-Z_:][a-zA-Z0-9_:]* .+|[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? \S+)$/);
    }
  });

  it('derives p50, p95 and p99 from the buckets', () => {
    const registry = new Registry();
    const histogram = registry.histogram('latency', 'Latency', [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    for (let value = 1; value <= 100; value += 1) histogram.observe(value);
    expect(histogram.quantile(0.5)).toBeCloseTo(50, 5);
    expect(histogram.quantile(0.95)).toBeCloseTo(95, 5);
    expect(histogram.quantile(0.99)).toBeCloseTo(99, 5);
    expect(Number.isNaN(histogram.quantile(0.5, { other: 'series' }))).toBe(true);
    const text = registry.expose();
    expect(text).toContain('# TYPE latency_quantile gauge');
    expect(text).toContain('latency_quantile{quantile="0.5"} 50');
    expect(text).toContain('latency_quantile{quantile="0.99"} 99');
  });

  it('rejects misuse instead of emitting an invalid family', () => {
    const registry = new Registry();
    expect(() => registry.counter('bad name', 'x')).toThrow(RangeError);
    expect(() => registry.counter('ok', 'x').inc({}, -1)).toThrow(RangeError);
    expect(() => registry.histogram('h', 'x', [2, 1])).toThrow(RangeError);
    expect(() => registry.gauge('ok', 'x')).toThrow(/already registered/);
    expect(registry.counter('ok', 'again')).toBe(registry.counter('ok', 'x'));
  });
});

describe('/metrics endpoint', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  it('serves the registry over HTTP with the Prometheus content type', async () => {
    const registry = new Registry();
    registry.counter('hits_total', 'Hits').inc();
    server = await serveMetrics(registry, 0, '127.0.0.1');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${base}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(CONTENT_TYPE);
    expect(await response.text()).toContain('hits_total 1\n');
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });
});
