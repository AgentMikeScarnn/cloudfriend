import { OriginError } from '../fixtures/errors';
import type { FaultPolicy, LatencyDistribution } from '../types/config';

/**
 * Raised when a fault policy cannot be normalised.
 * Contract: `field` names the offending key.
 * Failure mode: carries code `FAULT_POLICY_INVALID`.
 * Ordering: thrown synchronously while parsing configuration or validating a fixture.
 */
export class FaultPolicyError extends OriginError {
  readonly field: string;

  constructor(field: string, message: string) {
    super('FAULT_POLICY_INVALID', `fault.${field}: ${message}`);
    this.field = field;
  }
}

/**
 * Header that seeds the fault PRNG unless a policy overrides it.
 * Contract: lower case.
 * Failure mode: none.
 * Ordering: constant.
 */
export const DEFAULT_SEED_HEADER = 'x-cloudfriend-seed';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new FaultPolicyError(field, 'must be a non negative finite number');
  }
  return value;
}

function parseLatency(value: unknown): LatencyDistribution | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    const fixed = nonNegative(value, 'latency');
    return { kind: 'uniform', minMs: fixed, maxMs: fixed };
  }
  if (!isRecord(value)) throw new FaultPolicyError('latency', 'must be a number or an object');
  if (value.distribution === 'uniform') {
    const minMs = nonNegative(value.minMs, 'latency.minMs');
    const maxMs = nonNegative(value.maxMs, 'latency.maxMs');
    if (minMs > maxMs) throw new FaultPolicyError('latency.minMs', 'must not exceed maxMs');
    return { kind: 'uniform', minMs, maxMs };
  }
  if (value.distribution === 'normal') {
    return {
      kind: 'normal',
      meanMs: nonNegative(value.meanMs, 'latency.meanMs'),
      stddevMs: nonNegative(value.stddevMs ?? 0, 'latency.stddevMs'),
    };
  }
  throw new FaultPolicyError('latency.distribution', 'must be "uniform" or "normal"');
}

/**
 * Parse and normalise a fault policy from untrusted input.
 * Contract: accepts `{ latency, failureRate, failureStatus, seedHeader }`, every key optional; `latency`
 * is a number (fixed delay) or `{ distribution: 'uniform', minMs, maxMs }` or
 * `{ distribution: 'normal', meanMs, stddevMs }`. Defaults: no latency, rate 0, status 503.
 * Failure mode: throws `FaultPolicyError` naming the first invalid field.
 * Ordering: pure; the result is frozen and can be shared between requests.
 */
export function parseFaultPolicy(input: unknown): FaultPolicy {
  if (!isRecord(input)) throw new FaultPolicyError('policy', 'must be an object');
  const failureRate = input.failureRate === undefined ? 0 : nonNegative(input.failureRate, 'failureRate');
  if (failureRate > 1) throw new FaultPolicyError('failureRate', 'must be within 0 and 1');
  const failureStatus = input.failureStatus === undefined ? 503 : input.failureStatus;
  if (typeof failureStatus !== 'number' || !Number.isInteger(failureStatus) || failureStatus < 400 || failureStatus > 599) {
    throw new FaultPolicyError('failureStatus', 'must be an integer between 400 and 599');
  }
  const seedHeader = input.seedHeader === undefined ? DEFAULT_SEED_HEADER : input.seedHeader;
  if (typeof seedHeader !== 'string' || seedHeader.trim() === '') {
    throw new FaultPolicyError('seedHeader', 'must be a non empty string');
  }
  return Object.freeze({
    latency: parseLatency(input.latency),
    failureRate,
    failureStatus,
    seedHeader: seedHeader.trim().toLowerCase(),
  });
}
