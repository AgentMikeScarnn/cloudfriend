import type { Request, Response } from 'express';
import type { FaultPolicy } from './config';

/**
 * HTTP methods a fixture file name may carry.
 * Contract: always lower case.
 * Failure mode: other names are reported by validation as `BAD_METHOD`.
 * Ordering: plain data.
 */
export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options';

/**
 * Every supported method, in registration order.
 * Contract: contains each `HttpMethod` exactly once.
 * Failure mode: none.
 * Ordering: read only, shared by all modules.
 */
export const HTTP_METHODS: readonly HttpMethod[] = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

/**
 * Narrow a string to `HttpMethod`.
 * Contract: true only for an exact lower case match.
 * Failure mode: returns false, never throws.
 * Ordering: pure.
 */
export function isHttpMethod(value: string): value is HttpMethod {
  return HTTP_METHODS.some((method) => method === value);
}

/**
 * Static response declared by a fixture module.
 * Contract: `status` is an integer within [100, 599]; `body` is sent as JSON unless it is a string.
 * Failure mode: invalid shapes never reach this type, validation rejects them first.
 * Ordering: plain data, reused for every matching request.
 */
export interface FixtureResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/**
 * Dynamic route handler exported by a fixture module.
 * Contract: must end the response; may be async.
 * Failure mode: a throw or rejection is forwarded to the server error handler as a 500.
 * Ordering: invoked after the fault delay and only when no failure was injected.
 */
export type FixtureHandler = (req: Request, res: Response) => void | Promise<void>;

/**
 * One loaded fixture.
 * Contract: exactly one of `handler` and `response` is non null; `route` is an Express path pattern.
 * Failure mode: built only from modules that passed validation.
 * Ordering: immutable; replaced wholesale on reload.
 */
export interface Fixture {
  readonly scenario: string;
  readonly method: HttpMethod;
  readonly route: string;
  readonly file: string;
  readonly handler: FixtureHandler | null;
  readonly response: FixtureResponse | null;
  readonly fault: FaultPolicy | null;
}

/**
 * The set of fixtures the server is currently serving.
 * Contract: `scenarios` lists every scenario directory found, including ones with no valid fixture.
 * Failure mode: none, an empty set is valid.
 * Ordering: immutable snapshot; a reload swaps the whole object atomically.
 */
export interface FixtureSet {
  readonly scenarios: readonly string[];
  readonly fixtures: readonly Fixture[];
}

/**
 * One structural problem found in a fixture file.
 * Contract: `line` is 1 based and points at the offending key when it can be located, otherwise 1.
 * Failure mode: none, problems are data.
 * Ordering: reported in the order checks run, which is stable for a given file.
 */
export interface ValidationProblem {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

/**
 * Outcome of validating one fixture file.
 * Contract: `ok` is true exactly when `problems` is empty.
 * Failure mode: validation never throws, every finding is listed here.
 * Ordering: plain data.
 */
export interface ValidationResult {
  readonly ok: boolean;
  readonly problems: readonly ValidationProblem[];
}

/**
 * Result of loading a fixture tree.
 * Contract: `set` holds only valid fixtures, `problems` every finding for the rejected ones.
 * Failure mode: a broken file appears in `problems`, it never aborts the load.
 * Ordering: produced synchronously by one loader call.
 */
export interface LoadResult {
  readonly set: FixtureSet;
  readonly problems: readonly ValidationProblem[];
}
