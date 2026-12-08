# friendcheck (FriendCheck)

Bot detection signals and a proof of work challenge. Source: `packages/friendcheck/src`.

## Challenge

```
challenge = { nonce, difficulty, expiresAt, signature }
nonce      = 16 random bytes, base64url
signature  = base64url( HMAC-SHA256( secret, "challenge\n" nonce "\n" difficulty "\n" expiresAt "\n" binding ) )
```

`binding` is supplied by the caller; the edge uses the client address. The challenge lives for
`challengeTtlMs` (default 60 s).

## Proof

The client finds a non negative integer `counter` such that

```
SHA-256( nonce ":" counter )  has at least `difficulty` leading zero bits
```

and posts `{ nonce, difficulty, expiresAt, signature, counter }` as JSON to
`POST /__friendcheck/verify`. Expected work is `2^difficulty` hashes (default difficulty 16).
`solveChallenge` is the reference solver; `challengePage` is the HTML interstitial that does the
same with WebCrypto and reloads the page on success.

## Verification

`FriendCheck.verify` checks, in order: field types, signature (constant time, so difficulty, expiry
and binding cannot be altered), expiry, single use, proof. Failure reasons: `malformed`,
`bad_signature`, `expired`, `replayed`, `bad_proof`. A nonce is marked spent only by a correct
proof and is forgotten once the challenge has expired.

## Pass token

```
pass   = expiresAt "." base64url( HMAC-SHA256( secret, "pass\n" expiresAt "\n" binding ) )
cookie = friendcheck_pass=<pass>; Path=/; Max-Age=<ttl>; HttpOnly; Secure; SameSite=Lax
```

Default lifetime 30 minutes. A pass is only valid for the binding it was issued to.

## Signals

`extractSignals(req)` reads the header map, the header order from `rawHeaders`, and the TLS version
and cipher from the `TLSSocket`. `SignalScorer.score` adds weights:

| Reason | Weight |
| --- | --- |
| `missing_user_agent` | 30 |
| `missing_accept`, `missing_accept_language` | 15 each |
| `missing_accept_encoding` | 10 |
| `accept_language_malformed` (not a list of language ranges with optional q) | 20 |
| `header_order_changed` (order differs from the client's previous request) | 20 |
| `tls_legacy_version` (below TLS 1.2) | 25 |
| `tls_weak_cipher` (no AEAD) | 15 |
| `sec_fetch_incomplete` (some `sec-fetch-*` headers without site or mode) | 20 |
| `sec_fetch_contradiction` (invalid value, `dest: document` without `mode: navigate`, …) | 25 |
| `sec_fetch_expected` (Chromium user agent over TLS without any `sec-fetch-*`) | 15 |

The score is capped at 100. At or above `blockThreshold` (default 70) the shield blocks without
offering a challenge. Header order is compared on a fingerprint that ignores pseudo headers and
headers that come and go between requests (`cookie`, `content-type`, `referer`, …); the last
fingerprint of up to 10 000 clients is kept.

## Limits

These are heuristics over what a client chooses to send. A client that copies a browser's headers
scores 0 and is then only slowed down by the proof of work. Spent nonces and header order history
are per process.
