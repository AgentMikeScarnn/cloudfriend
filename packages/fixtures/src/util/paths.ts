import * as path from 'path';
import { OriginError } from '../fixtures/errors';

/**
 * Raised when a joined path would leave its root directory.
 * Contract: `root` and `candidate` are the absolute paths that were compared.
 * Failure mode: carries code `PATH_ESCAPE`.
 * Ordering: thrown synchronously by `safeJoin`.
 */
export class PathEscapeError extends OriginError {
  readonly root: string;
  readonly candidate: string;

  constructor(root: string, candidate: string) {
    super('PATH_ESCAPE', `path ${candidate} escapes ${root}`);
    this.root = root;
    this.candidate = candidate;
  }
}

/**
 * Convert platform separators to forward slashes.
 * Contract: the result contains no backslash.
 * Failure mode: none.
 * Ordering: pure.
 */
export function toPosix(value: string): string {
  return value.split(path.sep).join('/').replace(/\\/g, '/');
}

/**
 * Normalise a route path: one leading slash, no empty segments, no trailing slash.
 * Contract: `''`, `'/'` and `'//'` all become `'/'`; `.` and `..` segments are kept for `safeJoin` to reject.
 * Failure mode: none.
 * Ordering: pure.
 */
export function normaliseRoute(route: string): string {
  const segments = toPosix(route)
    .split('/')
    .filter((segment) => segment !== '');
  return `/${segments.join('/')}`;
}

/**
 * Check that `candidate` is `root` or lies below it.
 * Contract: both arguments are resolved before comparison, so relative input is accepted.
 * Failure mode: returns false, never throws.
 * Ordering: pure, does not touch the file system (symlinks are not followed).
 */
export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Join segments below `root` and refuse results outside of it.
 * Contract: returns an absolute path inside `root`.
 * Failure mode: throws `PathEscapeError` for traversal through `..` or absolute segments.
 * Ordering: pure, does not touch the file system.
 */
export function safeJoin(root: string, ...segments: readonly string[]): string {
  const base = path.resolve(root);
  const candidate = path.resolve(base, ...segments);
  if (!isInside(base, candidate)) throw new PathEscapeError(base, candidate);
  return candidate;
}
