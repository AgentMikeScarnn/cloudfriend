import * as http from 'http';

export type Labels = Readonly<Record<string, string>>;

export const DEFAULT_BUCKETS: readonly number[] = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
export const QUANTILES: readonly number[] = [0.5, 0.95, 0.99];

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function seriesKey(labels: Labels): string {
  const names = Object.keys(labels).sort();
  for (const name of names) {
    if (!LABEL.test(name)) throw new RangeError(`invalid label name "${name}"`);
  }
  return names.map((name) => `${name}="${escapeLabel(labels[name] ?? '')}"`).join(',');
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatNumber(value: number): string {
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return Number.isNaN(value) ? 'NaN' : String(value);
}

function line(name: string, key: string, value: number, extra = ''): string {
  const all = [key, extra].filter((part) => part !== '').join(',');
  return `${name}${all === '' ? '' : `{${all}}`} ${formatNumber(value)}`;
}

abstract class Metric {
  constructor(
    readonly name: string,
    readonly help: string,
  ) {
    if (!NAME.test(name)) throw new RangeError(`invalid metric name "${name}"`);
  }

  abstract readonly type: 'counter' | 'gauge' | 'histogram';
  abstract samples(): string[];

  expose(): string {
    const help = this.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
    return [`# HELP ${this.name} ${help}`, `# TYPE ${this.name} ${this.type}`, ...this.samples()].join('\n');
  }
}

/** Monotonic counter. Decrements are rejected. */
export class Counter extends Metric {
  readonly type = 'counter';
  private readonly series = new Map<string, number>();

  inc(labels: Labels = {}, amount = 1): void {
    if (!(amount >= 0)) throw new RangeError('a counter can only increase');
    const key = seriesKey(labels);
    this.series.set(key, (this.series.get(key) ?? 0) + amount);
  }

  value(labels: Labels = {}): number {
    return this.series.get(seriesKey(labels)) ?? 0;
  }

  samples(): string[] {
    return [...this.series].map(([key, value]) => line(this.name, key, value));
  }
}

/** Value that can move in both directions. */
export class Gauge extends Metric {
  readonly type = 'gauge';
  private readonly series = new Map<string, number>();

  set(value: number, labels: Labels = {}): void {
    this.series.set(seriesKey(labels), value);
  }

  inc(labels: Labels = {}, amount = 1): void {
    const key = seriesKey(labels);
    this.series.set(key, (this.series.get(key) ?? 0) + amount);
  }

  dec(labels: Labels = {}, amount = 1): void {
    this.inc(labels, -amount);
  }

  value(labels: Labels = {}): number {
    return this.series.get(seriesKey(labels)) ?? 0;
  }

  samples(): string[] {
    return [...this.series].map(([key, value]) => line(this.name, key, value));
  }
}

interface HistogramSeries {
  readonly counts: number[];
  sum: number;
  count: number;
}

/** Histogram with explicit upper bounds. An implicit +Inf bucket is always present. */
export class Histogram extends Metric {
  readonly type = 'histogram';
  readonly buckets: readonly number[];
  private readonly series = new Map<string, HistogramSeries>();

  constructor(name: string, help: string, buckets: readonly number[] = DEFAULT_BUCKETS) {
    super(name, help);
    if (buckets.length === 0) throw new RangeError('a histogram needs at least one bucket');
    for (let i = 0; i < buckets.length; i += 1) {
      const bound = buckets[i] as number;
      if (!Number.isFinite(bound) || (i > 0 && bound <= (buckets[i - 1] as number))) {
        throw new RangeError('histogram buckets must be finite and strictly increasing');
      }
    }
    this.buckets = [...buckets];
  }

  observe(value: number, labels: Labels = {}): void {
    if ('le' in labels) throw new RangeError('"le" is reserved for histogram buckets');
    const key = seriesKey(labels);
    let series = this.series.get(key);
    if (series === undefined) {
      series = { counts: new Array<number>(this.buckets.length + 1).fill(0), sum: 0, count: 0 };
      this.series.set(key, series);
    }
    let index = this.buckets.findIndex((bound) => value <= bound);
    if (index === -1) index = this.buckets.length;
    series.counts[index] = (series.counts[index] ?? 0) + 1;
    series.sum += value;
    series.count += 1;
  }

  /** Start a timer; the returned function records the elapsed seconds and returns them. */
  startTimer(labels: Labels = {}): () => number {
    const started = process.hrtime.bigint();
    return () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      this.observe(seconds, labels);
      return seconds;
    };
  }

  count(labels: Labels = {}): number {
    return this.series.get(seriesKey(labels))?.count ?? 0;
  }

  /**
   * Estimate a quantile by linear interpolation inside the bucket holding the target rank.
   * Observations above the last bound are reported as that bound. Returns NaN with no observations.
   */
  quantile(q: number, labels: Labels = {}): number {
    if (!(q >= 0 && q <= 1)) throw new RangeError('quantile must be within [0, 1]');
    const series = this.series.get(seriesKey(labels));
    return series === undefined ? NaN : this.estimate(series, q);
  }

  private estimate(series: HistogramSeries, q: number): number {
    if (series.count === 0) return NaN;
    const rank = q * series.count;
    let cumulative = 0;
    for (let i = 0; i < this.buckets.length; i += 1) {
      const inBucket = series.counts[i] ?? 0;
      if (cumulative + inBucket >= rank && inBucket > 0) {
        const upper = this.buckets[i] as number;
        const lower = i === 0 ? Math.min(0, upper) : (this.buckets[i - 1] as number);
        return lower + ((upper - lower) * (rank - cumulative)) / inBucket;
      }
      cumulative += inBucket;
    }
    return this.buckets[this.buckets.length - 1] as number;
  }

  samples(): string[] {
    const out: string[] = [];
    for (const [key, series] of this.series) {
      let cumulative = 0;
      this.buckets.forEach((bound, i) => {
        cumulative += series.counts[i] ?? 0;
        out.push(line(`${this.name}_bucket`, key, cumulative, `le="${formatNumber(bound)}"`));
      });
      out.push(line(`${this.name}_bucket`, key, series.count, 'le="+Inf"'));
      out.push(line(`${this.name}_sum`, key, series.sum));
      out.push(line(`${this.name}_count`, key, series.count));
    }
    return out;
  }

  /** Gauge family `<name>_quantile` carrying p50, p95 and p99 for every series. */
  quantileExposition(): string {
    const name = `${this.name}_quantile`;
    const out = [`# HELP ${name} Quantiles estimated from ${this.name}`, `# TYPE ${name} gauge`];
    for (const [key, series] of this.series) {
      for (const q of QUANTILES) out.push(line(name, key, this.estimate(series, q), `quantile="${q}"`));
    }
    return out.join('\n');
  }
}

/** Holds metric families and renders them in the Prometheus text format (version 0.0.4). */
export class Registry {
  private readonly metrics = new Map<string, Metric>();

  private register<T extends Metric>(metric: T, kind: new (...args: never[]) => T): T {
    const existing = this.metrics.get(metric.name);
    if (existing === undefined) {
      this.metrics.set(metric.name, metric);
      return metric;
    }
    if (!(existing instanceof kind)) throw new Error(`metric "${metric.name}" is already registered as a ${existing.type}`);
    return existing;
  }

  counter(name: string, help: string): Counter {
    return this.register(new Counter(name, help), Counter);
  }

  gauge(name: string, help: string): Gauge {
    return this.register(new Gauge(name, help), Gauge);
  }

  histogram(name: string, help: string, buckets: readonly number[] = DEFAULT_BUCKETS): Histogram {
    return this.register(new Histogram(name, help, buckets), Histogram);
  }

  expose(): string {
    const blocks: string[] = [];
    for (const metric of this.metrics.values()) {
      blocks.push(metric.expose());
      if (metric instanceof Histogram) blocks.push(metric.quantileExposition());
    }
    return blocks.length === 0 ? '' : `${blocks.join('\n')}\n`;
  }
}

export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** Request listener answering `GET /metrics`; everything else is a 404. */
export function metricsHandler(registry: Registry): http.RequestListener {
  return (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname !== '/metrics' || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
      return;
    }
    const body = registry.expose();
    res.writeHead(200, { 'content-type': CONTENT_TYPE, 'content-length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
}

/** Start an HTTP server exposing the registry at `/metrics`. Resolves once it is listening. */
export function serveMetrics(registry: Registry, port: number, host = '0.0.0.0'): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(metricsHandler(registry));
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
