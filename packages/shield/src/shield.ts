import { SignalScorer, readPassCookie } from '@cloudfriend/friendcheck';
import type { Challenge, FriendCheck, RequestSignals } from '@cloudfriend/friendcheck';
import { BanList, RateLimiter, SlidingWindowCounter } from './limits';
import type { RateLimitSpec } from './limits';
import { RuleError, compileRules, parseWindowLimit } from './rules';
import type { CompiledRule } from './rules';

/** Everything the shield enforces for one zone. Plain JSON, as stored by the control plane. */
export interface ZonePolicy {
  /** Force a FriendCheck challenge on every client without a valid pass. */
  readonly underAttack?: boolean;
  /** Ordered rule documents, see `RuleSpec`. */
  readonly rules?: readonly unknown[];
  readonly rateLimit?: RateLimitSpec;
  /** Ban a client for `ttlMs` once it was throttled `afterViolations` times within `ttlMs`. */
  readonly ban?: { readonly afterViolations: number; readonly ttlMs: number };
}

export interface ShieldRequest {
  readonly zone: string;
  readonly method: string;
  readonly path: string;
  /** Declared body size in bytes, 0 when there is no body. */
  readonly bodySize: number;
  readonly signals: RequestSignals;
}

export interface Decision {
  readonly action: 'allow' | 'block' | 'challenge' | 'throttle';
  /** HTTP status the edge should answer with when the request is not allowed. */
  readonly status: 200 | 403 | 429;
  readonly reason: string;
  readonly ruleId: string | null;
  readonly score: number;
  /** Ids of `log` rules that matched before the decision was taken. */
  readonly logged: readonly string[];
  /** Present for `challenge`. */
  readonly challenge: Challenge | null;
  /** Present for `throttle` and for a ban. */
  readonly retryAfterSeconds: number | null;
}

interface ZoneState {
  readonly fingerprint: string;
  readonly underAttack: boolean;
  readonly rules: readonly CompiledRule[];
  readonly limiter: RateLimiter | null;
  readonly ruleCounters: Map<string, SlidingWindowCounter>;
  readonly ban: { afterViolations: number; ttlMs: number } | null;
  readonly violations: SlidingWindowCounter | null;
}

export interface ShieldOptions {
  readonly friendcheck: FriendCheck;
  readonly scorer?: SignalScorer;
  readonly now?: () => number;
}

function parseRateLimit(value: RateLimitSpec): RateLimitSpec {
  const perClient = parseWindowLimit(value.perClient, 'rateLimit.perClient');
  const perZone = value.perZone === undefined ? undefined : parseWindowLimit(value.perZone, 'rateLimit.perZone');
  const burst = value.burst;
  if (burst !== undefined && !(burst.capacity >= 1 && burst.refillPerSecond > 0)) {
    throw new RuleError('rateLimit.burst', 'needs capacity >= 1 and refillPerSecond > 0');
  }
  return { perClient, perZone, burst };
}

function parseBan(ban: ZonePolicy['ban']): { afterViolations: number; ttlMs: number } | null {
  if (ban === undefined) return null;
  if (!(Number.isInteger(ban.afterViolations) && ban.afterViolations >= 1 && ban.ttlMs > 0)) {
    throw new RuleError('ban', 'needs afterViolations >= 1 and ttlMs > 0');
  }
  return { afterViolations: ban.afterViolations, ttlMs: ban.ttlMs };
}

/** Check that a policy compiles, without installing it anywhere. Throws `RuleError`. */
export function validateZonePolicy(policy: ZonePolicy): void {
  compileRules(policy.rules ?? []);
  if (policy.rateLimit !== undefined) parseRateLimit(policy.rateLimit);
  parseBan(policy.ban);
}

/**
 * Request filter in front of routing. Decision order for a request:
 * ban list, anomaly score, rules in order, zone rate limit, under attack challenge, allow.
 */
export class Shield {
  readonly bans = new BanList();
  private readonly friendcheck: FriendCheck;
  private readonly scorer: SignalScorer;
  private readonly now: () => number;
  private readonly zones = new Map<string, ZoneState>();

  constructor(options: ShieldOptions) {
    this.friendcheck = options.friendcheck;
    this.scorer = options.scorer ?? new SignalScorer();
    this.now = options.now ?? Date.now;
  }

  /**
   * Install the policy of a zone. Throws `RuleError` and leaves the previous policy in place when the
   * new one does not compile. Applying an unchanged policy keeps all counters.
   */
  configure(zone: string, policy: ZonePolicy): void {
    const fingerprint = JSON.stringify(policy);
    if (this.zones.get(zone)?.fingerprint === fingerprint) return;
    const rules = compileRules(policy.rules ?? []);
    const ruleCounters = new Map<string, SlidingWindowCounter>();
    for (const rule of rules) {
      if (rule.throttle !== null) ruleCounters.set(rule.id, new SlidingWindowCounter(rule.throttle.windowMs));
    }
    const ban = parseBan(policy.ban);
    this.zones.set(zone, {
      fingerprint,
      underAttack: policy.underAttack === true,
      rules,
      limiter: policy.rateLimit === undefined ? null : new RateLimiter(parseRateLimit(policy.rateLimit)),
      ruleCounters,
      ban,
      violations: ban === null ? null : new SlidingWindowCounter(ban.ttlMs),
    });
  }

  removeZone(zone: string): void {
    this.zones.delete(zone);
  }

  zoneNames(): string[] {
    return [...this.zones.keys()];
  }

  inspect(request: ShieldRequest): Decision {
    const now = this.now();
    const client = request.signals.client;
    const banKey = `${request.zone}|${client}`;
    const score = this.scorer.score(request.signals);
    const logged: string[] = [];
    const decide = (action: Decision['action'], reason: string, extra: Partial<Decision> = {}): Decision => ({
      action,
      status: action === 'allow' ? 200 : action === 'throttle' ? 429 : 403,
      reason,
      ruleId: null,
      score: score.score,
      logged,
      challenge: action === 'challenge' ? this.friendcheck.issue(client) : null,
      retryAfterSeconds: null,
      ...extra,
    });

    const banned = this.bans.remainingMs(banKey, now);
    if (banned > 0) return decide('block', 'banned', { retryAfterSeconds: Math.ceil(banned / 1000) });
    if (this.scorer.shouldBlock(score)) return decide('block', `anomaly_score:${score.reasons.join(',')}`);

    const state = this.zones.get(request.zone);
    if (state === undefined) return decide('allow', 'no_policy');

    const hasPass = this.friendcheck.verifyPass(readPassCookie(request.signals.headers.cookie), client);
    const throttled = (reason: string, retryAfterMs: number, ruleId: string | null): Decision => {
      if (state.ban !== null && state.violations !== null && state.violations.hit(client, now) >= state.ban.afterViolations) {
        this.bans.ban(banKey, state.ban.ttlMs, now);
      }
      return decide('throttle', reason, { ruleId, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) });
    };

    const facts = {
      method: request.method,
      path: request.path,
      headers: request.signals.headers,
      bodySize: request.bodySize,
      anomalyScore: score.score,
    };
    for (const rule of state.rules) {
      if (!rule.matches(facts)) continue;
      if (rule.action === 'log') {
        logged.push(rule.id);
      } else if (rule.action === 'allow') {
        return decide('allow', 'rule', { ruleId: rule.id });
      } else if (rule.action === 'block') {
        return decide('block', 'rule', { ruleId: rule.id });
      } else if (rule.action === 'challenge') {
        if (!hasPass) return decide('challenge', 'rule', { ruleId: rule.id });
      } else if (rule.throttle !== null) {
        const counter = state.ruleCounters.get(rule.id);
        if (counter !== undefined && counter.hit(client, now) > rule.throttle.limit) {
          return throttled('rule', counter.retryAfterMs(client, now, rule.throttle.limit), rule.id);
        }
      }
    }

    if (state.limiter !== null) {
      const verdict = state.limiter.check(client, now);
      if (!verdict.allowed) return throttled(`rate_limit:${verdict.scope}`, verdict.retryAfterMs, null);
    }
    if (state.underAttack && !hasPass) return decide('challenge', 'under_attack');
    return decide('allow', 'default');
  }
}
