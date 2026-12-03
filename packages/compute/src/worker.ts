import * as vm from 'vm';
import { parentPort } from 'worker_threads';
import type { Job, JobResult } from './protocol';

/**
 * Evaluate one handler in a context of its own.
 *
 * Nothing from this realm is placed in the context: the request enters as JSON text and is parsed
 * inside, the result leaves as a JSON string. The context therefore only ever holds its own
 * intrinsics, has no `require`, `process` or timers, cannot compile code from strings, and its
 * global object is frozen before the handler source is evaluated. The context uses an ordinary
 * (not contextified) global because an intercepted global cannot be frozen.
 */
function evaluate(job: Job): JobResult {
  const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
    name: `request-${job.id}`,
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });
  const source = `'use strict';
delete globalThis.console;
Object.freeze(globalThis);
(function () {
  try {
    const handler = (0, ${job.code}
    );
    if (typeof handler !== 'function') return JSON.stringify({ ok: false, error: 'handler source must evaluate to a function' });
    const value = handler(Object.freeze(JSON.parse(${JSON.stringify(job.request)})));
    if (value instanceof Promise) return JSON.stringify({ ok: false, error: 'handlers must return synchronously' });
    return JSON.stringify({ ok: true, value: value === undefined ? null : value });
  } catch (error) {
    let message = 'handler threw';
    try { message = String(error instanceof Error ? error.message : error); } catch { message = 'handler threw'; }
    return JSON.stringify({ ok: false, error: message });
  }
})()`;

  let script: vm.Script;
  try {
    script = new vm.Script(source, { filename: 'handler.js' });
  } catch {
    return { id: job.id, kind: 'error', message: 'handler source does not compile' };
  }
  let raw: unknown;
  try {
    raw = script.runInContext(context);
  } catch {
    return { id: job.id, kind: 'error', message: 'handler evaluation failed' };
  }
  if (typeof raw !== 'string') return { id: job.id, kind: 'error', message: 'handler produced no result' };
  if (Buffer.byteLength(raw, 'utf8') > job.maxOutputBytes) return { id: job.id, kind: 'over_budget', bytes: Buffer.byteLength(raw, 'utf8') };
  return { id: job.id, kind: 'done', json: raw };
}

if (parentPort !== null) {
  const port = parentPort;
  port.on('message', (job: Job) => port.postMessage(evaluate(job)));
}
