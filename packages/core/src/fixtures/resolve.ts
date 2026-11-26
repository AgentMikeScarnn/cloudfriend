import * as path from 'path';
import { isHttpMethod } from '../types/fixture';
import { normaliseRoute, safeJoin, toPosix } from '../util/paths';
import { FixtureError } from './errors';

/**
 * Extension of fixture modules on disk.
 * Contract: fixtures are CommonJS modules.
 * Failure mode: files with other extensions are ignored by the loader.
 * Ordering: constant.
 */
export const FIXTURE_EXTENSION = '.js';

/**
 * Convert a route into directory segments. `:id` becomes `[id]`.
 * Contract: `/users/:id` yields `['users', '[id]']`, `/` yields `[]`.
 * Failure mode: none, traversal segments are left for `safeJoin` to reject.
 * Ordering: pure.
 */
export function routeToSegments(route: string): string[] {
  return normaliseRoute(route)
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => (segment.startsWith(':') ? `[${segment.slice(1)}]` : segment));
}

/**
 * Resolve route plus scenario to the fixture file path.
 * Contract: returns `<root>/<scenario>/<segments>/<method>.js` as an absolute path; the file may not exist.
 * Failure mode: throws `FixtureError` for an unknown method and `PathEscapeError` for traversal.
 * Ordering: pure, does not touch the file system.
 */
export function resolveFixturePath(root: string, scenario: string, method: string, route: string): string {
  const lower = method.toLowerCase();
  if (!isHttpMethod(lower)) throw new FixtureError(path.resolve(root, scenario), `unknown method "${method}"`);
  const scenarioDir = safeJoin(root, scenario);
  return safeJoin(scenarioDir, ...routeToSegments(route), `${lower}${FIXTURE_EXTENSION}`);
}

/**
 * Inverse of `resolveFixturePath` for a file inside a scenario directory.
 * Contract: `<dir>/users/[id]/get.js` yields `{ method: 'get', route: '/users/:id' }`; `method` is the raw
 * file stem and is not validated here.
 * Failure mode: throws `FixtureError` when `file` is not below `scenarioDir`.
 * Ordering: pure.
 */
export function fileToRoute(scenarioDir: string, file: string): { method: string; route: string } {
  const relative = toPosix(path.relative(path.resolve(scenarioDir), path.resolve(file)));
  if (relative === '' || relative.startsWith('..')) {
    throw new FixtureError(file, 'fixture is outside of its scenario directory');
  }
  const segments = relative.split('/');
  const fileName = segments.pop() ?? '';
  const method = fileName.slice(0, fileName.length - path.extname(fileName).length);
  const route = segments.map((segment) => {
    const match = /^\[(.+)\]$/.exec(segment);
    return match ? `:${match[1]}` : segment;
  });
  return { method, route: `/${route.join('/')}` };
}
