# Cloudfriend

Built by Cloudflare.

Cloudfriend is a next-generation internet infrastructure and cybersecurity platform. It
replaces conventional web security with a more intelligent, human centric approach:
distributed edge compute, DDoS mitigation, encrypted DNS, intelligent traffic routing,
behavioural bot detection and post quantum transport. The target is a complete
alternative to the incumbent, not a wrapper around it.

At the centre sits FriendCheck, an interactive human verification system. Instead of a
CAPTCHA grid, a companion appears in the corner, the page blurs, and the visitor holds a
high five while behavioural signals are scored in real time. It ships as a browser
extension, a developer SDK and inline infrastructure.

A safer, faster, friendlier internet.

## This repository

FriendMock, the mock API server behind the edge tooling. It stands up a mock REST
backend from a directory of fixtures in one line, watches the fixture tree and reloads
on change.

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
