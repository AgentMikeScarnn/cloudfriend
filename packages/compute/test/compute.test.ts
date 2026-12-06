import { afterEach, describe, expect, it } from 'vitest';
import { ComputeBudgetError, ComputeHandlerError, ComputeTimeoutError, ComputeUnavailableError, WorkerPool } from '@cloudfriend/compute';
import type { ComputeRequest } from '@cloudfriend/compute';

const REQUEST: ComputeRequest = { method: 'POST', url: '/hello?name=ada', headers: { 'x-trace': 't-1' }, body: '{"n":20}' };

let pool: WorkerPool | undefined;
afterEach(async () => {
  await pool?.close();
  pool = undefined;
});

describe('running handlers', () => {
  it('passes the request in and normalises the response', async () => {
    pool = new WorkerPool({ size: 2 });
    const response = await pool.run(
      `(request) => {
        const n = JSON.parse(request.body).n;
        let a = 0, b = 1;
        for (let i = 0; i < n; i += 1) [a, b] = [b, a + b];
        return { status: 201, headers: { 'X-Trace': request.headers['x-trace'] }, body: { fib: a, method: request.method, url: request.url } };
      }`,
      REQUEST,
    );
    expect(response).toEqual({
      status: 201,
      headers: { 'x-trace': 't-1', 'content-type': 'application/json' },
      body: JSON.stringify({ fib: 6765, method: 'POST', url: '/hello?name=ada' }),
    });
    expect(await pool.run(`() => ({ body: 'plain' })`, REQUEST)).toEqual({ status: 200, headers: {}, body: 'plain' });
  });

  it('reports handler faults without losing the worker', async () => {
    pool = new WorkerPool({ size: 1 });
    const before = pool.stats().threadIds;
    await expect(pool.run(`() => { throw new Error('boom'); }`, REQUEST)).rejects.toThrow(new ComputeHandlerError('boom'));
    await expect(pool.run(`() => ({ status: 99 })`, REQUEST)).rejects.toThrow(/status/);
    await expect(pool.run(`() => ({ headers: { 'bad name': 'x' } })`, REQUEST)).rejects.toThrow(ComputeHandlerError);
    await expect(pool.run(`this is not javascript`, REQUEST)).rejects.toThrow(/compile/);
    await expect(pool.run(`42`, REQUEST)).rejects.toThrow(/function/);
    await expect(pool.run(`async () => ({ body: 'later' })`, REQUEST)).rejects.toThrow(/synchronously/);
    expect(pool.stats()).toMatchObject({ replaced: 0, threadIds: before });
  });

  it('gives every request a fresh context with a frozen global', async () => {
    pool = new WorkerPool({ size: 1 });
    await expect(pool.run(`() => { globalThis.leak = 1; return {}; }`, REQUEST)).rejects.toThrow(/not extensible|read only|Cannot add/i);
    await expect(pool.run(`(request) => { request.method = 'GET'; return {}; }`, REQUEST)).rejects.toThrow(ComputeHandlerError);
    await pool.run(`() => { Array.prototype.poisoned = 'yes'; return {}; }`, REQUEST);
    const second = await pool.run(`() => ({ body: String([].poisoned) })`, REQUEST);
    expect(second.body).toBe('undefined');
  });
});

describe('sandbox escape attempts', () => {
  it('exposes no host capabilities to the handler', async () => {
    pool = new WorkerPool({ size: 1 });
    const probe = await pool.run(
      `() => ({ body: [typeof require, typeof process, typeof module, typeof setTimeout, typeof fetch, typeof Buffer, typeof console].join(',') })`,
      REQUEST,
    );
    expect(probe.body).toBe('undefined,undefined,undefined,undefined,undefined,undefined,undefined');
  });

  it('refuses the constructor chain and other routes to host code', async () => {
    pool = new WorkerPool({ size: 1 });
    const attempts = [
      `(request) => ({ body: request.constructor.constructor('return process')().pid })`,
      `function () { return { body: this.constructor.constructor('return process')().pid }; }`,
      `() => { try { null.x; } catch (error) { return { body: error.constructor.constructor('return process.pid')() }; } }`,
      `() => ({ body: (0, eval)('typeof process') })`,
      `() => ({ body: require('fs').readFileSync('/etc/passwd', 'utf8') })`,
      `() => ({ body: process.mainModule.require('child_process').execSync('id').toString() })`,
      `() => { const escape = Object.getPrototypeOf(async function () {}).constructor; return { body: escape('return process')() }; }`,
    ];
    for (const attempt of attempts) {
      const outcome = await pool.run(attempt, REQUEST).then(
        (response) => ({ leaked: response.body }),
        (error: unknown) => ({ error }),
      );
      expect(outcome, attempt).toHaveProperty('error');
      expect((outcome as { error: unknown }).error).toBeInstanceOf(ComputeHandlerError);
    }
    // Closing the wrapper early only yields more code inside the same context.
    const breakout = "() => ({ body: 'still here' })\n); (function () { return JSON.stringify({ ok: true, value: { body: typeof process } }); }(";
    const body = await pool.run(breakout, REQUEST).then(
      (response) => response.body,
      () => 'rejected',
    );
    expect(body).not.toBe('object');
    expect(pool.stats().replaced).toBe(0);
  });
});

describe('budgets', () => {
  it('kills and replaces the worker when a handler runs past the wall clock limit', async () => {
    pool = new WorkerPool({ size: 1, timeoutMs: 200 });
    const before = pool.stats().threadIds[0];
    const started = Date.now();
    await expect(pool.run(`() => { for (;;) {} }`, REQUEST)).rejects.toThrow(ComputeTimeoutError);
    expect(Date.now() - started).toBeLessThan(2000);
    const after = pool.stats();
    expect(after.size).toBe(1);
    expect(after.replaced).toBe(1);
    expect(after.threadIds[0]).not.toBe(before);
    expect((await pool.run(`() => ({ body: 'recovered' })`, REQUEST)).body).toBe('recovered');
  });

  it('kills and replaces the worker when the result exceeds the byte budget', async () => {
    pool = new WorkerPool({ size: 1, maxOutputBytes: 1024 });
    const before = pool.stats().threadIds[0];
    const failure: unknown = await pool.run(`() => ({ body: 'x'.repeat(5000) })`, REQUEST).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ComputeBudgetError);
    expect((failure as ComputeBudgetError).budget).toBe('output');
    expect(pool.stats().replaced).toBe(1);
    expect(pool.stats().threadIds[0]).not.toBe(before);
    expect((await pool.run(`() => ({ body: 'x'.repeat(500) })`, REQUEST)).body).toHaveLength(500);
  });

  it('rejects oversized input before it reaches a worker', async () => {
    pool = new WorkerPool({ size: 1, maxInputBytes: 2048 });
    const failure: unknown = await pool.run(`() => ({})`, { ...REQUEST, body: 'y'.repeat(4096) }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ComputeBudgetError);
    expect((failure as ComputeBudgetError).budget).toBe('input');
    expect(pool.stats().replaced).toBe(0);
  });
});

describe('pool', () => {
  it('stays at its fixed size while queueing more requests than workers', async () => {
    pool = new WorkerPool({ size: 3, timeoutMs: 5000 });
    const spin = `(request) => { const until = Date.now() + 40; while (Date.now() < until) {} return { body: request.body }; }`;
    const runs = Array.from({ length: 12 }, (_, i) => pool!.run(spin, { ...REQUEST, body: String(i) }));
    expect(pool.stats()).toMatchObject({ size: 3, busy: 3, queued: 9 });
    const bodies = (await Promise.all(runs)).map((response) => response.body);
    expect(bodies).toEqual(Array.from({ length: 12 }, (_, i) => String(i)));
    expect(pool.stats()).toMatchObject({ size: 3, busy: 0, queued: 0, replaced: 0 });
  });

  it('only fails the request that timed out, not its neighbours', async () => {
    pool = new WorkerPool({ size: 2, timeoutMs: 250 });
    const results = await Promise.allSettled([
      pool.run(`() => { for (;;) {} }`, REQUEST),
      pool.run(`() => ({ body: 'a' })`, REQUEST),
      pool.run(`() => ({ body: 'b' })`, REQUEST),
    ]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
  });

  it('rejects work after close', async () => {
    pool = new WorkerPool({ size: 1 });
    await pool.close();
    await expect(pool.run(`() => ({})`, REQUEST)).rejects.toThrow(ComputeUnavailableError);
  });
});
