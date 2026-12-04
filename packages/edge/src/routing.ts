import * as fs from 'fs';
import * as tls from 'tls';
import { generate } from 'selfsigned';
import { toRuleDocument } from '@cloudfriend/control';
import type { ConfigSnapshot, Route, Upstream, Zone } from '@cloudfriend/control';
import type { ZonePolicy } from '@cloudfriend/shield';

export interface ZoneEntry {
  readonly zone: Zone;
  /** Routes of the zone, longest prefix first. */
  readonly routes: readonly Route[];
  readonly policy: ZonePolicy;
}

/** Immutable lookup structure built from one configuration snapshot. */
export class RoutingTable {
  readonly version: number;
  private readonly byHost = new Map<string, ZoneEntry>();
  private readonly upstreams = new Map<string, Upstream>();

  constructor(snapshot: ConfigSnapshot) {
    this.version = snapshot.version;
    for (const upstream of snapshot.upstreams) this.upstreams.set(upstream.id, upstream);
    for (const zone of snapshot.zones) {
      const routes = snapshot.routes.filter((route) => route.zoneId === zone.id).sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);
      const rules = snapshot.rules.filter((rule) => rule.zoneId === zone.id).map(toRuleDocument);
      this.byHost.set(zone.hostname, { zone, routes, policy: { underAttack: zone.underAttack, rateLimit: zone.rateLimit, ban: zone.ban, rules } });
    }
  }

  zones(): ZoneEntry[] {
    return [...this.byHost.values()];
  }

  zoneFor(hostname: string): ZoneEntry | undefined {
    return this.byHost.get(hostname);
  }

  upstream(id: string): Upstream | undefined {
    return this.upstreams.get(id);
  }
}

/** Longest prefix match. A prefix only matches whole path segments unless it ends in a slash. */
export function matchRoute(entry: ZoneEntry, pathname: string): Route | undefined {
  return entry.routes.find((route) => {
    const prefix = route.pathPrefix;
    if (!pathname.startsWith(prefix)) return false;
    return prefix.endsWith('/') || pathname.length === prefix.length || pathname[prefix.length] === '/';
  });
}

export function selfSignedPem(hostname: string): { key: string; cert: string } {
  const pems = generate([{ name: 'commonName', value: hostname }], {
    days: 30,
    algorithm: 'sha256',
    keySize: 2048,
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: hostname }] }],
  });
  return { key: pems.private, cert: pems.cert };
}

export const DEFAULT_CERT_NAME = 'edge.cloudfriend.invalid';

/**
 * TLS contexts per zone host name, selected by the SNI callback. A zone with `tls` files uses them;
 * any other zone gets a self signed certificate generated when its configuration is applied, so the
 * handshake itself never waits for key generation.
 */
export class CertStore {
  private readonly contexts = new Map<string, { source: string; context: tls.SecureContext }>();
  private readonly fallback: tls.SecureContext;
  readonly fallbackPem: { key: string; cert: string };

  constructor() {
    this.fallbackPem = selfSignedPem(DEFAULT_CERT_NAME);
    this.fallback = tls.createSecureContext({ ...this.fallbackPem, minVersion: 'TLSv1.2' });
  }

  /** Make sure every zone has a context and drop contexts of zones that are gone. */
  sync(zones: readonly Zone[]): void {
    const wanted = new Set(zones.map((zone) => zone.hostname));
    for (const hostname of [...this.contexts.keys()]) {
      if (!wanted.has(hostname)) this.contexts.delete(hostname);
    }
    for (const zone of zones) {
      const source = zone.tls === undefined ? 'self-signed' : `${zone.tls.certFile}|${zone.tls.keyFile}`;
      if (this.contexts.get(zone.hostname)?.source === source) continue;
      const pem =
        zone.tls === undefined
          ? selfSignedPem(zone.hostname)
          : { key: fs.readFileSync(zone.tls.keyFile, 'utf8'), cert: fs.readFileSync(zone.tls.certFile, 'utf8') };
      this.contexts.set(zone.hostname, { source, context: tls.createSecureContext({ ...pem, minVersion: 'TLSv1.2' }) });
    }
  }

  readonly sniCallback = (servername: string, callback: (error: Error | null, context?: tls.SecureContext) => void): void => {
    callback(null, this.contexts.get(servername.toLowerCase())?.context ?? this.fallback);
  };
}
