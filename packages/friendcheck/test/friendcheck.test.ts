import * as https from 'https';
import type { AddressInfo } from 'net';
import { describe, expect, it } from 'vitest';
import {
  FriendCheck,
  SignalScorer,
  challengePage,
  extractSignals,
  leadingZeroBits,
  parseSubmission,
  proofDigest,
  readPassCookie,
  solveChallenge,
} from '@cloudfriend/friendcheck';
import type { RequestSignals } from '@cloudfriend/friendcheck';

const SECRET = 'a-secret-that-is-long-enough';

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms) => void (current += ms) };
}

describe('challenge round trip', () => {
  it('accepts a solved challenge once and hands out a pass bound to the client', () => {
    const time = clock();
    const check = new FriendCheck({ secret: SECRET, difficulty: 10, now: time.now });
    const challenge = check.issue('203.0.113.7');
    const counter = solveChallenge(challenge);
    expect(leadingZeroBits(proofDigest(challenge.nonce, counter))).toBeGreaterThanOrEqual(10);

    const result = check.verify(challenge, counter, '203.0.113.7');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(check.verifyPass(result.pass, '203.0.113.7')).toBe(true);
    expect(check.verifyPass(result.pass, '203.0.113.8')).toBe(false);
    expect(readPassCookie(`a=b; ${check.passCookie(result.pass).split(';')[0]}`)).toBe(result.pass);

    expect(check.verify(challenge, counter, '203.0.113.7')).toEqual({ ok: false, reason: 'replayed' });
  });

  it('rejects a wrong proof without burning the challenge', () => {
    const check = new FriendCheck({ secret: SECRET, difficulty: 12 });
    const challenge = check.issue('c');
    const good = solveChallenge(challenge);
    let bad = 0;
    while (leadingZeroBits(proofDigest(challenge.nonce, bad)) >= 12) bad += 1;
    expect(check.verify(challenge, bad, 'c')).toEqual({ ok: false, reason: 'bad_proof' });
    expect(check.verify(challenge, good, 'c').ok).toBe(true);
  });

  it('rejects tampering, a foreign binding, another secret and expiry', () => {
    const time = clock();
    const check = new FriendCheck({ secret: SECRET, difficulty: 8, challengeTtlMs: 5000, now: time.now });
    const challenge = check.issue('c');
    const counter = solveChallenge(challenge);
    const easier = { ...challenge, difficulty: 1 };
    expect(check.verify(easier, solveChallenge(easier), 'c')).toEqual({ ok: false, reason: 'bad_signature' });
    expect(check.verify({ ...challenge, expiresAt: challenge.expiresAt + 60_000 }, counter, 'c')).toEqual({ ok: false, reason: 'bad_signature' });
    expect(check.verify(challenge, counter, 'someone-else')).toEqual({ ok: false, reason: 'bad_signature' });
    const other = new FriendCheck({ secret: 'another-secret-of-good-size', difficulty: 8, now: time.now });
    expect(other.verify(challenge, counter, 'c')).toEqual({ ok: false, reason: 'bad_signature' });
    expect(check.verify(challenge, -1, 'c')).toEqual({ ok: false, reason: 'malformed' });
    time.advance(5000);
    expect(check.verify(challenge, counter, 'c')).toEqual({ ok: false, reason: 'expired' });
  });

  it('expires pass tokens and refuses forged ones', () => {
    const time = clock();
    const check = new FriendCheck({ secret: SECRET, passTtlMs: 1000, now: time.now });
    const pass = check.issuePass('c');
    const [expiry, mac] = pass.split('.');
    expect(check.verifyPass(`${Number(expiry) + 5000}.${mac}`, 'c')).toBe(false);
    expect(check.verifyPass('garbage', 'c')).toBe(false);
    expect(check.verifyPass(undefined, 'c')).toBe(false);
    time.advance(1000);
    expect(check.verifyPass(pass, 'c')).toBe(false);
  });

  it('issues unique nonces and refuses weak configuration', () => {
    const check = new FriendCheck({ secret: SECRET });
    const nonces = new Set(Array.from({ length: 200 }, () => check.issue('c').nonce));
    expect(nonces.size).toBe(200);
    expect(() => new FriendCheck({ secret: 'short' })).toThrow(RangeError);
    expect(() => new FriendCheck({ secret: SECRET, difficulty: 0 })).toThrow(RangeError);
  });

  it('embeds the challenge in the page and parses what the page posts back', () => {
    const check = new FriendCheck({ secret: SECRET, difficulty: 4 });
    const challenge = check.issue('c');
    const html = challengePage(challenge, 'n0nce');
    expect(html).toContain(`"nonce":"${challenge.nonce}"`);
    expect(html).toContain('<script nonce="n0nce">');
    const parsed = parseSubmission(JSON.parse(JSON.stringify({ ...challenge, counter: solveChallenge(challenge) })));
    expect(parsed).not.toBeNull();
    if (parsed !== null) expect(check.verify(parsed.challenge, parsed.counter, 'c').ok).toBe(true);
    expect(parseSubmission({ nonce: 1 })).toBeNull();
  });
});

const BROWSER_ORDER = ['Host', 'User-Agent', 'Accept', 'Accept-Language', 'Accept-Encoding', 'Sec-Fetch-Dest', 'Sec-Fetch-Mode', 'Sec-Fetch-Site'];

function browser(overrides: Partial<RequestSignals> = {}): RequestSignals {
  return {
    client: '198.51.100.1',
    headers: {
      host: 'example.test',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-GB,en;q=0.9,de;q=0.8',
      'accept-encoding': 'gzip, deflate, br',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
    },
    headerOrder: BROWSER_ORDER,
    tls: { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384' },
    ...overrides,
  };
}

describe('signal scoring', () => {
  it('gives a consistent browser a zero score', () => {
    const scorer = new SignalScorer();
    expect(scorer.score(browser())).toEqual({ score: 0, reasons: [] });
    expect(scorer.score(browser()).score).toBe(0);
  });

  it('blocks a bare client without a challenge', () => {
    const scorer = new SignalScorer();
    const result = scorer.score({ client: 'x', headers: { host: 'example.test' }, headerOrder: ['Host'], tls: { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384' } });
    expect(result.reasons).toEqual(expect.arrayContaining(['missing_user_agent', 'missing_accept', 'missing_accept_language', 'missing_accept_encoding']));
    expect(scorer.shouldBlock(result)).toBe(true);
  });

  it('flags a header order that changes between requests of one client', () => {
    const scorer = new SignalScorer();
    scorer.score(browser());
    const withCookie = browser({ headerOrder: [...BROWSER_ORDER, 'Cookie'] });
    expect(scorer.score(withCookie).reasons).not.toContain('header_order_changed');
    const shuffled = browser({ headerOrder: [...BROWSER_ORDER].reverse() });
    expect(scorer.score(shuffled).reasons).toContain('header_order_changed');
    expect(scorer.score(browser({ client: 'someone-new', headerOrder: [...BROWSER_ORDER].reverse() })).reasons).toEqual([]);
  });

  it('flags legacy TLS, weak ciphers and malformed accept-language', () => {
    const scorer = new SignalScorer();
    const legacy = scorer.score(browser({ client: 'a', tls: { version: 'TLSv1.1', cipher: 'AES256-SHA' } }));
    expect(legacy.reasons).toEqual(['tls_legacy_version', 'tls_weak_cipher']);
    const language = scorer.score(browser({ client: 'b', headers: { ...browser().headers, 'accept-language': 'en_US;;q=7' } }));
    expect(language.reasons).toEqual(['accept_language_malformed']);
  });

  it('checks sec-fetch headers for consistency with each other and with the user agent', () => {
    const scorer = new SignalScorer();
    const base = browser().headers;
    const contradiction = scorer.score(browser({ client: 'a', headers: { ...base, 'sec-fetch-mode': 'cors' } }));
    expect(contradiction.reasons).toEqual(['sec_fetch_contradiction']);
    const incomplete = scorer.score(browser({ client: 'b', headers: { ...base, 'sec-fetch-mode': undefined } }));
    expect(incomplete.reasons).toEqual(['sec_fetch_incomplete']);
    const stripped = { ...base, 'sec-fetch-dest': undefined, 'sec-fetch-mode': undefined, 'sec-fetch-site': undefined };
    expect(scorer.score(browser({ client: 'c', headers: stripped })).reasons).toEqual(['sec_fetch_expected']);
    expect(scorer.score(browser({ client: 'd', headers: { ...stripped, 'user-agent': 'curl/8.5.0' } })).reasons).toEqual([]);
  });
});

describe('extractSignals', () => {
  it('reads the TLS version and cipher from a live TLSSocket', async () => {
    const { generate } = await import('selfsigned');
    const pems = generate([{ name: 'commonName', value: 'localhost' }], { days: 1, keySize: 2048 });
    let seen: RequestSignals | undefined;
    const server = https.createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
      seen = extractSignals(req);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      https
        .get({ host: '127.0.0.1', port, path: '/', rejectUnauthorized: false, headers: { 'X-First': '1', Accept: '*/*' } }, (res) => {
          res.resume();
          res.on('end', resolve);
        })
        .on('error', reject);
    });
    server.close();
    expect(seen?.tls?.version).toMatch(/^TLSv1\.[23]$/);
    expect(seen?.tls?.cipher).toMatch(/GCM|CHACHA20/);
    expect(seen?.headerOrder.slice(0, 2)).toEqual(['X-First', 'Accept']);
    expect(seen?.client).toMatch(/127\.0\.0\.1/);
  });
});
