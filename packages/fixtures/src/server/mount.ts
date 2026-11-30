import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { applyFault } from '../fault/draw';
import { prngFromHeader } from '../fault/seed';
import { resolveScenarioDir } from '../scenario/resolve';
import { selectScenario } from '../scenario/select';
import type { ServerConfig } from '../types/config';
import type { Fixture, FixtureSet } from '../types/fixture';
import type { Logger } from '../util/logger';

/**
 * Collaborators of the request pipeline.
 * Contract: `sleep` resolves after the given milliseconds; tests inject an instant one.
 * Failure mode: a rejecting `sleep` fails the request with a 500.
 * Ordering: shared by all requests, must be stateless.
 */
export interface MountDeps {
  readonly config: ServerConfig;
  readonly logger: Logger;
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Header reporting the injected delay in whole milliseconds.
 * Contract: present on every response of a fixture that has a fault policy.
 * Failure mode: none.
 * Ordering: constant.
 */
export const DELAY_HEADER = 'x-cloudfriend-delay-ms';

async function respond(fixture: Fixture, req: Request, res: Response, deps: MountDeps): Promise<void> {
  const policy = fixture.fault ?? deps.config.fault;
  if (policy !== null) {
    const outcome = await applyFault(policy, prngFromHeader(req.get(policy.seedHeader)), deps.sleep);
    res.setHeader(DELAY_HEADER, String(Math.round(outcome.delayMs)));
    if (outcome.failed) {
      res.status(policy.failureStatus).json({ code: 'FAULT_INJECTED', message: 'failure injected by fault policy' });
      return;
    }
  }
  if (fixture.handler !== null) {
    await fixture.handler(req, res);
    return;
  }
  const response = fixture.response;
  if (response === null) return;
  res.status(response.status).set(response.headers);
  if (typeof response.body === 'string') res.send(response.body);
  else res.json(response.body);
}

/**
 * Build one router per scenario from a fixture set.
 * Contract: each fixture is registered under its method and route; static routes are registered before
 * parameterised ones so `/users/me` wins over `/users/:id`.
 * Failure mode: handler errors are forwarded to `next`, never thrown out of the router.
 * Ordering: pure with respect to the set; call again after every reload and swap the result atomically.
 */
export function buildRouters(set: FixtureSet, deps: MountDeps): Map<string, Router> {
  const routers = new Map<string, Router>();
  for (const scenario of set.scenarios) routers.set(scenario, Router());
  const ordered = [...set.fixtures].sort(
    (a, b) => Number(a.route.includes(':')) - Number(b.route.includes(':')) || a.route.localeCompare(b.route),
  );
  for (const fixture of ordered) {
    const router = routers.get(fixture.scenario) ?? Router();
    routers.set(fixture.scenario, router);
    const handler: RequestHandler = (req, res, next) => {
      respond(fixture, req, res, deps).catch(next);
    };
    router[fixture.method](fixture.route, handler);
  }
  return routers;
}

/**
 * Mount the resolved fixture set onto an Express app or router.
 * Contract: per request the scenario is selected (header, query param, default) and the request is
 * dispatched to that scenario's router; `current` is read on every request, so a reload takes effect
 * for the next request without remounting.
 * Failure mode: a scenario without a directory forwards `ScenarioNotFoundError` to `next`; a request
 * with no matching fixture falls through to the next middleware.
 * Ordering: must be mounted after body parsing and signing, before the unmatched and error handlers.
 */
export function mountFixtureSet(app: Router, current: () => ReadonlyMap<string, Router>, deps: MountDeps): void {
  app.use((req: Request, res: Response, next: NextFunction) => {
    const selection = selectScenario(req, { header: deps.config.scenarioHeader, param: deps.config.scenarioParam });
    res.locals.scenario = selection.name;
    const router = current().get(selection.name);
    if (router !== undefined) {
      router(req, res, next);
      return;
    }
    try {
      resolveScenarioDir(deps.config.fixturesDir, selection.name);
    } catch (error: unknown) {
      next(error);
      return;
    }
    deps.logger.debug('scenario has no fixtures yet', { scenario: selection.name });
    next();
  });
}
