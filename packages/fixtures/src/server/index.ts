import express, { Router } from 'express';
import type { ErrorRequestHandler, Express, RequestHandler } from 'express';
import { OriginError, ScenarioNotFoundError } from '../fixtures/errors';
import { loadFixtureSet } from '../fixtures/load';
import { captureRequest, recordRequest } from '../recorder/record';
import { NONCE_HEADER, SIGNATURE_HEADER } from '../signing/sign';
import { verify } from '../signing/verify';
import type { ServerConfig, SigningConfig } from '../types/config';
import type { LoadResult } from '../types/fixture';
import { createLogger } from '../util/logger';
import type { Logger } from '../util/logger';
import { delay } from '../util/timing';
import { buildRouters, mountFixtureSet } from './mount';
import type { MountDeps } from './mount';
import { createReloader, fsWatch } from './reload';
import type { Reloader, WatchFn } from './reload';

export * from './mount';
export * from './reload';

/**
 * A running fixture origin instance.
 * Contract: `middleware` is an Express router to `app.use`; `reloader` exposes the active fixture set.
 * Failure mode: `close` never throws.
 * Ordering: `close` stops watching; requests already in flight finish against the set they started on.
 */
export interface OriginAdapter {
  readonly middleware: Router;
  readonly reloader: Reloader;
  close(): void;
}

/**
 * Optional replacements for the default collaborators, mainly for tests.
 * Contract: an omitted key uses the real implementation; `watch: null` disables watching.
 * Failure mode: none.
 * Ordering: read once while the server is assembled.
 */
export interface OriginAdapterOverrides {
  readonly logger?: Logger;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly load?: (root: string) => LoadResult;
  readonly watch?: WatchFn | null;
  readonly nowSeconds?: () => number;
}

function signingGuard(signing: SigningConfig, nowSeconds: () => number): RequestHandler {
  return (req, _res, next) => {
    try {
      verify({
        secret: signing.secret,
        method: req.method,
        path: req.path,
        nonce: req.get(NONCE_HEADER),
        signature: req.get(SIGNATURE_HEADER),
        nowSeconds: nowSeconds(),
        skewSeconds: signing.skewSeconds,
      });
      next();
    } catch (error: unknown) {
      next(error);
    }
  };
}

function statusFor(error: OriginError): number {
  if (error instanceof ScenarioNotFoundError) return 404;
  if (error.code.startsWith('SIGNATURE_') || error.code === 'NONCE_MALFORMED') return 401;
  return 500;
}

/**
 * Assemble the fixture origin: body parsing, optional signing, fixtures, recording, error mapping.
 * Contract: unmatched requests answer 404 with code `NO_FIXTURE` and, when recording is on, the path of
 * the capture; typed errors answer with `{ code, message }`.
 * Failure mode: never throws; a missing fixtures directory is logged and yields an empty set.
 * Ordering: the middleware order is json, signing, fixtures, unmatched, errors.
 */
export function createOriginAdapter(config: ServerConfig, overrides: OriginAdapterOverrides = {}): OriginAdapter {
  const logger = overrides.logger ?? createLogger(config.logLevel, (line) => process.stderr.write(`${line}\n`));
  const deps: MountDeps = { config, logger, sleep: overrides.sleep ?? delay };
  let routers: ReadonlyMap<string, Router> = new Map();
  const watch = overrides.watch === null ? undefined : (overrides.watch ?? fsWatch);
  const reloader = createReloader({
    root: config.fixturesDir,
    debounceMs: config.debounceMs,
    logger,
    load: overrides.load ?? loadFixtureSet,
    onSwap: (set) => {
      routers = buildRouters(set, deps);
    },
    watch,
  });

  const middleware = Router();
  middleware.use(express.json({ limit: '1mb' }));
  if (config.signing !== null) {
    middleware.use(signingGuard(config.signing, overrides.nowSeconds ?? (() => Math.floor(Date.now() / 1000))));
  }
  mountFixtureSet(middleware, () => routers, deps);
  middleware.use((req, res) => {
    const recorded = config.record ? recordRequest(config.fixturesDir, captureRequest(req)) : null;
    res.status(404).json({ code: 'NO_FIXTURE', message: `no fixture for ${req.method} ${req.path}`, recorded });
  });
  const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof OriginError) {
      const resolvedPath = error instanceof ScenarioNotFoundError ? error.resolvedPath : undefined;
      res.status(statusFor(error)).json({ code: error.code, message: error.message, resolvedPath });
      return;
    }
    logger.error('fixture handler failed', { message: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ code: 'HANDLER_FAILED', message: 'fixture handler threw' });
  };
  middleware.use(onError);
  return { middleware, reloader, close: () => reloader.close() };
}

/**
 * Create a standalone Express app serving the fixture origin at the root path.
 * Contract: returns the app and the server handle; the caller owns `listen` and `close`.
 * Failure mode: same as `createOriginAdapter`.
 * Ordering: call `server.close()` before discarding the app to release the watcher.
 */
export function createOriginApp(config: ServerConfig, overrides: OriginAdapterOverrides = {}): { app: Express; server: OriginAdapter } {
  const server = createOriginAdapter(config, overrides);
  const app = express();
  app.disable('x-powered-by');
  app.use(server.middleware);
  return { app, server };
}
