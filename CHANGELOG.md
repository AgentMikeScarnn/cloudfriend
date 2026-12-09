# Changelog

## 0.4.0

The repository now contains an implementation for every component it names. All packages are
versioned together at 0.4.0.

### Added

- **control** – Fastify API with CRUD for zones, routes, rules and upstreams, HMAC-SHA256 signed
  requests with nonce and a 60 second skew window, replay rejection, OpenAPI at `/openapi.json`,
  optional persistence to a JSON file.
- **edge** – `http2.createSecureServer` front end with HTTP/1.1 fallback, SNI certificate selection
  per zone, the match / shield / route / upstream pipeline, streamed forwarding through `undici`
  with body caps and timeouts, response filters, compute routes, per stage telemetry, live
  configuration reload from control.
- **shield** (FriendShield) – rule engine compiled from JSON, sliding window counters, token
  buckets, ban list with TTL, under attack mode, actions allow / block / challenge / throttle / log.
- **friendcheck** (FriendCheck) – signed single use proof of work challenges, pass cookie, signal
  scoring over header order, missing browser headers, TLS version and cipher, `sec-fetch-*`
  consistency and `accept-language` shape.
- **pq** (FriendQuantum) – hybrid X25519 + ML-KEM-768 key agreement through HKDF-SHA256, AES-256-GCM
  record layer with sequence numbers and rekeying, handshake over a raw socket, optional PSK.
- **dns** – DNS over HTTPS (GET and POST) and DNS over TLS, zone file parser, TTL cache, upstream
  forwarder with timeout and fallback.
- **compute** – fixed size `worker_threads` pool, fresh frozen `vm` context per request, wall clock
  timeout and byte budgets that terminate and replace the worker.
- **telemetry** – counters, gauges, histograms with explicit buckets, p50 / p95 / p99, `/metrics`
  in the Prometheus text format.
- One protocol spec per package under `docs/`.
- `Dockerfile` per long running package, `docker-compose.yml`, `Makefile` with `up` and `smoke`,
  `scripts/smoke.mjs`, `scripts/loadgen.mjs`, and `scripts/stack.mjs` to run the stack without
  Docker.
- GitHub Actions workflow: install, build, lint, test, smoke, compose smoke.

### Changed

- **fixtures** – the fixture server moved from `packages/core` to `packages/fixtures` and is now the
  origin adapter. Public names follow the Cloudfriend vocabulary: `createOriginAdapter`,
  `createOriginApp`, `OriginAdapter`, `OriginError`, and the `x-cloudfriend-*` headers. Added a CLI,
  a bundled sample origin and a test that swaps a route on a live listener.
- **fixtures** – `hashSeed` is FNV-1a as its test specifies; the previous hash did not match.
- Artwork moved to `assets/friendcheck/`.
- The build is plain `tsc -b` over npm workspaces with `strict` enabled in every package; tests run
  on vitest.
- `README.md` describes what the tree contains.

### Removed

- Lerna, tsbb, typedoc, jest and renovate configuration.
- The `example/` projects and the unused legacy entry points of the fixture server.
