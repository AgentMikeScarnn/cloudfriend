import type { IncomingHttpHeaders } from 'http';

export const ACTIONS = ['allow', 'block', 'challenge', 'throttle', 'log'] as const;
export type Action = (typeof ACTIONS)[number];

/** Conditions of a rule. Every condition that is present must hold for the rule to match. */
export interface RuleConditions {
  /** HTTP methods, compared case insensitively. */
  readonly methods?: readonly string[];
  /** Regular expression tested against the request path (without the query string). */
  readonly pathRegex?: string;
  /** Media types compared against the `content-type` header without parameters. */
  readonly contentTypes?: readonly string[];
  /** Headers that must be present. */
  readonly headerPresent?: readonly string[];
  /** Headers that must be absent. */
  readonly headerAbsent?: readonly string[];
  /** Matches when the declared body size is strictly larger. */
  readonly bodySizeOver?: number;
  /** Matches when the FriendCheck anomaly score is at least this value. */
  readonly anomalyScoreAtLeast?: number;
}

export interface WindowLimit {
  readonly limit: number;
  readonly windowMs: number;
}

/** A rule as it is stored and transported: plain JSON. */
export interface RuleSpec {
  readonly id: string;
  readonly action: Action;
  readonly when: RuleConditions;
  /** Per client limit applied by a `throttle` rule. Required for that action, rejected for others. */
  readonly throttle?: WindowLimit;
  readonly description?: string;
  readonly enabled?: boolean;
}

/** The request properties rules can match on. */
export interface RequestFacts {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly bodySize: number;
  readonly anomalyScore: number;
}

export interface CompiledRule {
  readonly id: string;
  readonly action: Action;
  readonly throttle: WindowLimit | null;
  matches(facts: RequestFacts): boolean;
}

/** Raised when a rule document cannot be compiled. `path` points at the offending field. */
export class RuleError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = 'RuleError';
  }
}

type Matcher = (facts: RequestFacts) => boolean;

const CONDITION_KEYS = ['methods', 'pathRegex', 'contentTypes', 'headerPresent', 'headerAbsent', 'bodySizeOver', 'anomalyScoreAtLeast'];
const RULE_KEYS = ['id', 'action', 'when', 'throttle', 'description', 'enabled'];
const MAX_REGEX_LENGTH = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new RuleError(path, 'must be a non empty array of strings');
  return value.map((item: unknown) => {
    if (typeof item !== 'string' || item === '') throw new RuleError(path, 'must be a non empty array of strings');
    return item;
  });
}

function nonNegative(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new RuleError(path, 'must be a non negative number');
  return value;
}

function isAction(value: unknown): value is Action {
  return ACTIONS.some((known) => known === value);
}

export function parseWindowLimit(value: unknown, path: string): WindowLimit {
  if (!isRecord(value)) throw new RuleError(path, 'must be an object with limit and windowMs');
  const { limit, windowMs } = value;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) throw new RuleError(`${path}.limit`, 'must be a positive integer');
  if (typeof windowMs !== 'number' || !Number.isInteger(windowMs) || windowMs < 1) {
    throw new RuleError(`${path}.windowMs`, 'must be a positive integer');
  }
  return { limit, windowMs };
}

function mediaType(headers: IncomingHttpHeaders): string {
  return (headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function compileConditions(when: Record<string, unknown>, path: string): Matcher[] {
  for (const key of Object.keys(when)) {
    if (!CONDITION_KEYS.includes(key)) throw new RuleError(`${path}.${key}`, 'unknown condition');
  }
  const matchers: Matcher[] = [];
  if (when.methods !== undefined) {
    const methods = new Set(stringList(when.methods, `${path}.methods`).map((method) => method.toUpperCase()));
    matchers.push((facts) => methods.has(facts.method.toUpperCase()));
  }
  if (when.pathRegex !== undefined) {
    const source = when.pathRegex;
    if (typeof source !== 'string' || source === '' || source.length > MAX_REGEX_LENGTH) {
      throw new RuleError(`${path}.pathRegex`, `must be a non empty string of at most ${MAX_REGEX_LENGTH} characters`);
    }
    let regex: RegExp;
    try {
      regex = new RegExp(source);
    } catch (error: unknown) {
      throw new RuleError(`${path}.pathRegex`, error instanceof Error ? error.message : 'invalid regular expression');
    }
    matchers.push((facts) => regex.test(facts.path));
  }
  if (when.contentTypes !== undefined) {
    const types = new Set(stringList(when.contentTypes, `${path}.contentTypes`).map((type) => type.toLowerCase()));
    matchers.push((facts) => types.has(mediaType(facts.headers)));
  }
  if (when.headerPresent !== undefined) {
    const names = stringList(when.headerPresent, `${path}.headerPresent`).map((name) => name.toLowerCase());
    matchers.push((facts) => names.every((name) => facts.headers[name] !== undefined));
  }
  if (when.headerAbsent !== undefined) {
    const names = stringList(when.headerAbsent, `${path}.headerAbsent`).map((name) => name.toLowerCase());
    matchers.push((facts) => names.every((name) => facts.headers[name] === undefined));
  }
  if (when.bodySizeOver !== undefined) {
    const size = nonNegative(when.bodySizeOver, `${path}.bodySizeOver`);
    matchers.push((facts) => facts.bodySize > size);
  }
  if (when.anomalyScoreAtLeast !== undefined) {
    const score = nonNegative(when.anomalyScoreAtLeast, `${path}.anomalyScoreAtLeast`);
    matchers.push((facts) => facts.anomalyScore >= score);
  }
  return matchers;
}

/**
 * Compile one rule document into a matcher. A rule with an empty `when` matches every request.
 * Throws `RuleError` for unknown keys, wrong types, an invalid regular expression or a throttle
 * block on a rule that does not throttle.
 */
export function compileRule(value: unknown, path = 'rule'): CompiledRule {
  if (!isRecord(value)) throw new RuleError(path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!RULE_KEYS.includes(key)) throw new RuleError(`${path}.${key}`, 'unknown field');
  }
  const { id, action, when, throttle, enabled } = value;
  if (typeof id !== 'string' || id === '') throw new RuleError(`${path}.id`, 'must be a non empty string');
  if (!isAction(action)) throw new RuleError(`${path}.action`, `must be one of ${ACTIONS.join(', ')}`);
  if (!isRecord(when)) throw new RuleError(`${path}.when`, 'must be an object');
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new RuleError(`${path}.enabled`, 'must be a boolean');
  if (action === 'throttle' && throttle === undefined) throw new RuleError(`${path}.throttle`, 'is required for the throttle action');
  if (action !== 'throttle' && throttle !== undefined) throw new RuleError(`${path}.throttle`, 'is only valid for the throttle action');
  const limit = throttle === undefined ? null : parseWindowLimit(throttle, `${path}.throttle`);
  const matchers = compileConditions(when, `${path}.when`);
  const active = enabled !== false;
  return {
    id,
    action,
    throttle: limit,
    matches: (facts) => active && matchers.every((matcher) => matcher(facts)),
  };
}

/** Compile an ordered rule list. Rule ids must be unique. */
export function compileRules(value: unknown): CompiledRule[] {
  if (!Array.isArray(value)) throw new RuleError('rules', 'must be an array');
  const seen = new Set<string>();
  return value.map((item: unknown, index) => {
    const rule = compileRule(item, `rules[${index}]`);
    if (seen.has(rule.id)) throw new RuleError(`rules[${index}].id`, `duplicate rule id "${rule.id}"`);
    seen.add(rule.id);
    return rule;
  });
}
