import { describe, expect, it } from 'vitest';
import { FlagsmithClient } from '../src/flagsmith/client.js';
import { runDoctor } from '../src/doctor.js';

const env = {
  FLAGSMITH_API_URL: 'http://fs.test/api/v1/',
  FLAGSMITH_ADMIN_API_KEY: 'admin',
  FLAGSMITH_ENVIRONMENT_KEY: 'envkey',
  FLAGSMITH_SERVER_KEY: 'ser.x',
  FLAGSMITH_PROJECT_ID: '1',
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const page = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

type Routes = Partial<Record<'features' | 'experiments' | 'warehouse', () => Response>>;

function clientWith(routes: Routes) {
  const fetchImpl = (async (input: string | URL) => {
    const u = String(input);
    const r = u.includes('/features/')
      ? routes.features
      : u.includes('/warehouse-connections/')
        ? routes.warehouse
        : u.includes('/experiments/')
          ? routes.experiments
          : undefined;
    return r ? r() : json(404, {});
  }) as typeof fetch;
  return (c: Parameters<typeof FlagsmithClient.fromConfig>[0]) =>
    FlagsmithClient.fromConfig(c, { fetch: fetchImpl, retries: 0 });
}

const healthy: Routes = {
  features: () => json(200, page([])),
  experiments: () => json(200, page([])),
  warehouse: () =>
    json(200, [
      { id: 1, warehouse_type: 'postgres', status: 'connected', status_detail: null, name: 'db' },
    ]),
};

const statuses = (r: Awaited<ReturnType<typeof runDoctor>>) =>
  Object.fromEntries(r.checks.map((c) => [c.id, c.status]));

describe('doctor', () => {
  it('all green', async () => {
    const r = await runDoctor({ env, nodeVersion: '22.1.0', makeClient: clientWith(healthy) });
    expect(r.ok).toBe(true);
    expect(statuses(r)).toEqual({
      node: 'ok',
      env: 'ok',
      api: 'ok',
      'admin-key': 'ok',
      experiments: 'ok',
      warehouse: 'ok',
    });
  });

  it('missing env var → fail with hint, API checks skipped', async () => {
    const { FLAGSMITH_SERVER_KEY: _, ...partial } = env;
    const r = await runDoctor({ env: partial, nodeVersion: '18.0.0' });
    expect(r.ok).toBe(false);
    const s = statuses(r);
    expect(s.node).toBe('fail');
    expect(s['env:FLAGSMITH_SERVER_KEY']).toBe('fail');
    expect(r.checks.find((c) => c.id === 'env:FLAGSMITH_SERVER_KEY')?.hint).toMatch(/SDK Keys/);
    expect(s.api).toBe('skip');
  });

  it('bad admin key → 401', async () => {
    const r = await runDoctor({
      env,
      makeClient: clientWith({ ...healthy, features: () => json(401, { detail: 'nope' }) }),
    });
    expect(statuses(r)).toMatchObject({ api: 'ok', 'admin-key': 'fail', experiments: 'skip' });
  });

  it('experiments 403 → wrong env key hint', async () => {
    const r = await runDoctor({
      env,
      makeClient: clientWith({ ...healthy, experiments: () => json(403, { detail: 'x' }) }),
    });
    const c = r.checks.find((x) => x.id === 'experiments')!;
    expect(c.status).toBe('fail');
    expect(c.hint).toMatch(/environment key/);
    expect(statuses(r).warehouse).toBe('skip');
  });

  it('warehouse not connected', async () => {
    const r = await runDoctor({
      env,
      makeClient: clientWith({
        ...healthy,
        warehouse: () =>
          json(200, [
            {
              id: 1,
              warehouse_type: 'postgres',
              status: 'created',
              status_detail: null,
              name: 'db',
            },
          ]),
      }),
    });
    expect(statuses(r).warehouse).toBe('fail');
  });

  it('unreachable API', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const r = await runDoctor({
      env,
      makeClient: (c) => FlagsmithClient.fromConfig(c, { fetch: down, retries: 0 }),
    });
    expect(statuses(r)).toMatchObject({ api: 'fail', 'admin-key': 'skip', warehouse: 'skip' });
  });
});
