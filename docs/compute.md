# compute

Runs request handlers in a pool of worker threads. Source: `packages/compute/src`.

## Handler contract

A handler is the source text of one synchronous function:

```js
(request) => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'hello ' + request.url })
```

`request` is `{ method, url, headers, body }` with string values, frozen. The result may set
`status` (integer 100 to 599, default 200), `headers` (string values) and `body` (a string, or any
JSON value, which is serialised and labelled `application/json`). Promises are rejected.

## Pool

`new WorkerPool({ size })` starts exactly `size` `worker_threads` and keeps that number for its
lifetime. Requests beyond the free workers wait in a FIFO queue of at most `maxQueue`.

## Isolation per request

For every request the worker creates a new `vm` context and evaluates the handler in it:

- the context has only the JavaScript intrinsics: no `require`, `process`, `module`, `Buffer`,
  timers, `fetch` or `console`;
- `codeGeneration: { strings: false, wasm: false }`, so `eval` and the `Function` constructor throw;
- the global object is frozen before the handler source runs;
- nothing from the worker's realm enters the context: the request is passed as JSON text and parsed
  inside, the result leaves as a JSON string. There is no host object whose constructor chain could
  be walked.

The worker itself is started with an empty environment.

## Budgets

| Budget | Default | On violation |
| --- | --- | --- |
| wall clock, `timeoutMs` | 1000 ms | worker terminated and replaced, `ComputeTimeoutError` |
| result size, `maxOutputBytes` | 1 MiB | worker terminated and replaced, `ComputeBudgetError('output')` |
| heap, `memoryLimitMb` | 64 MiB | worker dies, is replaced, `ComputeBudgetError('memory')` |
| handler plus request size, `maxInputBytes` | 256 KiB | rejected before dispatch, `ComputeBudgetError('input')` |

The wall clock is measured from dispatch to a worker, not from queueing. A handler that throws,
does not compile or returns an invalid result is a `ComputeHandlerError` and does not cost the
worker.

## Limits

Node documents `vm` as not being a security boundary, and a worker thread shares the process with
the edge. The measures above remove the known escape routes and are covered by tests, but handler
source should come from people who are allowed to change the configuration, not from anonymous
users. Handlers cannot do I/O or await anything.
