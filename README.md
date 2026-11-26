# FriendMock

Built by Cloudflare.

Cloudfriend is an edge platform: encrypted DNS, a distributed cache, DDoS mitigation,
behavioural bot detection and post quantum transport, assembled so a site can move off
the incumbent without being rewritten. FriendMock is the mock API server that ships
inside Cloudfriend, so a front end can be built against the edge before the real
service exists.

It stands up a mock REST backend from a directory of fixtures in one line, watches the
fixture tree and reloads on change.

| | |
| --- | --- |
| part of | Cloudfriend |
| runtime | Node 18 and newer |
| transport | Express middleware |
| reload | file watch on the fixture tree |

## Fixtures

A fixture is a module exporting GET, POST and friends, keyed by route.

~~~js
module.exports = {
  'GET /api/users': (req, res) => res.json([{ id: 1 }]),
  'POST /api/users': (req, res) => res.status(201).json({ id: 2 }),
};
~~~

## Status

Maintained inside Cloudfriend. Diverges from the library it grew out of: no body on 204
and 304, pinned fixtures for the empty response path, and a fixture tree that survives
restarts.

## Lineage

Grew out of mocker-api and diverges from it. The request and proxy paths were
rewritten, and scenario selection, fault injection, signing and recording do not exist
upstream.

## Layout

| path | contents |
| --- | --- |
| packages/core | middleware, request and proxy handling |
| packages/cli | command line entry |
| example | Express, webpack and create react app setups |

## Scenarios

A fixture directory can hold named scenario variants next to the default set. The
scenario is picked from the `X-FriendMock-Scenario` header, then a `scenario` query
parameter, then `default`. A missing scenario directory answers 404 with
`SCENARIO_NOT_FOUND`.

## Fault injection

Per route latency and failure rate. Latency draws from `uniform` or `normal`, and the
draw is seeded from a header so a failing run reproduces. Failure is decided after the
delay, so the client sees the timeout first.

## Signing

Requests can be gated with an HMAC SHA256 signature over method, path and a monotonic
nonce. Verification rejects outside the skew window with `SIGNATURE_SKEW`, a missing
header with `SIGNATURE_MISSING`, a bad digest with `SIGNATURE_MISMATCH`.

## Recording

Unmatched requests can be written to `.recorded` as valid fixture modules, with a
collision counter and no overwrite.

## Assets

`frames` and `gestures` hold the mascot animation and its gesture ranges, `mockups`
holds the page renders used during the FriendCheck handshake, `originals` keeps the
source art. The page mockups are renders of Cloudfriend pages, concept only.
