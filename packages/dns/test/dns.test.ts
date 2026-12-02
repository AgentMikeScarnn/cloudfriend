import * as dgram from 'dgram';
import type { AddressInfo } from 'net';
import * as tls from 'tls';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLASS_IN,
  DOH_MEDIA_TYPE,
  FLAG,
  RCODE,
  Resolver,
  TYPE,
  ZoneParseError,
  buildResponse,
  decodeMessage,
  devCertificate,
  encodeQuery,
  formatAddress,
  parseZone,
  readName,
  startDns,
} from '@cloudfriend/dns';
import type { DnsServers, Upstream } from '@cloudfriend/dns';
import { Registry } from '@cloudfriend/telemetry';

const ZONE = `
$ORIGIN example.test.
$TTL 120
@      IN NS   ns1
ns1    IN A    192.0.2.53
app    30 IN A 192.0.2.10
app    30 IN A 192.0.2.11
app    IN AAAA 2001:db8::10
www    IN CNAME app
mail   IN MX 10 mx.example.net.
@      IN TXT "v=test one" "two"   ; trailing comment
`;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** UDP server answering every A query with `address`, counting the queries it saw. */
async function fakeUpstream(address: number[] | null, ttl = 60): Promise<Upstream & { queries: () => number }> {
  const socket = dgram.createSocket('udp4');
  let count = 0;
  socket.on('message', (message, remote) => {
    count += 1;
    if (address === null) return;
    const query = decodeMessage(message);
    const question = query.questions[0];
    if (question === undefined) return;
    const record = { name: question.name, type: TYPE.A, class: CLASS_IN, ttl, data: Buffer.from(address) };
    socket.send(buildResponse(query, RCODE.NOERROR, [record], false), remote.port, remote.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  cleanups.push(() => socket.close());
  return { host: '127.0.0.1', port: socket.address().port, queries: () => count };
}

function addresses(response: Buffer): string[] {
  return decodeMessage(response)
    .answers.filter((record) => record.type === TYPE.A || record.type === TYPE.AAAA)
    .map(formatAddress);
}

describe('zone parser', () => {
  const zone = parseZone(ZONE);

  it('parses owners, TTLs and record data', () => {
    expect(zone.origin).toBe('example.test');
    const app = zone.lookup('APP.example.test.', TYPE.A);
    expect(app.rcode).toBe(RCODE.NOERROR);
    expect(app.answers.map((record) => [record.ttl, formatAddress(record)])).toEqual([
      [30, '192.0.2.10'],
      [30, '192.0.2.11'],
    ]);
    expect(formatAddress(zone.lookup('app.example.test', TYPE.AAAA).answers[0]!)).toBe('2001:db8:0:0:0:0:0:10');
    const mx = zone.lookup('mail.example.test', TYPE.MX).answers[0]!;
    expect(mx.data.readUInt16BE(0)).toBe(10);
    expect(readName(mx.data, 2).name).toBe('mx.example.net');
    const txt = zone.lookup('example.test', TYPE.TXT).answers[0]!;
    expect(txt.ttl).toBe(120);
    expect(txt.data.toString('latin1')).toBe('\x0av=test one\x03two');
  });

  it('follows a CNAME and distinguishes NXDOMAIN from an empty answer', () => {
    const www = zone.lookup('www.example.test', TYPE.A);
    expect(www.answers.map((record) => record.type)).toEqual([TYPE.CNAME, TYPE.A, TYPE.A]);
    expect(zone.lookup('missing.example.test', TYPE.A)).toEqual({ rcode: RCODE.NXDOMAIN, answers: [] });
    expect(zone.lookup('ns1.example.test', TYPE.AAAA)).toEqual({ rcode: RCODE.NOERROR, answers: [] });
  });

  it('reports the line of a bad record', () => {
    expect(() => parseZone('$ORIGIN a.test.\nhost IN A 999.1.1.1\n')).toThrow(ZoneParseError);
    expect(() => parseZone('$ORIGIN a.test.\n\nhost IN SRV 1 2 3 x\n')).toThrow(/line 3/);
    expect(() => parseZone('host IN A 192.0.2.1\n')).toThrow(/before \$ORIGIN/);
  });
});

describe('resolver', () => {
  it('answers authoritatively from a zone without touching the upstream', async () => {
    const upstream = await fakeUpstream([198, 51, 100, 1]);
    const resolver = new Resolver({ zones: [parseZone(ZONE)], upstreams: [upstream] });
    const response = await resolver.resolve(encodeQuery(0x1234, 'app.example.test', TYPE.A));
    const decoded = decodeMessage(response);
    expect(decoded.id).toBe(0x1234);
    expect(decoded.flags & FLAG.AA).toBe(FLAG.AA);
    expect(addresses(response)).toEqual(['192.0.2.10', '192.0.2.11']);
    const missing = decodeMessage(await resolver.resolve(encodeQuery(1, 'nope.example.test', TYPE.A)));
    expect(missing.flags & 0x0f).toBe(RCODE.NXDOMAIN);
    expect(upstream.queries()).toBe(0);
  });

  it('serves a cache hit with an aged TTL and refetches after expiry', async () => {
    const upstream = await fakeUpstream([198, 51, 100, 7], 60);
    let now = 1_000_000;
    const registry = new Registry();
    const resolver = new Resolver({ upstreams: [upstream], now: () => now, registry });

    const first = await resolver.resolve(encodeQuery(1, 'cached.example.org', TYPE.A));
    expect(addresses(first)).toEqual(['198.51.100.7']);
    expect(upstream.queries()).toBe(1);

    now += 20_000;
    const second = decodeMessage(await resolver.resolve(encodeQuery(2, 'CACHED.example.org', TYPE.A)));
    expect(upstream.queries()).toBe(1);
    expect(second.id).toBe(2);
    expect(second.answers[0]?.ttl).toBe(40);

    now += 40_000;
    const third = decodeMessage(await resolver.resolve(encodeQuery(3, 'cached.example.org', TYPE.A)));
    expect(upstream.queries()).toBe(2);
    expect(third.answers[0]?.ttl).toBe(60);

    const hits = registry.counter('dns_queries_total', '');
    expect([hits.value({ source: 'upstream' }), hits.value({ source: 'cache' })]).toEqual([2, 1]);
  });

  it('falls back to the next upstream after a timeout and answers SERVFAIL when all fail', async () => {
    const silent = await fakeUpstream(null);
    const healthy = await fakeUpstream([198, 51, 100, 9]);
    const resolver = new Resolver({ upstreams: [silent, healthy], timeoutMs: 150 });
    const started = Date.now();
    const response = await resolver.resolve(encodeQuery(9, 'fallback.example.org', TYPE.A));
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(addresses(response)).toEqual(['198.51.100.9']);
    expect(silent.queries()).toBe(1);

    const dead = new Resolver({ upstreams: [silent], timeoutMs: 100 });
    const failed = decodeMessage(await dead.resolve(encodeQuery(10, 'down.example.org', TYPE.A)));
    expect(failed.flags & 0x0f).toBe(RCODE.SERVFAIL);
    expect(dead.cache.size).toBe(0);
  });

  it('answers FORMERR to a message that is not a single question query', async () => {
    const resolver = new Resolver();
    const response = buildResponse(decodeMessage(encodeQuery(5, 'a.test', TYPE.A)), RCODE.NOERROR, [], false);
    expect(decodeMessage(await resolver.resolve(response)).flags & 0x0f).toBe(RCODE.FORMERR);
  });
});

describe('DoH and DoT servers', () => {
  async function start(withTls: boolean): Promise<{ servers: DnsServers; dohPort: number }> {
    const resolver = new Resolver({ zones: [parseZone(ZONE)] });
    const material = withTls ? devCertificate(['localhost']) : undefined;
    const servers = await startDns({ resolver, host: '127.0.0.1', dohPort: 0, dotPort: 0, tls: material });
    cleanups.push(() => servers.close());
    return { servers, dohPort: (servers.doh.address() as AddressInfo).port };
  }

  it('answers GET with ?dns= base64url and POST with application/dns-message', async () => {
    const { dohPort } = await start(false);
    const base = `http://127.0.0.1:${dohPort}/dns-query`;
    const query = encodeQuery(0, 'app.example.test', TYPE.A);

    const viaGet = await fetch(`${base}?dns=${query.toString('base64url')}`);
    expect(viaGet.status).toBe(200);
    expect(viaGet.headers.get('content-type')).toBe(DOH_MEDIA_TYPE);
    expect(viaGet.headers.get('cache-control')).toBe('max-age=30');
    expect(addresses(Buffer.from(await viaGet.arrayBuffer()))).toEqual(['192.0.2.10', '192.0.2.11']);

    const viaPost = await fetch(base, { method: 'POST', headers: { 'content-type': DOH_MEDIA_TYPE }, body: query });
    expect(viaPost.status).toBe(200);
    expect(addresses(Buffer.from(await viaPost.arrayBuffer()))).toEqual(['192.0.2.10', '192.0.2.11']);

    expect((await fetch(base)).status).toBe(400);
    expect((await fetch(`${base}?dns=***`)).status).toBe(400);
    expect((await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(415);
    expect((await fetch(base, { method: 'PUT', body: query })).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${dohPort}/other`)).status).toBe(404);
  });

  it('answers length prefixed queries over TLS, several per connection', async () => {
    const { servers } = await start(true);
    const port = (servers.dot?.address() as AddressInfo).port;
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
    cleanups.push(() => socket.destroy());
    await new Promise<void>((resolve, reject) => socket.once('secureConnect', resolve).once('error', reject));

    const frame = (query: Buffer): Buffer => {
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16BE(query.length);
      return Buffer.concat([prefix, query]);
    };
    const responses: Buffer[] = [];
    const done = new Promise<void>((resolve) => {
      let buffered: Buffer = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
          const length = buffered.readUInt16BE(0);
          responses.push(buffered.subarray(2, 2 + length));
          buffered = buffered.subarray(2 + length);
        }
        if (responses.length === 2) resolve();
      });
    });
    socket.write(Buffer.concat([frame(encodeQuery(11, 'ns1.example.test', TYPE.A)), frame(encodeQuery(12, 'www.example.test', TYPE.A))]));
    await done;
    expect(responses.map((response) => decodeMessage(response).id)).toEqual([11, 12]);
    expect(addresses(responses[0]!)).toEqual(['192.0.2.53']);
    expect(addresses(responses[1]!)).toEqual(['192.0.2.10', '192.0.2.11']);
    expect(socket.getProtocol()).toMatch(/^TLSv1\.[23]$/);
  });
});
