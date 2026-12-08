# dns

Resolver with DNS over HTTPS and DNS over TLS front ends. Source: `packages/dns/src`.

## Resolution order

`Resolver.resolve(query)` takes and returns wire format messages.

1. Not a query, or not exactly one question → `FORMERR`. Opcode other than QUERY → `NOTIMP`.
2. **Zone**: the configured zone with the longest origin containing the name answers
   authoritatively (`AA` set). A `CNAME` is followed inside the zone. No record of any type at the
   name → `NXDOMAIN`; other types only → empty `NOERROR`.
3. **Cache**: key is lower case name, type and class.
4. **Upstream**: the query is forwarded with a fresh random id.
5. Every upstream failed → `SERVFAIL`.

## Cache

A response is cached for the smallest TTL among its answers, capped at `maxTtl` (86 400 s).
Responses without answers are cached for `negativeTtl` (30 s). Truncated responses and codes other
than `NOERROR` / `NXDOMAIN` are not cached. On a hit every TTL in the stored message is reduced by
the entry's age and the id is rewritten. Least recently used entries are evicted past `maxEntries`.

## Upstreams

Tried in order over UDP, each with its own timeout (`timeoutMs`, default 2 s); a timeout or socket
error moves on to the next one. A truncated UDP answer is retried over TCP against the same
upstream. The echoed question must match the one asked.

## Zone files

One record per line:

```
$ORIGIN cloudfriend.test.
$TTL 300
@        IN NS    ns1
app      60 IN A  127.0.0.1
www      IN CNAME app
@        IN TXT   "hello" "world"
```

Supported types: `A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`. `@` is the origin, names without a
trailing dot are relative, a line starting with white space reuses the previous owner, `;` starts
a comment. Errors are `ZoneParseError` with the line number.

## DoH (RFC 8484)

- `GET /dns-query?dns=<base64url of the query>`
- `POST /dns-query` with `content-type: application/dns-message` and the query as body

Response: `200`, `application/dns-message`, `cache-control: max-age=<smallest answer TTL>`.
Errors: `400` missing or malformed parameter, `405` other methods, `413` body over 65 535 bytes,
`415` other content types, `404` other paths.

## DoT (RFC 7858)

TLS 1.2 or newer. Each message is prefixed by its length as two bytes; several queries may share a
connection and are answered in order. Idle connections close after 10 s.

## Process

`cloudfriend-dns` reads `DOH_PORT` (8053), `DOT_PORT` (853), `ZONE_FILES` (comma separated),
`UPSTREAMS` (`host:port` list), `UPSTREAM_TIMEOUT_MS`, `TLS_KEY_FILE` + `TLS_CERT_FILE` (else a
self signed certificate for `TLS_NAMES`), `METRICS_PORT` (9153). Metric:
`dns_queries_total{source}` with source `zone`, `cache`, `upstream` or `error`.

## Limits

No DNSSEC validation, no plain UDP or TCP listener, no SOA in negative answers, no zone transfer.
