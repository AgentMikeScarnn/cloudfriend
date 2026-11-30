import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { FixtureError } from '@cloudfriend/fixtures';
import { fileToRoute, resolveFixturePath, routeToSegments } from '@cloudfriend/fixtures';
import { PathEscapeError } from '@cloudfriend/fixtures';

const ROOT = path.resolve('/srv/fixtures');

describe('resolveFixturePath', () => {
  it('maps route plus scenario to a file path', () => {
    const file = resolveFixturePath(ROOT, 'default', 'GET', '/users/:id');
    expect(file).toBe(path.join(ROOT, 'default', 'users', '[id]', 'get.js'));
  });

  it('rejects unknown methods and traversal with typed errors', () => {
    expect(() => resolveFixturePath(ROOT, 'default', 'fetch', '/users')).toThrow(FixtureError);
    expect(() => resolveFixturePath(ROOT, 'default', 'get', '/../../etc/passwd')).toThrow(PathEscapeError);
    try {
      resolveFixturePath(ROOT, '../outside', 'get', '/users');
      throw new FixtureError(ROOT, 'expected a throw');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(PathEscapeError);
      expect(error instanceof PathEscapeError ? error.code : '').toBe('PATH_ESCAPE');
    }
  });

  it('treats the root route and duplicate slashes as the scenario directory itself', () => {
    expect(routeToSegments('/')).toEqual([]);
    expect(resolveFixturePath(ROOT, 'default', 'post', '//')).toBe(path.join(ROOT, 'default', 'post.js'));
    expect(routeToSegments('users//:id/')).toEqual(['users', '[id]']);
  });
});

describe('fileToRoute', () => {
  it('is the inverse of resolveFixturePath', () => {
    const scenarioDir = path.join(ROOT, 'default');
    const file = resolveFixturePath(ROOT, 'default', 'delete', '/orders/:orderId/items/:itemId');
    expect(fileToRoute(scenarioDir, file)).toEqual({ method: 'delete', route: '/orders/:orderId/items/:itemId' });
  });

  it('rejects files outside of the scenario directory', () => {
    expect(() => fileToRoute(path.join(ROOT, 'default'), path.join(ROOT, 'other', 'get.js'))).toThrow(FixtureError);
  });

  it('maps a file at the scenario root to the root route', () => {
    expect(fileToRoute(path.join(ROOT, 'default'), path.join(ROOT, 'default', 'get.js'))).toEqual({
      method: 'get',
      route: '/',
    });
  });
});
