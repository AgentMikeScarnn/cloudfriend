import * as fs from 'fs';
import * as path from 'path';
import { ScenarioNotFoundError } from '../fixtures/errors';
import { isInside } from '../util/paths';

const SCENARIO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Resolve a scenario name to its directory below the fixtures root.
 * Contract: returns the absolute directory path; the name must be a single safe path segment.
 * Failure mode: throws `ScenarioNotFoundError` carrying the resolved path when the directory is missing,
 * is not a directory, or the name would leave the root.
 * Ordering: synchronous file system check, performed per request for scenarios not in the loaded set.
 */
export function resolveScenarioDir(root: string, scenario: string): string {
  const base = path.resolve(root);
  const resolved = path.resolve(base, scenario);
  const safe = SCENARIO_NAME.test(scenario) && isInside(base, resolved) && resolved !== base;
  if (!safe || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new ScenarioNotFoundError(scenario, resolved);
  }
  return resolved;
}
