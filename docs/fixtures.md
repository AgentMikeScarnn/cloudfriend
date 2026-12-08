# fixtures

Origin adapter that serves responses from files. It is the sample upstream of the local stack and a
stand in for a real origin in tests. Source: `packages/fixtures/src`. Built on Express.

## Layout on disk

```
<fixturesDir>/<scenario>/<path segments>/<method>.js
```

`sample/default/api/users/[id]/get.js` answers `GET /api/users/:id` in the `default` scenario.
`[name]` is a path parameter. Directories starting with a dot are ignored.

A fixture is a CommonJS module exporting either a static response or a handler, and optionally a
fault policy:

```js
module.exports = {
  response: { status: 200, headers: { 'x-origin': 'fixtures' }, body: { ok: true } },
  fault: { latency: { distribution: 'uniform', minMs: 50, maxMs: 200 }, failureRate: 0.1, failureStatus: 503 },
};
```

```js
module.exports = { handler(req, res) { res.json({ id: req.params.id }); } };
```

## Scenarios

The scenario is taken from the `x-cloudfriend-scenario` header, then the `scenario` query
parameter, then `default`. An unknown scenario answers `404` with code `SCENARIO_NOT_FOUND`.

## Hot reload

The fixture directory is watched recursively. Changes are debounced (`debounceMs`, default 80) and
the whole set is rebuilt and swapped atomically; the listener is never restarted. A fixture that
fails validation keeps its previous good version, and a load that fails completely keeps the
previous set. Validation problems carry file, line and a code such as `BAD_STATUS`.

## Fault injection

Latency is drawn from a uniform or normal distribution, then a failure is drawn with
`failureRate`. The applied delay is reported in `x-cloudfriend-delay-ms`. A seed sent in
`x-cloudfriend-seed` makes both draws reproducible.

## Signing and recording

With `signing` configured, requests need `x-cloudfriend-nonce` and `x-cloudfriend-signature`
(HMAC-SHA256 over method, path and nonce; the nonce carries the time and is checked against
`skewSeconds`). With `record: true` a request without a fixture is written below
`<fixturesDir>/.recorded` as a fixture skeleton, with credentials redacted.

## Process

`cloudfriend-fixtures` reads `PORT` (9000), `FIXTURES_DIR` (default: the bundled `sample`),
`RECORD=1`, `LOG_LEVEL`.
