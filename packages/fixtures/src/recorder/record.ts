import * as fs from 'fs';
import type { Request } from 'express';
import { OriginError } from '../fixtures/errors';
import { normaliseRoute, safeJoin } from '../util/paths';
import { formatFixtureModule, recordedFileName, redactHeaders } from './format';
import type { CapturedRequest } from './format';

/**
 * Raised when a capture cannot be written.
 * Contract: `target` is the directory that was being written to.
 * Failure mode: carries code `RECORDER_WRITE_FAILED`.
 * Ordering: thrown synchronously by `recordRequest`.
 */
export class RecorderError extends OriginError {
  readonly target: string;

  constructor(target: string, message: string) {
    super('RECORDER_WRITE_FAILED', `${message} (${target})`);
    this.target = target;
  }
}

/**
 * Directory below the fixtures root that receives captures.
 * Contract: starts with a dot, so the loader never treats it as a scenario.
 * Failure mode: none.
 * Ordering: constant.
 */
export const RECORDED_DIR = '.recorded';

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Directory for captures of one route.
 * Contract: every route segment is reduced to `[A-Za-z0-9._-]`; dot only segments become `_`.
 * Failure mode: throws `PathEscapeError` if the result would still leave the root.
 * Ordering: pure.
 */
export function recordedDirFor(root: string, routePath: string): string {
  const segments = normaliseRoute(routePath)
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '_'))
    .map((segment) => (/^\.+$/.test(segment) ? '_' : segment));
  return safeJoin(root, RECORDED_DIR, ...segments);
}

/**
 * Capture the recordable parts of an Express request.
 * Contract: credentials are removed from the headers; the body is whatever a body parser produced.
 * Failure mode: never throws.
 * Ordering: reads the request only, does not consume the stream.
 */
export function captureRequest(req: Request): CapturedRequest {
  const body: unknown = req.body;
  return {
    method: req.method.toLowerCase(),
    path: req.path,
    query: req.query,
    headers: redactHeaders(req.headers),
    body: body === undefined ? null : body,
  };
}

/**
 * Write a captured request below `<root>/.recorded` as a fixture module.
 * Contract: returns the absolute path written. An existing file is never overwritten; the name gets a
 * collision counter instead (`get.js`, `get.1.js`, `get.2.js`).
 * Failure mode: throws `RecorderError` on any file system error or after `maxCollisions` taken names.
 * Ordering: uses exclusive create, so concurrent writers never clobber each other.
 */
export function recordRequest(root: string, captured: CapturedRequest, maxCollisions = 1000): string {
  const dir = recordedDirFor(root, captured.path);
  const text = formatFixtureModule(captured);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error: unknown) {
    throw new RecorderError(dir, `cannot create directory: ${errorCode(error) ?? 'unknown error'}`);
  }
  for (let counter = 0; counter <= maxCollisions; counter += 1) {
    const file = safeJoin(dir, recordedFileName(captured.method, counter));
    try {
      fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
      return file;
    } catch (error: unknown) {
      if (errorCode(error) === 'EEXIST') continue;
      throw new RecorderError(dir, `cannot write capture: ${errorCode(error) ?? 'unknown error'}`);
    }
  }
  throw new RecorderError(dir, `more than ${maxCollisions} captures for one route`);
}
