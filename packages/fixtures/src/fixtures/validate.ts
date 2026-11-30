import { parseFaultPolicy } from '../fault/policy';
import { isHttpMethod } from '../types/fixture';
import type { ValidationProblem, ValidationResult } from '../types/fixture';
import { OriginError } from './errors';

/**
 * Everything validation needs to know about one fixture file.
 * Contract: `exports` is the raw module export, `source` the file text used to locate line numbers.
 * Failure mode: none, any value is accepted and judged.
 * Ordering: plain data.
 */
export interface FixtureCandidate {
  readonly file: string;
  readonly method: string;
  readonly exports: unknown;
  readonly source: string;
}

/**
 * Narrow an unknown value to a plain object.
 * Contract: arrays and null are not records.
 * Failure mode: returns false, never throws.
 * Ordering: pure.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Find the 1 based line where `key` is declared in `source`.
 * Contract: matches `key:`, `key =`, `key(` and quoted keys; returns 1 when nothing matches.
 * Failure mode: none.
 * Ordering: pure.
 */
export function lineOf(source: string, key: string): number {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|[^A-Za-z0-9_$])['"]?${escaped}['"]?\\s*[:=(]`);
  const index = source.split(/\r?\n/).findIndex((line) => pattern.test(line));
  return index === -1 ? 1 : index + 1;
}

function checkResponse(response: unknown, add: (key: string, code: string, message: string) => void): void {
  if (!isRecord(response)) {
    add('response', 'BAD_RESPONSE', 'response must be an object');
    return;
  }
  const status = response.status;
  if (status !== undefined && (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)) {
    add('status', 'BAD_STATUS', 'response.status must be an integer between 100 and 599');
  }
  const headers = response.headers;
  if (headers === undefined) return;
  if (!isRecord(headers) || Object.values(headers).some((value) => typeof value !== 'string')) {
    add('headers', 'BAD_HEADERS', 'response.headers must map header names to strings');
  }
}

/**
 * Validate one fixture file structurally and collect every problem.
 * Contract: checks the method name, the export shape, handler, response and fault policy; `ok` is true
 * exactly when no problem was found.
 * Failure mode: never throws, including on hostile export values.
 * Ordering: pure; problems are listed in check order.
 */
export function validateFixture(candidate: FixtureCandidate): ValidationResult {
  const problems: ValidationProblem[] = [];
  const add = (key: string, code: string, message: string): void => {
    problems.push({ file: candidate.file, line: lineOf(candidate.source, key), code, message });
  };
  if (!isHttpMethod(candidate.method)) {
    problems.push({
      file: candidate.file,
      line: 1,
      code: 'BAD_METHOD',
      message: `file name "${candidate.method}" is not an HTTP method`,
    });
  }
  const exported = candidate.exports;
  if (!isRecord(exported)) {
    problems.push({ file: candidate.file, line: 1, code: 'NOT_OBJECT', message: 'module must export an object' });
    return { ok: false, problems };
  }
  if (exported.handler !== undefined && typeof exported.handler !== 'function') {
    add('handler', 'BAD_HANDLER', 'handler must be a function');
  }
  if (exported.response !== undefined) checkResponse(exported.response, add);
  if (exported.handler === undefined && exported.response === undefined) {
    problems.push({
      file: candidate.file,
      line: 1,
      code: 'NO_HANDLER',
      message: 'module must export a handler function or a response object',
    });
  }
  if (exported.fault !== undefined) {
    try {
      parseFaultPolicy(exported.fault);
    } catch (error: unknown) {
      const detail = error instanceof OriginError ? error.message : 'fault policy is invalid';
      add('fault', 'BAD_FAULT', detail);
    }
  }
  return { ok: problems.length === 0, problems };
}
