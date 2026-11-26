import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_CONFIG,
  loadProjectConfig,
  parseProjectConfig,
  PROJECT_CONFIG_FILE,
  ProjectConfigError,
  writeDefaultProjectConfig,
} from '../src/index.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'cfg-'));

describe('project config', () => {
  it('defaults', () => {
    expect(DEFAULT_PROJECT_CONFIG).toEqual({
      shipProbability: 0.95,
      controlWinsProbability: 0.05,
      srmPValue: 0.001,
      maxQuarantinedShare: 0.01,
      minIdentitiesPerVariant: 50,
      minConversionsPerVariant: 5,
      guardrailBreachProbability: 0.95,
      guardrailWarnProbability: 0.8,
      requireGuardrailData: false,
      maxCiWidth: 1,
      minDays: 7,
      maxDays: 28,
      simulatedTraffic: false,
      verify: {
        commands: ['npm run typecheck', 'npm test -- --run', 'npm run build'],
        timeoutSec: 300,
      },
    });
  });

  it('partial file is filled with defaults', () => {
    const c = parseProjectConfig({ shipProbability: 0.9, primaryMetric: 'purchase' });
    expect(c).toMatchObject({ shipProbability: 0.9, primaryMetric: 'purchase', maxDays: 28 });
  });

  it('rejects typos, out-of-range and inconsistent values', () => {
    expect(() => parseProjectConfig({ shipProbabilty: 0.9 })).toThrow(ProjectConfigError);
    expect(() => parseProjectConfig({ srmPValue: 2 })).toThrow(/srmPValue/);
    expect(() => parseProjectConfig({ minDays: 30 })).toThrow(/minDays/);
    expect(() => parseProjectConfig({ guardrailWarnProbability: 0.99 })).toThrow(/guardrailWarn/);
  });

  it('missing file → defaults; init writes once, --force overwrites', () => {
    const cwd = tmp();
    expect(loadProjectConfig(cwd)).toEqual({ config: DEFAULT_PROJECT_CONFIG, path: null });
    expect(writeDefaultProjectConfig(cwd).written).toBe(true);
    expect(writeDefaultProjectConfig(cwd).written).toBe(false);
    expect(writeDefaultProjectConfig(cwd, { force: true }).written).toBe(true);
    const file = join(cwd, PROJECT_CONFIG_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(DEFAULT_PROJECT_CONFIG);
    expect(loadProjectConfig(cwd).config).toEqual(DEFAULT_PROJECT_CONFIG);
  });

  it('bad JSON → ProjectConfigError', () => {
    const cwd = tmp();
    writeFileSync(join(cwd, PROJECT_CONFIG_FILE), '{ nope');
    expect(() => loadProjectConfig(cwd)).toThrow(/not valid JSON/);
  });
});
