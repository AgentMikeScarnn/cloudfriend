/**
 * Base class for every error raised by the fixture origin.
 * Contract: `code` is a stable machine readable string that never changes between releases.
 * Failure mode: none, construction cannot fail.
 * Ordering: instances are immutable after construction and safe to share between requests.
 */
export class OriginError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/**
 * Raised when a fixture file cannot be used at all (unknown method, unreadable root).
 * Contract: `file` is the absolute path of the offending fixture or directory.
 * Failure mode: carries code `FIXTURE_INVALID`.
 * Ordering: thrown synchronously by the loader and resolver, never from a request handler.
 */
export class FixtureError extends OriginError {
  readonly file: string;

  constructor(file: string, message: string) {
    super('FIXTURE_INVALID', `${message} (${file})`);
    this.file = file;
  }
}

/**
 * Raised when a selected scenario has no directory on disk.
 * Contract: `resolvedPath` is the absolute path that was checked, `scenario` the requested name.
 * Failure mode: carries code `SCENARIO_NOT_FOUND`.
 * Ordering: raised per request after selection, before any fixture handler runs.
 */
export class ScenarioNotFoundError extends OriginError {
  readonly scenario: string;
  readonly resolvedPath: string;

  constructor(scenario: string, resolvedPath: string) {
    super('SCENARIO_NOT_FOUND', `scenario "${scenario}" not found at ${resolvedPath}`);
    this.scenario = scenario;
    this.resolvedPath = resolvedPath;
  }
}
