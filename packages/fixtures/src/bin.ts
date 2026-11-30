#!/usr/bin/env node
import * as path from 'path';
import { createOriginApp } from './server/index';
import { DEFAULT_SERVER_CONFIG } from './types/config';
import { isLogLevel } from './util/logger';

const logLevel = process.env.LOG_LEVEL ?? 'info';
const port = Number(process.env.PORT ?? 9000);
const fixturesDir = path.resolve(process.env.FIXTURES_DIR ?? path.join(__dirname, '..', 'sample'));

const { app, server } = createOriginApp({
  ...DEFAULT_SERVER_CONFIG,
  fixturesDir,
  record: process.env.RECORD === '1',
  logLevel: isLogLevel(logLevel) ? logLevel : 'info',
});
const listener = app.listen(port, () => {
  process.stdout.write(`fixture origin serving ${fixturesDir} on :${port}\n`);
});
const shutdown = (): void => {
  server.close();
  listener.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
