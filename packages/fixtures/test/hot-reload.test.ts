import * as fs from 'fs';
import type * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SERVER_CONFIG, createOriginApp, loadFixtureSet } from '@cloudfriend/fixtures';
import type { OriginAdapter } from '@cloudfriend/fixtures';

function writeFixture(root: string, route: string, body: string): void {
  const dir = path.join(root, 'default', route);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'get.js'), `module.exports = { response: { status: 200, body: { version: '${body}' } } };\n`);
}

async function eventually(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('condition not reached in time');
}

describe('hot reload over a live listener', () => {
  let root = '';
  let listener: http.Server;
  let adapter: OriginAdapter;
  let base = '';

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-reload-'));
    writeFixture(root, 'greeting', 'v1');
    const created = createOriginApp({ ...DEFAULT_SERVER_CONFIG, fixturesDir: root, debounceMs: 20, logLevel: 'silent' });
    adapter = created.server;
    listener = await new Promise<http.Server>((resolve) => {
      const started = created.app.listen(0, '127.0.0.1', () => resolve(started));
    });
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    adapter.close();
    listener.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('swaps a changed route and adds a new one without restarting', async () => {
    const first = await fetch(`${base}/greeting`);
    expect(await first.json()).toEqual({ version: 'v1' });
    expect((await fetch(`${base}/farewell`)).status).toBe(404);
    const portBefore = (listener.address() as AddressInfo).port;

    writeFixture(root, 'greeting', 'v2');
    writeFixture(root, 'farewell', 'new');

    await eventually(async () => {
      const response = await fetch(`${base}/greeting`);
      return ((await response.json()) as { version: string }).version === 'v2';
    });
    await eventually(async () => (await fetch(`${base}/farewell`)).status === 200);
    expect(listener.listening).toBe(true);
    expect((listener.address() as AddressInfo).port).toBe(portBefore);
  });

  it('keeps serving the last good version when a fixture breaks', async () => {
    fs.writeFileSync(path.join(root, 'default', 'greeting', 'get.js'), 'module.exports = { response: { status: 9000 } };\n');
    adapter.reloader.rebuild();
    const response = await fetch(`${base}/greeting`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 'v1' });
  });
});

describe('bundled sample origin', () => {
  it('loads every fixture without a validation problem', () => {
    const loaded = loadFixtureSet(path.join(__dirname, '..', 'sample'));
    expect(loaded.problems).toEqual([]);
    expect(loaded.set.scenarios).toEqual(['default', 'degraded']);
    expect(loaded.set.fixtures.map((fixture) => `${fixture.method} ${fixture.route}`).sort()).toEqual([
      'get /',
      'get /',
      'get /admin',
      'get /api/users/:id',
      'get /limited',
      'get /slow',
      'post /echo',
    ]);
  });
});
