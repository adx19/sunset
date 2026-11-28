import { describe, expect, it } from 'vitest';
import { ConfigError, checkConfig, loadConfig } from '../src/config.js';

const valid = {
  FLAGSMITH_API_URL: 'http://localhost:8000/api/v1',
  FLAGSMITH_ADMIN_API_KEY: 'admin',
  FLAGSMITH_ENVIRONMENT_KEY: 'env',
  FLAGSMITH_SERVER_KEY: 'ser.x',
  FLAGSMITH_PROJECT_ID: '1',
  GROQ_API_KEY: '',
};

describe('config', () => {
  it('parses a valid env, adds trailing slash, coerces project id, empty optional = undefined', () => {
    const c = loadConfig(valid);
    expect(c.FLAGSMITH_API_URL).toBe('http://localhost:8000/api/v1/');
    expect(c.FLAGSMITH_PROJECT_ID).toBe(1);
    expect(c.GROQ_API_KEY).toBeUndefined();
  });

  it('names every missing var and where to get it', () => {
    const { FLAGSMITH_ADMIN_API_KEY: _a, ...rest } = valid;
    const env = { ...rest, FLAGSMITH_SERVER_KEY: '' };
    expect(() => loadConfig(env)).toThrow(ConfigError);
    const r = checkConfig(env);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.map((p) => p.variable).sort()).toEqual([
      'FLAGSMITH_ADMIN_API_KEY',
      'FLAGSMITH_SERVER_KEY',
    ]);
    expect(r.problems[0]!.hint).toMatch(/API Keys|SDK Keys/);
    try {
      loadConfig(env);
    } catch (e) {
      expect((e as Error).message).toMatch(
        /FLAGSMITH_ADMIN_API_KEY is missing\.\n {4}Get it: .*admin key/,
      );
    }
  });

  it('rejects a non-numeric project id and a bad URL', () => {
    const r = checkConfig({ ...valid, FLAGSMITH_PROJECT_ID: 'abc', FLAGSMITH_API_URL: 'nope' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.map((p) => p.variable)).toHaveLength(2);
  });
});
