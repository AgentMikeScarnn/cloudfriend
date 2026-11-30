import type { FaultPolicy, LatencyDistribution } from '../types/config';
import type { Prng } from './seed';

/**
 * What a fault policy did to one request.
 * Contract: `delayMs` is the delay that was waited, `failed` whether a failure must be returned.
 * Failure mode: none.
 * Ordering: plain data.
 */
export interface FaultOutcome {
  readonly delayMs: number;
  readonly failed: boolean;
}

/**
 * Sample a latency in milliseconds from a distribution.
 * Contract: `uniform` consumes one draw and returns a value within [minMs, maxMs]; `normal` consumes two
 * draws (Box Muller) and is clamped at zero.
 * Failure mode: never throws; a null distribution returns 0 and consumes no draw.
 * Ordering: advances `rand`, so the caller must keep a fixed draw order for reproducibility.
 */
export function drawLatency(distribution: LatencyDistribution | null, rand: Prng): number {
  if (distribution === null) return 0;
  if (distribution.kind === 'uniform') {
    return distribution.minMs + rand() * (distribution.maxMs - distribution.minMs);
  }
  const first = Math.max(rand(), Number.EPSILON);
  const second = rand();
  const standard = Math.sqrt(-2 * Math.log(first)) * Math.cos(2 * Math.PI * second);
  return Math.max(0, distribution.meanMs + standard * distribution.stddevMs);
}

/**
 * Decide whether a request fails.
 * Contract: consumes exactly one draw; true with probability `failureRate`. Rate 0 never fails and
 * rate 1 always fails.
 * Failure mode: never throws.
 * Ordering: must be called after `drawLatency` on the same generator.
 */
export function drawFailure(failureRate: number, rand: Prng): boolean {
  return rand() < failureRate;
}

/**
 * Apply a policy to one request: sample the latency, wait, then decide on failure.
 * Contract: the failure decision is taken only after `sleep` resolved.
 * Failure mode: rejects only when `sleep` rejects.
 * Ordering: draw order is latency first, failure second; with a seeded generator the outcome is
 * identical across runs.
 */
export async function applyFault(
  policy: FaultPolicy,
  rand: Prng,
  sleep: (ms: number) => Promise<void>,
): Promise<FaultOutcome> {
  const delayMs = drawLatency(policy.latency, rand);
  if (delayMs > 0) await sleep(delayMs);
  return { delayMs, failed: drawFailure(policy.failureRate, rand) };
}
