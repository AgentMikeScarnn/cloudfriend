import * as fs from 'fs';
import type { Fixture, FixtureSet, LoadResult, ValidationProblem } from '../types/fixture';
import type { Logger } from '../util/logger';
import { debounce } from '../util/timing';

/**
 * Starts watching a directory and returns a function that stops the watch.
 * Contract: `onChange` is called for every change below `root`; bursts are expected.
 * Failure mode: may throw when the directory cannot be watched; the reloader then serves without reload.
 * Ordering: `onChange` may fire many times per save, the reloader debounces.
 */
export type WatchFn = (root: string, onChange: () => void) => () => void;

/**
 * Dependencies of a reloader.
 * Contract: `load` builds a complete set from disk; `onSwap` receives every newly active set.
 * Failure mode: a throwing `load` keeps the previous set; a throwing `onSwap` is logged.
 * Ordering: `onSwap` runs synchronously inside the rebuild, before `rebuild` returns.
 */
export interface ReloaderOptions {
  readonly root: string;
  readonly debounceMs: number;
  readonly logger: Logger;
  readonly load: (root: string) => LoadResult;
  readonly onSwap: (set: FixtureSet, problems: readonly ValidationProblem[]) => void;
  readonly watch?: WatchFn;
}

/**
 * Handle of a running reloader.
 * Contract: `current` is always a complete, servable set; `notify` schedules a debounced rebuild;
 * `rebuild` rebuilds now and returns the active set.
 * Failure mode: none of the methods throw.
 * Ordering: rebuilds are synchronous and never overlap; `close` cancels a pending rebuild.
 */
export interface Reloader {
  current(): FixtureSet;
  notify(): void;
  rebuild(): FixtureSet;
  close(): void;
}

const EMPTY_SET: FixtureSet = Object.freeze({ scenarios: [], fixtures: [] });

/**
 * Default watcher built on the platform recursive watch. Changes below dot directories are ignored.
 * Contract: returns a function closing the watcher.
 * Failure mode: throws when the platform cannot watch `root` recursively.
 * Ordering: callbacks arrive on the event loop, never re-entrantly.
 */
export const fsWatch: WatchFn = (root, onChange) => {
  const watcher = fs.watch(root, { recursive: true }, (_event, fileName) => {
    if (typeof fileName === 'string' && fileName.split(/[\\/]/).some((part) => part.startsWith('.'))) return;
    onChange();
  });
  watcher.on('error', () => undefined);
  return () => watcher.close();
};

/**
 * Merge a fresh load with the previous good set so a bad fixture only affects itself.
 * Contract: every file listed in `next.problems` keeps its previous good fixture when one existed;
 * all other fixtures come from `next`.
 * Failure mode: never throws.
 * Ordering: pure; fixture order follows `next`, kept fixtures are appended.
 */
export function containFailures(previous: FixtureSet, next: LoadResult): FixtureSet {
  const broken = new Set(next.problems.map((problem) => problem.file));
  const loaded = new Set(next.set.fixtures.map((fixture) => fixture.file));
  const kept: Fixture[] = previous.fixtures.filter((fixture) => broken.has(fixture.file) && !loaded.has(fixture.file));
  const scenarios = new Set([...next.set.scenarios, ...kept.map((fixture) => fixture.scenario)]);
  return { scenarios: [...scenarios].sort(), fixtures: [...next.set.fixtures, ...kept] };
}

/**
 * Create a reloader: load once, then watch and rebuild with debounce and error containment.
 * Contract: after any rebuild the server keeps serving a complete set. A failed load keeps the previous
 * set untouched; a broken fixture keeps its previous good version.
 * Failure mode: load, watch and swap errors are logged, never thrown.
 * Ordering: the initial load is synchronous; later rebuilds run `debounceMs` after the last `notify`.
 */
export function createReloader(options: ReloaderOptions): Reloader {
  const { logger } = options;
  let active: FixtureSet = EMPTY_SET;

  const rebuild = (): FixtureSet => {
    let next: LoadResult;
    try {
      next = options.load(options.root);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('reload failed, keeping previous fixture set', { message });
      return active;
    }
    for (const problem of next.problems) {
      logger.warn('fixture rejected', { file: problem.file, line: problem.line, code: problem.code, message: problem.message });
    }
    active = containFailures(active, next);
    try {
      options.onSwap(active, next.problems);
    } catch (error: unknown) {
      logger.error('swap callback failed', { message: error instanceof Error ? error.message : String(error) });
    }
    logger.info('fixtures loaded', { fixtures: active.fixtures.length, problems: next.problems.length });
    return active;
  };

  const debounced = debounce(() => {
    rebuild();
  }, options.debounceMs);
  rebuild();

  let stop: () => void = () => undefined;
  if (options.watch !== undefined) {
    try {
      stop = options.watch(options.root, debounced.call);
    } catch (error: unknown) {
      logger.warn('watch unavailable, hot reload disabled', { message: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    current: () => active,
    notify: debounced.call,
    rebuild,
    close: () => {
      debounced.cancel();
      stop();
    },
  };
}
