import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lineOf, validateFixture } from '@cloudfriend/fixtures';

const FILE = '/fixtures/default/users/get.js';

describe('validateFixture', () => {
  it('accepts a static response fixture', () => {
    const source = "module.exports = {\n  response: { status: 200, headers: { 'x-a': '1' }, body: [] },\n};\n";
    const result = validateFixture({
      file: FILE,
      method: 'get',
      exports: { response: { status: 200, headers: { 'x-a': '1' }, body: [] } },
      source,
    });
    expect(result).toEqual({ ok: true, problems: [] });
  });

  it('collects every problem with file and line instead of stopping at the first', () => {
    const source = [
      'module.exports = {',
      "  handler: 'not a function',",
      '  response: {',
      '    status: 999,',
      '    headers: { a: 1 },',
      '  },',
      '  fault: { failureRate: 2 },',
      '};',
    ].join('\n');
    const result = validateFixture({
      file: FILE,
      method: 'fetch',
      exports: { handler: 'not a function', response: { status: 999, headers: { a: 1 } }, fault: { failureRate: 2 } },
      source,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => [problem.code, problem.line])).toEqual([
      ['BAD_METHOD', 1],
      ['BAD_HANDLER', 2],
      ['BAD_STATUS', 4],
      ['BAD_HEADERS', 5],
      ['BAD_FAULT', 7],
    ]);
    expect(result.problems.every((problem) => problem.file === FILE)).toBe(true);
  });

  it('handles non object exports and empty modules without throwing', () => {
    const notObject = validateFixture({ file: FILE, method: 'get', exports: null, source: '' });
    expect(notObject.problems.map((problem) => problem.code)).toEqual(['NOT_OBJECT']);
    const empty = validateFixture({ file: FILE, method: 'get', exports: {}, source: 'module.exports = {};' });
    expect(empty.problems.map((problem) => problem.code)).toEqual(['NO_HANDLER']);
    expect(empty.problems[0]?.line).toBe(1);
  });
});

describe('lineOf', () => {
  it('falls back to line 1 when the key is absent and ignores longer identifiers', () => {
    expect(lineOf('const statusText = 1;\nstatus: 2', 'status')).toBe(2);
    expect(lineOf('nothing here', 'status')).toBe(1);
  });
});
