/**
 * Name used when a request selects no scenario.
 * Contract: a directory with this name is expected below the fixtures root.
 * Failure mode: none.
 * Ordering: constant.
 */
export const DEFAULT_SCENARIO = 'default';

/**
 * Minimal view of a request needed for selection. An Express request satisfies it.
 * Contract: header names are lower case, as Node delivers them.
 * Failure mode: none.
 * Ordering: read only.
 */
export interface ScenarioRequest {
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly query: Readonly<Record<string, unknown>>;
}

/**
 * Where to look for the scenario name.
 * Contract: `header` is matched case insensitively, `param` exactly.
 * Failure mode: none.
 * Ordering: plain data.
 */
export interface ScenarioSelectOptions {
  readonly header: string;
  readonly param: string;
}

/**
 * Selected scenario and the place it came from.
 * Contract: `name` is trimmed and never empty.
 * Failure mode: none.
 * Ordering: plain data.
 */
export interface ScenarioSelection {
  readonly name: string;
  readonly source: 'header' | 'query' | 'default';
}

function firstString(value: unknown): string | undefined {
  const candidate: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Pick the scenario for a request: header, then query param, then `default`.
 * Contract: an empty or non string value counts as absent and falls through to the next source; for a
 * repeated header or param the first value wins.
 * Failure mode: never throws; whether the scenario exists is decided later by `resolveScenarioDir`.
 * Ordering: pure, safe to call concurrently for different requests.
 */
export function selectScenario(request: ScenarioRequest, options: ScenarioSelectOptions): ScenarioSelection {
  const fromHeader = firstString(request.headers[options.header.toLowerCase()]);
  if (fromHeader !== undefined) return { name: fromHeader, source: 'header' };
  const fromQuery = firstString(request.query[options.param]);
  if (fromQuery !== undefined) return { name: fromQuery, source: 'query' };
  return { name: DEFAULT_SCENARIO, source: 'default' };
}
