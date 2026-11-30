import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFault, drawFailure, drawLatency } from '@cloudfriend/fixtures';
import { FaultPolicyError, parseFaultPolicy } from '@cloudfriend/fixtures';
import { createPrng, hashSeed } from '@cloudfriend/fixtures';
import type { LatencyDistribution } from '@cloudfriend/fixtures';

const SEED = hashSeed('pinned-seed');

describe('drawLatency', () => {
  it('samples uniform latency inside the bounds, reproducibly', () => {
    const distribution: LatencyDistribution = { kind: 'uniform', minMs: 100, maxMs: 300 };
    const first = createPrng(SEED);
    const second = createPrng(SEED);
    const samples = Array.from({ length: 200 }, () => drawLatency(distribution, first));
    expect(samples.every((value) => value >= 100 && value <= 300)).toBe(true);
    expect(samples).toEqual(Array.from({ length: 200 }, () => drawLatency(distribution, second)));
  });

  it('samples normal latency around the mean and never below zero', () => {
    const rand = createPrng(SEED);
    const samples = Array.from({ length: 4000 }, () => drawLatency({ kind: 'normal', meanMs: 200, stddevMs: 40 }, rand));
    const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
    expect(mean).toBeGreaterThan(190);
    expect(mean).toBeLessThan(210);
    const clamped = Array.from({ length: 500 }, () => drawLatency({ kind: 'normal', meanMs: 1, stddevMs: 50 }, rand));
    expect(Math.min(...clamped)).toBe(0);
  });

  it('returns zero and consumes no draw without a distribution', () => {
    let calls = 0;
    const counting = (): number => {
      calls += 1;
      return 0.5;
    };
    expect(drawLatency(null, counting)).toBe(0);
    expect(calls).toBe(0);
  });
});

describe('applyFault', () => {
  it('decides on failure only after the delay', async () => {
    const order: string[] = [];
    const rand = (): number => {
      order.push('draw');
      return 0.4;
    };
    const sleep = async (ms: number): Promise<void> => {
      order.push(`sleep:${ms}`);
    };
    const policy = parseFaultPolicy({ latency: { distribution: 'uniform', minMs: 50, maxMs: 150 }, failureRate: 0.5 });
    const outcome = await applyFault(policy, rand, sleep);
    expect(order).toEqual(['draw', 'sleep:90', 'draw']);
    expect(outcome).toEqual({ delayMs: 90, failed: true });
  });

  it('gives the same outcome for the same seed', async () => {
    const policy = parseFaultPolicy({ latency: { distribution: 'normal', meanMs: 80, stddevMs: 20 }, failureRate: 0.3 });
    const sleep = async (): Promise<void> => undefined;
    const first = await applyFault(policy, createPrng(SEED), sleep);
    const second = await applyFault(policy, createPrng(SEED), sleep);
    expect(first).toEqual(second);
  });

  it('never fails at rate 0 and always fails at rate 1', () => {
    const rand = createPrng(SEED);
    expect(Array.from({ length: 100 }, () => drawFailure(0, rand)).some(Boolean)).toBe(false);
    expect(Array.from({ length: 100 }, () => drawFailure(1, rand)).every(Boolean)).toBe(true);
  });
});

describe('parseFaultPolicy', () => {
  it('rejects invalid policies with a typed error naming the field', () => {
    expect(() => parseFaultPolicy({ failureRate: 1.5 })).toThrow(FaultPolicyError);
    expect(() => parseFaultPolicy({ latency: { distribution: 'uniform', minMs: 9, maxMs: 1 } })).toThrow(/minMs/);
    expect(() => parseFaultPolicy('fast')).toThrow(FaultPolicyError);
  });

  it('normalises a fixed delay and applies defaults', () => {
    expect(parseFaultPolicy({ latency: 120, seedHeader: ' X-Seed ' })).toEqual({
      latency: { kind: 'uniform', minMs: 120, maxMs: 120 },
      failureRate: 0,
      failureStatus: 503,
      seedHeader: 'x-seed',
    });
  });
});
