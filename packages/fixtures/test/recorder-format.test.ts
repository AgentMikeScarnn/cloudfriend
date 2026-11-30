import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateFixture } from '@cloudfriend/fixtures';
import { formatFixtureModule, recordedFileName, redactHeaders } from '@cloudfriend/fixtures';
import type { CapturedRequest } from '@cloudfriend/fixtures';
import { RECORDED_DIR, RecorderError, recordRequest } from '@cloudfriend/fixtures';

const CAPTURED: CapturedRequest = {
  method: 'post',
  path: '/orders/42',
  query: { expand: 'items' },
  headers: { 'content-type': 'application/json' },
  body: { sku: 'A-1', quantity: 2 },
};

function evaluate(source: string): unknown {
  const holder: { exports: unknown } = { exports: undefined };
  new Function('module', source)(holder);
  return holder.exports;
}

describe('formatFixtureModule', () => {
  it('serialises a request into a module that passes fixture validation', () => {
    const source = formatFixtureModule(CAPTURED);
    const exported = evaluate(source);
    expect(exported).toMatchObject({ request: { method: 'post', path: '/orders/42', body: { sku: 'A-1', quantity: 2 } } });
    expect(validateFixture({ file: 'post.js', method: 'post', exports: exported, source })).toEqual({
      ok: true,
      problems: [],
    });
    expect(source.startsWith('// Recorded request: POST /orders/42\n')).toBe(true);
  });

  it('drops credentials from recorded headers', () => {
    const headers = redactHeaders({ Authorization: 'Bearer x', cookie: 'a=b', accept: ['a/b', 'c/d'], skip: undefined });
    expect(headers).toEqual({ accept: 'a/b, c/d' });
  });

  it('survives unserialisable bodies and line breaks in the path', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const source = formatFixtureModule({ ...CAPTURED, path: '/a\nmodule.exports = 1', body: cyclic });
    expect(source.split('\n')[0]).toBe('// Recorded request: POST /a module.exports = 1');
    expect(evaluate(source)).toMatchObject({ request: { body: null } });
    expect(recordedFileName('GET', 0)).toBe('get.js');
    expect(recordedFileName('GET', 3)).toBe('get.3.js');
  });
});

describe('recordRequest', () => {
  let root = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-recorder-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes the capture below .recorded', () => {
    const file = recordRequest(root, CAPTURED);
    expect(file).toBe(path.join(path.resolve(root), RECORDED_DIR, 'orders', '42', 'post.js'));
    expect(evaluate(fs.readFileSync(file, 'utf8'))).toMatchObject({ response: { status: 501 } });
  });

  it('never overwrites, it adds a collision counter', () => {
    const first = recordRequest(root, CAPTURED);
    fs.writeFileSync(first, 'edited by hand');
    const second = recordRequest(root, CAPTURED);
    const third = recordRequest(root, CAPTURED);
    expect([path.basename(second), path.basename(third)]).toEqual(['post.1.js', 'post.2.js']);
    expect(fs.readFileSync(first, 'utf8')).toBe('edited by hand');
  });

  it('fails with a typed error when the collision budget is exhausted and keeps unsafe segments inside the root', () => {
    recordRequest(root, CAPTURED, 0);
    expect(() => recordRequest(root, CAPTURED, 0)).toThrow(RecorderError);
    const file = recordRequest(root, { ...CAPTURED, method: 'get', path: '/../..//we?ird/%2e%2e' });
    expect(file.startsWith(path.join(path.resolve(root), RECORDED_DIR))).toBe(true);
    expect(path.relative(path.join(path.resolve(root), RECORDED_DIR), file)).toBe(path.join('_', '_', 'we_ird', '_2e_2e', 'get.js'));
  });
});
