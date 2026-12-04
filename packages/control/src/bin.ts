#!/usr/bin/env node
import { createControlApp } from './app';

async function main(): Promise<void> {
  const secret = process.env.CONTROL_SECRET;
  if (secret === undefined) throw new Error('CONTROL_SECRET is required');
  const { app } = createControlApp({ secret, dataFile: process.env.DATA_FILE, logger: process.env.LOG_REQUESTS === '1' });
  const port = Number(process.env.PORT ?? 8080);
  await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
  process.stdout.write(`control: API on :${port}, OpenAPI at /openapi.json\n`);
  const shutdown = (): void => {
    void app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(`control failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
