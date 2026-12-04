import * as fs from 'fs';
import * as path from 'path';
import { RuleError, compileRule, validateZonePolicy } from '@cloudfriend/shield';
import type { Action, RateLimitSpec, RuleConditions, WindowLimit } from '@cloudfriend/shield';

export interface Zone {
  readonly id: string;
  /** Host name the edge serves this zone for. Unique across zones. */
  readonly hostname: string;
  readonly underAttack?: boolean;
  readonly rateLimit?: RateLimitSpec;
  readonly ban?: { readonly afterViolations: number; readonly ttlMs: number };
  /** PEM files readable by the edge. Without them the edge serves a self signed certificate. */
  readonly tls?: { readonly certFile: string; readonly keyFile: string };
}

export interface Upstream {
  readonly id: string;
  /** Origin base URL, `http://` or `https://`, without a path. */
  readonly url: string;
  readonly timeoutMs?: number;
}

export interface Route {
  readonly id: string;
  readonly zoneId: string;
  /** Requests whose path starts with this prefix use the route. The longest prefix wins. */
  readonly pathPrefix: string;
  /** Exactly one of `upstreamId` and `workerCode` is set. */
  readonly upstreamId?: string;
  /** Source of a compute handler `(request) => ({ status, headers, body })`. */
  readonly workerCode?: string;
  /** Response filter applied before the response leaves the edge. */
  readonly responseHeaders?: { readonly set?: Readonly<Record<string, string>>; readonly remove?: readonly string[] };
  readonly maxBodyBytes?: number;
}

export interface Rule {
  readonly id: string;
  readonly zoneId: string;
  /** Rules run in ascending priority, ties broken by id. */
  readonly priority: number;
  readonly action: Action;
  readonly when: RuleConditions;
  readonly throttle?: WindowLimit;
  readonly description?: string;
  readonly enabled?: boolean;
}

export interface ResourceMap {
  zones: Zone;
  routes: Route;
  rules: Rule;
  upstreams: Upstream;
}

export type ResourceName = keyof ResourceMap;
export const RESOURCE_NAMES: readonly ResourceName[] = ['zones', 'upstreams', 'routes', 'rules'];

/** Everything the edge needs, at one version. `version` grows by one with every accepted write. */
export interface ConfigSnapshot {
  readonly version: number;
  readonly zones: readonly Zone[];
  readonly routes: readonly Route[];
  readonly rules: readonly Rule[];
  readonly upstreams: readonly Upstream[];
}

export class StoreError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

type Tables = { [K in ResourceName]: Map<string, ResourceMap[K]> };

/** In memory configuration with referential checks and optional persistence to one JSON file. */
export class ConfigStore {
  private readonly tables: Tables = { zones: new Map(), routes: new Map(), rules: new Map(), upstreams: new Map() };
  private version = 0;

  constructor(private readonly dataFile?: string) {
    if (dataFile !== undefined && fs.existsSync(dataFile)) this.load(dataFile);
  }

  private load(file: string): void {
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8')) as ConfigSnapshot;
    for (const name of RESOURCE_NAMES) {
      for (const item of snapshot[name]) this.check(name, item, true);
    }
    this.version = snapshot.version;
  }

  private persist(): void {
    this.version += 1;
    if (this.dataFile === undefined) return;
    fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
    const temporary = `${this.dataFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.snapshot(), null, 2));
    fs.renameSync(temporary, this.dataFile);
  }

  /** Validate an item against the rest of the configuration; with `store` also insert it. */
  private check<K extends ResourceName>(name: K, item: ResourceMap[K], store: boolean): void {
    const invalid = (message: string): never => {
      throw new StoreError('invalid', message);
    };
    if (name === 'zones') {
      const zone = item as Zone;
      if (!HOSTNAME.test(zone.hostname)) invalid(`"${zone.hostname}" is not a lower case host name`);
      for (const other of this.tables.zones.values()) {
        if (other.id !== zone.id && other.hostname === zone.hostname) throw new StoreError('conflict', `host name ${zone.hostname} belongs to zone ${other.id}`);
      }
      try {
        validateZonePolicy({ rateLimit: zone.rateLimit, ban: zone.ban });
      } catch (error: unknown) {
        if (error instanceof RuleError) invalid(error.message);
        throw error;
      }
    } else if (name === 'upstreams') {
      const upstream = item as Upstream;
      let url: URL | null = null;
      try {
        url = new URL(upstream.url);
      } catch {
        invalid(`"${upstream.url}" is not a URL`);
      }
      if (url !== null && ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.pathname !== '/' || url.search !== '')) {
        invalid('upstream url must be an http(s) origin without path or query');
      }
    } else if (name === 'routes') {
      const route = item as Route;
      if (!this.tables.zones.has(route.zoneId)) invalid(`zone ${route.zoneId} does not exist`);
      if ((route.upstreamId === undefined) === (route.workerCode === undefined)) invalid('a route needs exactly one of upstreamId and workerCode');
      if (route.upstreamId !== undefined && !this.tables.upstreams.has(route.upstreamId)) invalid(`upstream ${route.upstreamId} does not exist`);
    } else {
      const rule = item as Rule;
      if (!this.tables.zones.has(rule.zoneId)) invalid(`zone ${rule.zoneId} does not exist`);
      try {
        compileRule(toRuleDocument(rule));
      } catch (error: unknown) {
        if (error instanceof RuleError) invalid(error.message);
        throw error;
      }
    }
    if (store) this.tables[name].set(item.id, item);
  }

  list<K extends ResourceName>(name: K): ResourceMap[K][] {
    return [...this.tables[name].values()];
  }

  get<K extends ResourceName>(name: K, id: string): ResourceMap[K] {
    const item = this.tables[name].get(id);
    if (item === undefined) throw new StoreError('not_found', `${name} ${id} does not exist`);
    return item;
  }

  create<K extends ResourceName>(name: K, item: ResourceMap[K]): ResourceMap[K] {
    if (this.tables[name].has(item.id)) throw new StoreError('conflict', `${name} ${item.id} already exists`);
    this.check(name, item, true);
    this.persist();
    return item;
  }

  replace<K extends ResourceName>(name: K, id: string, item: ResourceMap[K]): ResourceMap[K] {
    this.get(name, id);
    if (item.id !== id) throw new StoreError('invalid', 'the id in the body must match the id in the path');
    this.check(name, item, true);
    this.persist();
    return item;
  }

  remove(name: ResourceName, id: string): void {
    this.get(name, id);
    if (name === 'zones') {
      const dependants = [...this.list('routes'), ...this.list('rules')].filter((item) => item.zoneId === id);
      if (dependants.length > 0) throw new StoreError('conflict', `zone ${id} still has ${dependants.length} route(s) or rule(s)`);
    }
    if (name === 'upstreams') {
      const user = this.list('routes').find((route) => route.upstreamId === id);
      if (user !== undefined) throw new StoreError('conflict', `upstream ${id} is used by route ${user.id}`);
    }
    this.tables[name].delete(id);
    this.persist();
  }

  snapshot(): ConfigSnapshot {
    const rules = this.list('rules').sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    return { version: this.version, zones: this.list('zones'), routes: this.list('routes'), rules, upstreams: this.list('upstreams') };
  }
}

/** The part of a stored rule that the shield compiles. */
export function toRuleDocument(rule: Rule): Record<string, unknown> {
  const { zoneId: _zoneId, priority: _priority, ...document } = rule;
  return document;
}
