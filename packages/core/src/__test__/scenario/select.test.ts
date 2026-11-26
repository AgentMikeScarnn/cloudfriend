import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ScenarioNotFoundError } from '../../fixtures/errors';
import { resolveScenarioDir } from '../../scenario/resolve';
import { DEFAULT_SCENARIO, selectScenario } from '../../scenario/select';

const OPTIONS = { header: 'X-Mock-Scenario', param: 'scenario' };

describe('selectScenario', () => {
  it('prefers the header, then the query param, then default', () => {
    const both = { headers: { 'x-mock-scenario': 'outage' }, query: { scenario: 'slow' } };
    expect(selectScenario(both, OPTIONS)).toEqual({ name: 'outage', source: 'header' });
    expect(selectScenario({ headers: {}, query: { scenario: 'slow' } }, OPTIONS)).toEqual({
      name: 'slow',
      source: 'query',
    });
    expect(selectScenario({ headers: {}, query: {} }, OPTIONS)).toEqual({ name: DEFAULT_SCENARIO, source: 'default' });
  });

  it('falls through blank and non string values', () => {
    const blankHeader = { headers: { 'x-mock-scenario': '   ' }, query: { scenario: { nested: 'x' } } };
    expect(selectScenario(blankHeader, OPTIONS).source).toBe('default');
  });

  it('takes the first value of a repeated header or param and trims it', () => {
    const repeated = { headers: { 'x-mock-scenario': [' first ', 'second'] }, query: { scenario: ['q1', 'q2'] } };
    expect(selectScenario(repeated, OPTIONS)).toEqual({ name: 'first', source: 'header' });
    expect(selectScenario({ headers: {}, query: { scenario: ['q1', 'q2'] } }, OPTIONS).name).toBe('q1');
  });
});

describe('resolveScenarioDir', () => {
  let root = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-scenario-'));
    fs.mkdirSync(path.join(root, 'default'));
    fs.writeFileSync(path.join(root, 'a-file'), '');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('returns the directory of an existing scenario', () => {
    expect(resolveScenarioDir(root, 'default')).toBe(path.join(path.resolve(root), 'default'));
  });

  it('raises ScenarioNotFoundError carrying the resolved path', () => {
    try {
      resolveScenarioDir(root, 'missing');
      throw new ScenarioNotFoundError('unreachable', '');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ScenarioNotFoundError);
      if (error instanceof ScenarioNotFoundError) {
        expect(error.code).toBe('SCENARIO_NOT_FOUND');
        expect(error.scenario).toBe('missing');
        expect(error.resolvedPath).toBe(path.join(path.resolve(root), 'missing'));
      }
    }
  });

  it('rejects traversal names and plain files', () => {
    expect(() => resolveScenarioDir(root, '../default')).toThrow(ScenarioNotFoundError);
    expect(() => resolveScenarioDir(root, 'a-file')).toThrow(ScenarioNotFoundError);
    expect(() => resolveScenarioDir(root, '.')).toThrow(ScenarioNotFoundError);
  });
});
