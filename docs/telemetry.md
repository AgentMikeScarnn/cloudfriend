# telemetry

Metrics registry and Prometheus exposition. Source: `packages/telemetry/src`. No dependencies.

## Metric types

| Type | Operations |
| --- | --- |
| `Counter` | `inc(labels?, amount?)`; a negative amount throws |
| `Gauge` | `set(value, labels?)`, `inc`, `dec` |
| `Histogram` | `observe(value, labels?)`, `startTimer(labels?)`, `quantile(q, labels?)` |

`Registry.counter`, `.gauge` and `.histogram(name, help, buckets)` create a family or return the
existing one; asking for an existing name with another type throws. Metric and label names are
validated against the Prometheus grammar. `le` is reserved on histograms.

## Histograms

Buckets are explicit, finite, strictly increasing upper bounds; a `+Inf` bucket is implicit.

`quantile(q)` finds the bucket containing rank `q × count` and interpolates linearly inside it,
taking the previous bound (or 0 for the first bucket) as the lower edge. Observations above the
last bound are reported as that bound. With no observations the result is `NaN`.

## Exposition

`Registry.expose()` renders text format 0.0.4:

```
# HELP edge_stage_seconds Time spent in each pipeline stage
# TYPE edge_stage_seconds histogram
edge_stage_seconds_bucket{stage="shield",le="0.001"} 41
edge_stage_seconds_bucket{stage="shield",le="+Inf"} 42
edge_stage_seconds_sum{stage="shield"} 0.0123
edge_stage_seconds_count{stage="shield"} 42
# HELP edge_stage_seconds_quantile Quantiles estimated from edge_stage_seconds
# TYPE edge_stage_seconds_quantile gauge
edge_stage_seconds_quantile{stage="shield",quantile="0.5"} 0.0005
edge_stage_seconds_quantile{stage="shield",quantile="0.95"} 0.00095
edge_stage_seconds_quantile{stage="shield",quantile="0.99"} 0.00099
```

Labels are sorted by name and escaped (`\\`, `\"`, `\n`). Bucket counts are cumulative. Every
histogram is followed by a `<name>_quantile` gauge family carrying p50, p95 and p99 per series.

## HTTP

`metricsHandler(registry)` answers `GET /metrics` with
`content-type: text/plain; version=0.0.4; charset=utf-8` and `404` for everything else.
`serveMetrics(registry, port, host?)` starts a server with that handler.
