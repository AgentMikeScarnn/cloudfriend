# control

Configuration API. Source: `packages/control/src`. Built on Fastify.

## Resources

| Resource | Fields |
| --- | --- |
| `zones` | `id`, `hostname`, `underAttack?`, `rateLimit?`, `ban?`, `tls?` |
| `upstreams` | `id`, `url` (http or https origin, no path), `timeoutMs?` |
| `routes` | `id`, `zoneId`, `pathPrefix`, exactly one of `upstreamId` / `workerCode`, `responseHeaders?`, `maxBodyBytes?` |
| `rules` | `id`, `zoneId`, `priority`, `action`, `when`, `throttle?`, `description?`, `enabled?` |

For each resource: `GET /v1/<name>`, `POST /v1/<name>`, `GET|PUT|DELETE /v1/<name>/{id}`.
`GET /v1/config` returns everything as one snapshot with a `version` that grows by one per
accepted write; rules are ordered by `priority`, then `id`.

The exact schemas are served at `GET /openapi.json` (OpenAPI 3.0.3, no signature needed), built
from the same JSON Schemas that validate request bodies. `GET /healthz` is open as well.

## Request signing

Every `/v1` request, reads included, carries three headers:

```
x-cloudfriend-timestamp: <unix seconds>
x-cloudfriend-nonce:     <16 to 128 characters of [A-Za-z0-9_-]>
x-cloudfriend-signature: hex( HMAC-SHA256( secret, canonical ) )

canonical = METHOD "\n" path-with-query "\n" timestamp "\n" nonce "\n" hex(SHA-256(body))
```

Verification order: headers present, headers well formed, timestamp within 60 seconds of the
server clock, signature equal (constant time), nonce not seen before. A nonce is remembered until
its timestamp leaves the skew window. Every failure is `401` with `error` set to
`signature_missing`, `signature_malformed`, `signature_skew`, `signature_mismatch` or
`signature_replay`.

The signature is checked over the raw body bytes before the body is parsed, so an unsigned request
is answered `401` regardless of its content. `signRequest(secret, { method, path, body })` produces
the headers.

## Status codes

| Code | Meaning |
| --- | --- |
| `400` | body is not JSON or does not match the schema (unknown fields are rejected, nothing is coerced) |
| `401` | signature not accepted |
| `404` | unknown id |
| `409` | id or host name already taken, or the item is still referenced |
| `422` | well formed but inconsistent: unknown zone or upstream, rule that does not compile, invalid URL or host name |

## Storage

In memory. With `DATA_FILE` the snapshot is written to that file after every write (temporary file
plus rename) and loaded on start.

## Process

`cloudfriend-control` reads `CONTROL_SECRET` (required, at least 16 bytes), `PORT` (8080), `HOST`,
`DATA_FILE`, `LOG_REQUESTS=1`.

## Limits

One shared secret, no per client keys or roles. The nonce cache lives in the process, so replay
protection does not span several control instances.
