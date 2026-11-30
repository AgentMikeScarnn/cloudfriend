/**
 * Public surface types, re-exported from one place so consumers never import internal paths.
 * Contract: type only, importing this file has no runtime effect.
 * Failure mode: none.
 * Ordering: none.
 */
export type { FaultPolicy, LatencyDistribution, ServerConfig, SigningConfig } from './config';
export type {
  Fixture,
  FixtureHandler,
  FixtureResponse,
  FixtureSet,
  HttpMethod,
  LoadResult,
  ValidationProblem,
  ValidationResult,
} from './fixture';
export type { LogLevel, LogSink, Logger } from '../util/logger';
export type { ScenarioRequest, ScenarioSelection, ScenarioSelectOptions } from '../scenario/select';
export type { FaultOutcome } from '../fault/draw';
export type { Prng } from '../fault/seed';
export type { NonceClock } from '../signing/clock';
export type { VerifyInput } from '../signing/verify';
export type { CapturedRequest } from '../recorder/format';
export type { Reloader, ReloaderOptions, WatchFn } from '../server/reload';
export type { MountDeps } from '../server/mount';
export type { OriginAdapter, OriginAdapterOverrides } from '../server/index';
