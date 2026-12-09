# Cloudfriend

Cloudfriend is a self-hosted edge security stack: a TLS reverse proxy with a WAF, bot checks, DNS, sandboxed compute and metrics.

It is a TypeScript monorepo of nine packages that run on one machine with one command and no
external accounts. Every component in the table below is a directory in this repository with its
own tests and its own protocol spec.

## Components

| Component | Package | What it does | Spec |
| --- | --- | --- | --- |
| Edge | [`packages/edge`](packages/edge) | HTTP/2 and HTTP/1.1 TLS reverse proxy. Per zone certificates through SNI, the request pipeline, streamed upstream forwarding with body caps and timeouts, response filters. | [docs/edge.md](docs/edge.md) |
| Control | [`packages/control`](packages/control) | API for zones, routes, rules and upstreams. Every request is HMAC signed with a nonce and a 60 second window. OpenAPI at `/openapi.json`. | [docs/control.md](docs/control.md) |
| FriendShield | [`packages/shield`](packages/shield) | Rules compiled from JSON, sliding window and token bucket rate limits, a ban list with TTL, under attack mode. Actions: allow, block, challenge, throttle, log. | [docs/shield.md](docs/shield.md) |
| FriendCheck | [`packages/friendcheck`](packages/friendcheck) | Request signal scoring and a signed, single use proof of work challenge with a pass cookie. | [docs/friendcheck.md](docs/friendcheck.md) |
| FriendQuantum | [`packages/pq`](packages/pq) | Hybrid X25519 + ML-KEM-768 key agreement and an AES-256-GCM record layer with rekeying, over a raw socket. | [docs/pq.md](docs/pq.md) |
| DNS | [`packages/dns`](packages/dns) | DNS over HTTPS and DNS over TLS resolver with zone files, a TTL cache and upstream fallback. | [docs/dns.md](docs/dns.md) |
| Compute | [`packages/compute`](packages/compute) | Fixed size worker thread pool. Each request runs in a fresh frozen `vm` context with a wall clock limit and byte budgets. | [docs/compute.md](docs/compute.md) |
| Fixtures | [`packages/fixtures`](packages/fixtures) | Origin adapter serving responses from files on disk with hot reload. The sample upstream of the local stack. | [docs/fixtures.md](docs/fixtures.md) |
| Telemetry | [`packages/telemetry`](packages/telemetry) | Counters, gauges and histograms with p50/p95/p99, exposed at `/metrics` in the Prometheus text format. | [docs/telemetry.md](docs/telemetry.md) |

`assets/friendcheck/` holds the FriendCheck mascot artwork (frames, gestures, mockups, originals).
The shipped challenge page does not use it yet.

## How a request flows

```
client ──TLS──▶ edge ── match zone ── shield ── route ──▶ upstream (fixtures or your origin)
                  │                     │          └────▶ compute handler
                  │                     └─ friendcheck: score signals, issue or verify a challenge
                  └─ polls control for signed configuration, records telemetry per stage
```

## Quick start

Requires Node.js 24.7 or newer (ML-KEM in `node:crypto`).

```sh
npm ci
npm run build
npm test
```

Run the whole stack in one process, no Docker needed:

```sh
npm run up:local      # edge :8443, control :8080, upstream :9000, metrics :9100, DoH :8053, DoT :8853
npm run smoke         # in a second terminal
```

or start it, run the smoke test against it and stop again:

```sh
npm run smoke:local
```

With Docker:

```sh
make up       # edge, control, dns, sample upstream and a load generator
make smoke    # seeds config through the signed API, then checks 200, 403, 429 and a challenge round trip
make down
```

The smoke test prints one line per check:

```
PASS  unsigned config write is rejected with 401
PASS  clean request returns 200
PASS  rule-blocked request returns 403
PASS  burst returns 429
PASS  challenge round trip succeeds
PASS  compute route answers from the worker pool
PASS  DoH resolves the sample zone
PASS  edge exports stage histograms
```

### Try it by hand

After the smoke test has seeded the configuration:

```sh
# clean request
curl -k --resolve app.cloudfriend.test:8443:127.0.0.1 https://app.cloudfriend.test:8443/ \
  -H 'accept-language: en'

# blocked by a rule
curl -k --resolve app.cloudfriend.test:8443:127.0.0.1 https://app.cloudfriend.test:8443/admin \
  -H 'accept-language: en' -i

# under attack zone: answers with a FriendCheck challenge
curl -k --resolve guarded.cloudfriend.test:8443:127.0.0.1 https://guarded.cloudfriend.test:8443/ \
  -H 'accept-language: en' -i

curl http://127.0.0.1:9100/metrics
curl http://127.0.0.1:8080/openapi.json
```

`curl` sends `user-agent` and `accept` on its own; without the `accept-language` header its
anomaly score is still below the blocking threshold, but a client that sends no browser headers at
all is blocked outright.

## Configuration

Configuration lives in the control API and is written with signed requests. The edge polls
`GET /v1/config` and applies a new snapshot without restarting. `scripts/smoke.mjs` is a complete
example of signing and seeding; `signRequest` from `@cloudfriend/control` builds the headers.

The secrets in `docker-compose.yml` and `scripts/stack.mjs` are development defaults. Set
`CONTROL_SECRET` and `FRIENDCHECK_SECRET` for anything else.

## Scope

What this repository is, stated plainly:

- A single node stack. There is no global network, no anycast and no content cache. State such as
  rate limit counters, bans and spent challenge nonces is held per process.
- Bot detection is a set of documented header and TLS heuristics plus proof of work. There is no
  machine learning model.
- The post quantum transport is a protocol of its own between two Cloudfriend endpoints. The edge's
  client facing TLS is standard TLS from Node.js.
- Compute handlers are synchronous functions without I/O, isolated with `vm` inside worker threads.
  Node does not consider `vm` a security boundary; see [docs/compute.md](docs/compute.md).
- Nothing here has had an external security review. Each spec ends with a Limits section.

## Repository layout

```
packages/     the nine packages above, each with src/, test/ and a package.json at 0.4.0
docs/         one protocol spec per package
scripts/      stack.mjs (Docker-free runner), smoke.mjs, loadgen.mjs
assets/       FriendCheck artwork
```

Packages depend on each other only through workspace dependencies and public entry points.

## Development

```sh
npm run build   # tsc -b over all packages (strict)
npm run lint    # eslint, then a type check of the tests
npm test        # build, then vitest; tests use the packages' public entry points
```

## License

MIT, see [LICENSE](LICENSE). The fixtures package is derived from an MIT licensed project whose
copyright notice is retained there.
