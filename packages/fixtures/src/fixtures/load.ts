import * as fs from 'fs';
import * as path from 'path';
import { parseFaultPolicy } from '../fault/policy';
import { resolveScenarioDir } from '../scenario/resolve';
import { isHttpMethod } from '../types/fixture';
import type { Fixture, FixtureHandler, FixtureResponse, LoadResult, ValidationProblem } from '../types/fixture';
import { FixtureError } from './errors';
import { FIXTURE_EXTENSION, fileToRoute } from './resolve';
import { isRecord, validateFixture } from './validate';

/**
 * List fixture files below `dir`, depth first, sorted by name.
 * Contract: returns absolute paths of `.js` files; entries starting with a dot are skipped.
 * Failure mode: propagates file system errors for an unreadable directory.
 * Ordering: synchronous; the order is stable for an unchanged tree.
 */
export function listFixtureFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFixtureFiles(full));
    else if (entry.isFile() && entry.name.endsWith(FIXTURE_EXTENSION)) files.push(full);
  }
  return files;
}

function importFresh(file: string): unknown {
  const resolved = require.resolve(file);
  delete require.cache[resolved];
  // A fixture is user supplied CommonJS that has to be re-read after every edit, so it is loaded
  // through require with its cache entry dropped rather than through a static import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const loaded: unknown = require(resolved);
  return isRecord(loaded) && loaded.__esModule === true && loaded.default !== undefined ? loaded.default : loaded;
}

function toResponse(value: unknown): FixtureResponse | null {
  if (!isRecord(value)) return null;
  const headers: Record<string, string> = {};
  if (isRecord(value.headers)) {
    for (const [name, header] of Object.entries(value.headers)) {
      if (typeof header === 'string') headers[name.toLowerCase()] = header;
    }
  }
  return { status: typeof value.status === 'number' ? value.status : 200, headers, body: value.body ?? null };
}

function toHandler(value: unknown): FixtureHandler | null {
  if (typeof value !== 'function') return null;
  return async (req, res) => {
    const pending: unknown = value(req, res);
    await pending;
  };
}

/**
 * Load every fixture of one scenario.
 * Contract: a file that fails to import or validate is reported in `problems` and left out of `fixtures`.
 * Failure mode: throws `ScenarioNotFoundError` when the scenario directory is missing.
 * Ordering: synchronous; clears the module cache entry of each file so edits are picked up.
 */
export function loadScenario(root: string, scenario: string): { fixtures: Fixture[]; problems: ValidationProblem[] } {
  const scenarioDir = resolveScenarioDir(root, scenario);
  const fixtures: Fixture[] = [];
  const problems: ValidationProblem[] = [];
  for (const file of listFixtureFiles(scenarioDir)) {
    const { method, route } = fileToRoute(scenarioDir, file);
    let exported: unknown;
    try {
      exported = importFresh(file);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push({ file, line: 1, code: 'IMPORT_FAILED', message });
      continue;
    }
    const result = validateFixture({ file, method, exports: exported, source: fs.readFileSync(file, 'utf8') });
    if (!result.ok || !isRecord(exported) || !isHttpMethod(method)) {
      problems.push(...result.problems);
      continue;
    }
    const handler = toHandler(exported.handler);
    fixtures.push({
      scenario,
      method,
      route,
      file,
      handler,
      response: handler === null ? toResponse(exported.response) : null,
      fault: exported.fault === undefined ? null : parseFaultPolicy(exported.fault),
    });
  }
  return { fixtures, problems };
}

/**
 * Load the whole fixture tree: one scenario per directory below `root`.
 * Contract: directories starting with a dot (for example `.recorded`) are not scenarios.
 * Failure mode: throws `FixtureError` when `root` is not a directory; broken files only add problems.
 * Ordering: synchronous; scenarios are loaded in name order.
 */
export function loadFixtureSet(root: string): LoadResult {
  const base = path.resolve(root);
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
    throw new FixtureError(base, 'fixtures directory does not exist');
  }
  const scenarios = fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
  const fixtures: Fixture[] = [];
  const problems: ValidationProblem[] = [];
  for (const scenario of scenarios) {
    const loaded = loadScenario(base, scenario);
    fixtures.push(...loaded.fixtures);
    problems.push(...loaded.problems);
  }
  return { set: { scenarios, fixtures }, problems };
}
