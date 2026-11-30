import type { LogLevel } from '../util/logger';

/**
 * Latency distribution of a fault policy, all values in milliseconds.
 * Contract: `uniform` has `minMs <= maxMs`, `normal` has `stddevMs >= 0`; both are non negative.
 * Failure mode: values outside the contract are rejected by `parseFaultPolicy`, never stored.
 * Ordering: plain data, safe to share between requests.
 */
export type LatencyDistribution =
  | { readonly kind: 'uniform'; readonly minMs: number; readonly maxMs: number }
  | { readonly kind: 'normal'; readonly meanMs: number; readonly stddevMs: number };

/**
 * Normalised fault policy.
 * Contract: `failureRate` is within [0, 1], `failureStatus` within [400, 599], `seedHeader` is lower case.
 * Failure mode: only produced by `parseFaultPolicy`, which throws on invalid input.
 * Ordering: the latency sample is drawn first, the failure decision is taken after the delay.
 */
export interface FaultPolicy {
  readonly latency: LatencyDistribution | null;
  readonly failureRate: number;
  readonly failureStatus: number;
  readonly seedHeader: string;
}

/**
 * Request signing settings.
 * Contract: `secret` is the shared HMAC key, `skewSeconds` the accepted distance between nonce time and now.
 * Failure mode: an empty secret disables nothing, it simply never verifies; validate it at the edge.
 * Ordering: read once per request, never mutated.
 */
export interface SigningConfig {
  readonly secret: string;
  readonly skewSeconds: number;
}

/**
 * Full server configuration.
 * Contract: `fixturesDir` is an absolute or cwd relative directory holding one directory per scenario.
 * Failure mode: a missing `fixturesDir` yields an empty fixture set and a logged error, not a crash.
 * Ordering: treated as immutable for the lifetime of a server instance.
 */
export interface ServerConfig {
  readonly fixturesDir: string;
  readonly scenarioHeader: string;
  readonly scenarioParam: string;
  readonly fault: FaultPolicy | null;
  readonly signing: SigningConfig | null;
  readonly record: boolean;
  readonly debounceMs: number;
  readonly logLevel: LogLevel;
}

/**
 * Defaults merged under user supplied configuration.
 * Contract: every `ServerConfig` key is present.
 * Failure mode: none.
 * Ordering: frozen at module load, never mutated.
 */
export const DEFAULT_SERVER_CONFIG: ServerConfig = Object.freeze({
  fixturesDir: './fixtures',
  scenarioHeader: 'x-cloudfriend-scenario',
  scenarioParam: 'scenario',
  fault: null,
  signing: null,
  record: false,
  debounceMs: 80,
  logLevel: 'info',
});
