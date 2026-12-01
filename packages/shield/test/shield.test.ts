import { describe, expect, it } from 'vitest';
import { FriendCheck, PASS_COOKIE, solveChallenge } from '@cloudfriend/friendcheck';
import type { RequestSignals } from '@cloudfriend/friendcheck';
import { BanList, RateLimiter, RuleError, Shield, SlidingWindowCounter, TokenBucket, compileRule, compileRules } from '@cloudfriend/shield';
import type { RequestFacts, RuleSpec, ShieldRequest } from '@cloudfriend/shield';

function facts(overrides: Partial<RequestFacts> = {}): RequestFacts {
  return { method: 'GET', path: '/', headers: {}, bodySize: 0, anomalyScore: 0, ...overrides };
}

describe('rule compilation', () => {
  it('matches on method, path regex, content type, headers, body size and anomaly score', () => {
    const spec: RuleSpec = {
      id: 'upload',
      action: 'block',
      when: {
        methods: ['post', 'PUT'],
        pathRegex: '^/upload(/|$)',
        contentTypes: ['application/json'],
        headerPresent: ['X-Api-Key'],
        headerAbsent: ['x-internal'],
        bodySizeOver: 1024,
        anomalyScoreAtLeast: 20,
      },
    };
    const rule = compileRule(spec);
    const hit = facts({
      method: 'POST',
      path: '/upload/a',
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-api-key': 'k' },
      bodySize: 2048,
      anomalyScore: 20,
    });
    expect(rule.matches(hit)).toBe(true);
    expect(rule.matches({ ...hit, method: 'GET' })).toBe(false);
    expect(rule.matches({ ...hit, path: '/uploads' })).toBe(false);
    expect(rule.matches({ ...hit, headers: { ...hit.headers, 'content-type': 'text/plain' } })).toBe(false);
    expect(rule.matches({ ...hit, headers: { 'content-type': 'application/json' } })).toBe(false);
    expect(rule.matches({ ...hit, headers: { ...hit.headers, 'x-internal': '1' } })).toBe(false);
    expect(rule.matches({ ...hit, bodySize: 1024 })).toBe(false);
    expect(rule.matches({ ...hit, anomalyScore: 19 })).toBe(false);
  });

  it('rejects documents that would silently never match', () => {
    const bad: Array<[unknown, string]> = [
      [{ id: 'a', action: 'drop', when: {} }, 'rule.action'],
      [{ id: 'a', action: 'block', when: { pathRegex: '(' } }, 'rule.when.pathRegex'],
      [{ id: 'a', action: 'block', when: { path: '/x' } }, 'rule.when.path'],
      [{ id: 'a', action: 'block', when: { methods: [] } }, 'rule.when.methods'],
      [{ id: 'a', action: 'throttle', when: {} }, 'rule.throttle'],
      [{ id: 'a', action: 'block', when: {}, throttle: { limit: 1, windowMs: 1 } }, 'rule.throttle'],
      [{ id: '', action: 'block', when: {} }, 'rule.id'],
    ];
    for (const [document, path] of bad) {
      let caught: unknown;
      try {
        compileRule(document);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RuleError);
      expect((caught as RuleError).path).toBe(path);
    }
    expect(() =>
      compileRules([
        { id: 'a', action: 'log', when: {} },
        { id: 'a', action: 'log', when: {} },
      ]),
    ).toThrow(/duplicate/);
    expect(compileRule({ id: 'off', action: 'block', when: {}, enabled: false }).matches(facts())).toBe(false);
  });
});

describe('counters', () => {
  it('slides the window instead of resetting at the boundary', () => {
    const counter = new SlidingWindowCounter(1000);
    for (let i = 0; i < 10; i += 1) counter.hit('ip', 900);
    expect(counter.estimate('ip', 999)).toBe(10);
    expect(counter.estimate('ip', 1500)).toBeCloseTo(5, 5);
    expect(counter.hit('ip', 1500)).toBeCloseTo(6, 5);
    expect(counter.estimate('ip', 3000)).toBe(0);
    expect(counter.estimate('other', 900)).toBe(0);
  });

  it('refills the token bucket continuously up to its capacity', () => {
    const bucket = new TokenBucket(3, 2);
    expect([bucket.take('ip', 0), bucket.take('ip', 0), bucket.take('ip', 0), bucket.take('ip', 0)]).toEqual([true, true, true, false]);
    expect(bucket.retryAfterMs('ip', 0)).toBe(500);
    expect(bucket.take('ip', 499)).toBe(false);
    expect(bucket.take('ip', 500)).toBe(true);
    expect(bucket.tokens('ip', 60_000)).toBe(3);
  });

  it('limits per client, per zone and per burst', () => {
    const limiter = new RateLimiter({
      perClient: { limit: 4, windowMs: 1000 },
      perZone: { limit: 7, windowMs: 1000 },
      burst: { capacity: 2, refillPerSecond: 100 },
    });
    expect(limiter.check('a', 0)).toEqual({ allowed: true });
    expect(limiter.check('a', 0)).toEqual({ allowed: true });
    expect(limiter.check('a', 0)).toMatchObject({ allowed: false, scope: 'burst', retryAfterMs: 10 });
    expect(limiter.check('a', 100)).toEqual({ allowed: true });
    expect(limiter.check('a', 200)).toMatchObject({ allowed: false, scope: 'client' });
    expect(limiter.check('b', 200)).toEqual({ allowed: true });
    expect(limiter.check('c', 200)).toEqual({ allowed: true });
    expect(limiter.check('d', 200)).toMatchObject({ allowed: false, scope: 'zone' });
  });

  it('expires bans after their TTL', () => {
    const bans = new BanList();
    bans.ban('ip', 1000, 0);
    expect(bans.isBanned('ip', 999)).toBe(true);
    expect(bans.entries(500)).toEqual([{ key: 'ip', remainingMs: 500 }]);
    expect(bans.isBanned('ip', 1000)).toBe(false);
    expect(bans.entries(1000)).toEqual([]);
  });
});

const BROWSER_HEADERS: Record<string, string> = {
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  accept: 'text/html',
  'accept-language': 'en-US,en;q=0.5',
  'accept-encoding': 'gzip, br',
};

interface RequestOverrides {
  zone?: string;
  path?: string;
  client?: string;
  headers?: Record<string, string>;
}

function setup(): { shield: Shield; check: FriendCheck; time: { value: number }; request: (overrides?: RequestOverrides) => ShieldRequest } {
  const time = { value: 1_000_000 };
  const check = new FriendCheck({ secret: 'shield-test-secret-0123456789', difficulty: 8, now: () => time.value });
  const shield = new Shield({ friendcheck: check, now: () => time.value });
  const request = (overrides: RequestOverrides = {}): ShieldRequest => {
    const signals: RequestSignals = {
      client: overrides.client ?? '192.0.2.1',
      headers: { ...BROWSER_HEADERS, ...overrides.headers },
      headerOrder: Object.keys(BROWSER_HEADERS),
    };
    return { zone: overrides.zone ?? 'z', method: 'GET', path: overrides.path ?? '/', bodySize: 0, signals };
  };
  return { shield, check, time, request };
}

describe('Shield.inspect', () => {
  it('applies rules in order: log, allow, block', () => {
    const { shield, request } = setup();
    shield.configure('z', {
      rules: [
        { id: 'audit', action: 'log', when: { pathRegex: '^/admin' } },
        { id: 'health', action: 'allow', when: { pathRegex: '^/admin/health$' } },
        { id: 'no-admin', action: 'block', when: { pathRegex: '^/admin' } },
      ],
    });
    expect(shield.inspect(request({ path: '/' }))).toMatchObject({ action: 'allow', status: 200, reason: 'default', logged: [] });
    expect(shield.inspect(request({ path: '/admin/health' }))).toMatchObject({ action: 'allow', ruleId: 'health', logged: ['audit'] });
    expect(shield.inspect(request({ path: '/admin/users' }))).toMatchObject({ action: 'block', status: 403, ruleId: 'no-admin', logged: ['audit'] });
    expect(shield.inspect(request({ zone: 'unknown', path: '/admin' }))).toMatchObject({ action: 'allow', reason: 'no_policy' });
  });

  it('throttles a burst with 429 and bans a client that keeps going', () => {
    const { shield, time, request } = setup();
    shield.configure('z', {
      rules: [{ id: 'login', action: 'throttle', when: { pathRegex: '^/login' }, throttle: { limit: 3, windowMs: 10_000 } }],
      ban: { afterViolations: 2, ttlMs: 60_000 },
    });
    const login = request({ path: '/login' });
    expect([1, 2, 3].map(() => shield.inspect(login).action)).toEqual(['allow', 'allow', 'allow']);
    const fourth = shield.inspect(login);
    expect(fourth).toMatchObject({ action: 'throttle', status: 429, ruleId: 'login' });
    expect(fourth.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(shield.inspect(request({ path: '/login', client: '192.0.2.99' })).action).toBe('allow');
    expect(shield.inspect(login).action).toBe('throttle');
    expect(shield.inspect(request({ path: '/' }))).toMatchObject({ action: 'block', reason: 'banned', retryAfterSeconds: 60 });
    time.value += 60_000;
    expect(shield.inspect(request({ path: '/' })).action).toBe('allow');
  });

  it('keeps counters when the same policy is applied again and resets them when it changes', () => {
    const { shield, request } = setup();
    const policy = { rateLimit: { perClient: { limit: 2, windowMs: 60_000 } } };
    shield.configure('z', policy);
    shield.inspect(request());
    shield.inspect(request());
    shield.configure('z', JSON.parse(JSON.stringify(policy)) as typeof policy);
    expect(shield.inspect(request())).toMatchObject({ action: 'throttle', reason: 'rate_limit:client' });
    shield.configure('z', { rateLimit: { perClient: { limit: 3, windowMs: 60_000 } } });
    expect(shield.inspect(request()).action).toBe('allow');
    expect(() => shield.configure('z', { rules: [{ id: 'x', action: 'nope', when: {} }] })).toThrow(RuleError);
    expect(shield.inspect(request()).action).toBe('allow');
  });

  it('forces a challenge under attack and lets the solved pass through', () => {
    const { shield, check, request } = setup();
    shield.configure('z', { underAttack: true });
    const first = shield.inspect(request());
    expect(first).toMatchObject({ action: 'challenge', status: 403, reason: 'under_attack' });
    if (first.challenge === null) throw new Error('challenge missing');
    const verified = check.verify(first.challenge, solveChallenge(first.challenge), '192.0.2.1');
    if (!verified.ok) throw new Error(verified.reason);
    const cookie = `${PASS_COOKIE}=${verified.pass}`;
    expect(shield.inspect(request({ headers: { cookie } })).action).toBe('allow');
    expect(shield.inspect(request({ headers: { cookie }, client: '192.0.2.50' })).action).toBe('challenge');
  });

  it('blocks a high anomaly score outright, even under attack, and exposes the score to rules', () => {
    const { shield, request } = setup();
    shield.configure('z', { underAttack: true, rules: [{ id: 'odd', action: 'block', when: { anomalyScoreAtLeast: 15 } }] });
    const bare: ShieldRequest = { zone: 'z', method: 'GET', path: '/', bodySize: 0, signals: { client: '192.0.2.7', headers: {}, headerOrder: [] } };
    const decision = shield.inspect(bare);
    expect(decision.action).toBe('block');
    expect(decision.reason).toMatch(/^anomaly_score:/);
    expect(decision.challenge).toBeNull();
    const mild = request({ client: '192.0.2.8', headers: { 'accept-language': 'not a language!!' } });
    expect(shield.inspect(mild)).toMatchObject({ action: 'block', ruleId: 'odd', score: 20 });
  });
});
