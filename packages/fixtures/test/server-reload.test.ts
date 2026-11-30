import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixtureError } from '@cloudfriend/fixtures';
import { containFailures, createReloader } from '@cloudfriend/fixtures';
import type { Fixture, FixtureSet, LoadResult, ValidationProblem } from '@cloudfriend/fixtures';
import { createLogger } from '@cloudfriend/fixtures';

function fixture(file: string, body: string): Fixture {
  return {
    scenario: 'default',
    method: 'get',
    route: `/${file}`,
    file,
    handler: null,
    response: { status: 200, headers: {}, body },
    fault: null,
  };
}

function result(fixtures: Fixture[], problems: ValidationProblem[] = []): LoadResult {
  return { set: { scenarios: ['default'], fixtures }, problems };
}

const problem = (file: string): ValidationProblem => ({ file, line: 3, code: 'BAD_STATUS', message: 'bad' });

describe('createReloader', () => {
  let lines: string[] = [];
  let queue: Array<LoadResult | Error> = [];
  let loads = 0;
  let swaps: FixtureSet[] = [];
  let changed: () => void = () => undefined;
  let stopped = 0;

  const start = (): ReturnType<typeof createReloader> =>
    createReloader({
      root: '/fixtures',
      debounceMs: 50,
      logger: createLogger('debug', (line) => lines.push(line)),
      load: () => {
        loads += 1;
        const next = queue.shift();
        if (next === undefined) throw new FixtureError('/fixtures', 'queue is empty');
        if (next instanceof Error) throw next;
        return next;
      },
      onSwap: (set) => swaps.push(set),
      watch: (_root, onChange) => {
        changed = onChange;
        return () => {
          stopped += 1;
        };
      },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    lines = [];
    queue = [];
    loads = 0;
    swaps = [];
    stopped = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads once, then debounces a burst of changes into one rebuild', () => {
    queue = [result([fixture('a', 'v1')]), result([fixture('a', 'v2')])];
    const reloader = start();
    expect(loads).toBe(1);
    changed();
    vi.advanceTimersByTime(30);
    changed();
    changed();
    vi.advanceTimersByTime(49);
    expect(loads).toBe(1);
    vi.advanceTimersByTime(1);
    expect(loads).toBe(2);
    expect(reloader.current().fixtures.map((item) => item.response?.body)).toEqual(['v2']);
    expect(swaps).toHaveLength(2);
    reloader.close();
  });

  it('contains a bad fixture to that fixture and keeps serving its previous good version', () => {
    queue = [result([fixture('a', 'a1'), fixture('b', 'b1')]), result([fixture('a', 'a2')], [problem('b')])];
    const reloader = start();
    changed();
    vi.advanceTimersByTime(50);
    const bodies = reloader.current().fixtures.map((item) => `${item.file}:${String(item.response?.body)}`);
    expect(bodies.sort()).toEqual(['a:a2', 'b:b1']);
    expect(lines.some((line) => line.startsWith('[warn] fixture rejected') && line.includes('"line":3'))).toBe(true);
    reloader.close();
  });

  it('keeps the previous good set when the whole load throws, and stops cleanly', () => {
    queue = [result([fixture('a', 'a1')]), new FixtureError('/fixtures', 'directory vanished')];
    const reloader = start();
    const before = reloader.current();
    changed();
    vi.advanceTimersByTime(50);
    expect(reloader.current()).toBe(before);
    expect(swaps).toHaveLength(1);
    expect(lines.some((line) => line.startsWith('[error] reload failed'))).toBe(true);
    changed();
    reloader.close();
    vi.advanceTimersByTime(500);
    expect(loads).toBe(2);
    expect(stopped).toBe(1);
  });
});

describe('containFailures', () => {
  it('does not resurrect a fixture that was deleted or that is new and broken', () => {
    const previous: FixtureSet = { scenarios: ['default'], fixtures: [fixture('a', 'a1'), fixture('gone', 'g1')] };
    const merged = containFailures(previous, result([fixture('a', 'a2')], [problem('brand-new')]));
    expect(merged.fixtures.map((item) => item.file)).toEqual(['a']);
  });
});
