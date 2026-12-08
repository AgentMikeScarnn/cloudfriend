# edge

TLS terminating reverse proxy. Source: `packages/edge/src`.

## Listener

`http2.createSecureServer` with `allowHTTP1`, so HTTP/2 and HTTP/1.1 clients share one port.
TLS 1.2 is the minimum. The SNI callback (`CertStore.sniCallback`) picks a certificate by server
name:

| Server name | Certificate |
| --- | --- |
| zone with `tls.certFile` / `tls.keyFile` | those PEM files |
| any other configured zone | self signed, generated when the configuration is applied |
| unknown name | self signed for `edge.cloudfriend.invalid` |

## Request pipeline

Each stage is timed into `edge_stage_seconds{stage}`.

1. **match** – the `:authority` or `Host` value, without port, selects a zone. No zone: `421`.
2. **friendcheck** – `POST /__friendcheck/verify` is answered by the edge itself (see
   [friendcheck.md](friendcheck.md)) and never reaches an upstream.
3. **shield** – `Shield.inspect` (see [shield.md](shield.md)). `block` → `403`, `throttle` → `429`
   with `Retry-After`, `challenge` → `403` with `x-friendcheck: challenge` and either the HTML
   interstitial (when `Accept` contains `text/html`) or a JSON body `{ challenge, verify }`.
4. **route** – longest `pathPrefix` of the zone that matches on a segment boundary. None: `404`.
5. **upstream** or **compute** – see below.

## Upstream forwarding

`undici.request` through one shared `Agent`.

- Request headers: hop by hop headers, `Host` and any client supplied `x-forwarded-*` are dropped;
  the FriendCheck pass cookie is removed from `Cookie`; `x-forwarded-for`, `x-forwarded-proto` and
  `x-forwarded-host` are set by the edge.
- Request body: streamed. A declared `content-length` above the cap is refused with `413` before
  the upstream is contacted; an undeclared body is cut off by a counting stream with the same
  result. The cap is `route.maxBodyBytes`, else the edge default (1 MiB).
- Timeouts: `upstream.timeoutMs` (default 15 s) bounds the wait for response headers and the gap
  between body chunks. Timeout → `504`, connection failure → `502`.
- Response filter: hop by hop headers, `server` and `x-powered-by` are removed, the route's
  `responseHeaders.remove` and `.set` are applied, `server: cloudfriend` and
  `x-content-type-options: nosniff` are added. The body is streamed with a 64 MiB cap.

## Compute routes

A route with `workerCode` buffers the request body (same cap) and runs the handler in the
[compute](compute.md) pool. Timeout → `504`, queue full → `503`, any other failure → `502`.

## Configuration

`Edge.applyConfig(snapshot)` swaps the routing table atomically. `pollControl` fetches
`GET /v1/config` from the control API with a signed request every `intervalMs` and applies a
snapshot whose `version` changed. A failed poll keeps the current configuration. A zone whose
shield policy does not compile keeps its previous policy.

## Metrics

`edge_requests_total{zone,status}`, `edge_shield_decisions_total{zone,action}`,
`edge_stage_seconds{stage}` (+ `_quantile`), `edge_requests_in_flight`, `edge_config_version`.

## Process

`cloudfriend-edge` reads `CONTROL_URL`, `CONTROL_SECRET`, `FRIENDCHECK_SECRET` (required) and
`PORT` (8443), `METRICS_PORT` (9100), `FRIENDCHECK_DIFFICULTY` (16), `MAX_BODY_BYTES`,
`UPSTREAM_TIMEOUT_MS`, `POLL_INTERVAL_MS`.

## Limits

One edge process holds its own counters, ban list and spent challenge nonces; several edges do not
share them. The client address is the TCP peer address; the edge does not trust forwarding headers.
