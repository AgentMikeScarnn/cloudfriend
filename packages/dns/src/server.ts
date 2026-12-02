import * as http from 'http';
import * as https from 'https';
import type * as net from 'net';
import * as tls from 'tls';
import { generate } from 'selfsigned';
import type { Resolver } from './resolver';
import { MAX_MESSAGE_BYTES, decodeMessage } from './wire';

export const DOH_PATH = '/dns-query';
export const DOH_MEDIA_TYPE = 'application/dns-message';

export interface TlsMaterial {
  readonly key: string;
  readonly cert: string;
}

/** Self signed certificate for local runs. Clients have to opt out of verification or pin it. */
export function devCertificate(names: readonly string[]): TlsMaterial {
  const [commonName = 'localhost'] = names;
  const pems = generate([{ name: 'commonName', value: commonName }], {
    days: 30,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }],
  });
  return { key: pems.private, cert: pems.cert };
}

function reply(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(`${text}\n`);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function minTtl(response: Buffer): number {
  try {
    const { answers } = decodeMessage(response);
    return answers.length === 0 ? 0 : Math.min(...answers.map((record) => record.ttl));
  } catch {
    return 0;
  }
}

/**
 * DNS over HTTPS request listener (RFC 8484): `GET /dns-query?dns=<base64url>` and
 * `POST /dns-query` with an `application/dns-message` body.
 */
export function createDohHandler(resolver: Resolver): http.RequestListener {
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://doh.invalid');
      if (url.pathname !== DOH_PATH) return reply(res, 404, 'not found');
      let query: Buffer | null;
      if (req.method === 'GET') {
        const encoded = url.searchParams.get('dns');
        if (encoded === null || !/^[A-Za-z0-9_-]+$/.test(encoded)) return reply(res, 400, 'missing or malformed dns parameter');
        query = Buffer.from(encoded, 'base64url');
      } else if (req.method === 'POST') {
        const mediaType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
        if (mediaType !== DOH_MEDIA_TYPE) return reply(res, 415, `content-type must be ${DOH_MEDIA_TYPE}`);
        query = await readBody(req, MAX_MESSAGE_BYTES);
        if (query === null) return reply(res, 413, 'query too large');
      } else {
        res.setHeader('allow', 'GET, POST');
        return reply(res, 405, 'method not allowed');
      }
      if (query.length < 12) return reply(res, 400, 'query is shorter than a DNS header');
      const response = await resolver.resolve(query);
      res.writeHead(200, {
        'content-type': DOH_MEDIA_TYPE,
        'content-length': response.length,
        'cache-control': `max-age=${minTtl(response)}`,
      });
      res.end(response);
    })().catch(() => {
      if (!res.headersSent) reply(res, 500, 'resolver failure');
      else res.destroy();
    });
  };
}

/** DNS over TLS server (RFC 7858): each message is prefixed with its length as two bytes. */
export function createDotServer(resolver: Resolver, material: TlsMaterial, idleTimeoutMs = 10_000): tls.Server {
  return tls.createServer({ key: material.key, cert: material.cert, minVersion: 'TLSv1.2' }, (socket) => {
    let buffered: Buffer = Buffer.alloc(0);
    let chain: Promise<void> = Promise.resolve();
    socket.setTimeout(idleTimeoutMs, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
        const length = buffered.readUInt16BE(0);
        const query = buffered.subarray(2, 2 + length);
        buffered = buffered.subarray(2 + length);
        chain = chain
          .then(() => resolver.resolve(query))
          .then((response) => {
            const prefix = Buffer.alloc(2);
            prefix.writeUInt16BE(response.length);
            socket.write(Buffer.concat([prefix, response]));
          })
          .catch(() => {
            socket.destroy();
          });
      }
    });
  });
}

export interface DnsServers {
  readonly doh: http.Server | https.Server;
  readonly dot: tls.Server | null;
  close(): Promise<void>;
}

export interface StartOptions {
  readonly resolver: Resolver;
  readonly host?: string;
  readonly dohPort: number;
  /** DoT needs TLS material; it is not started without it. */
  readonly dotPort?: number;
  /** With TLS material DoH is served over HTTPS, without it over plain HTTP for use behind a TLS proxy. */
  readonly tls?: TlsMaterial;
}

function listen(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
}

export async function startDns(options: StartOptions): Promise<DnsServers> {
  const host = options.host ?? '0.0.0.0';
  const handler = createDohHandler(options.resolver);
  const doh = options.tls === undefined ? http.createServer(handler) : https.createServer({ key: options.tls.key, cert: options.tls.cert }, handler);
  await listen(doh, options.dohPort, host);
  let dot: tls.Server | null = null;
  if (options.dotPort !== undefined && options.tls !== undefined) {
    dot = createDotServer(options.resolver, options.tls);
    await listen(dot, options.dotPort, host);
  }
  const closeOne = (server: net.Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));
  return {
    doh,
    dot,
    close: async () => {
      doh.closeAllConnections();
      await Promise.all([closeOne(doh), ...(dot === null ? [] : [closeOne(dot)])]);
    },
  };
}
