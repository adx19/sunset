import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FlagsmithClient, flagStateSchema, type FlagState } from '../src/index.js';

/** Fake Flagsmith over the recorded fixtures (clean = experiment 2 / feature 2, srm = 3 / 3). */
export const ENV_KEY = 'EnvKey123';
export const ADMIN_KEY = 'AdminSecretKey456';
const FX = join(import.meta.dirname, 'fixtures');
const load = (s: string, f: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(FX, s, `${f}.json`), 'utf8'));

/** As read live (Nov 26): default 0/0, the experiment's system segment 2 carries 33/33. */
export const BEFORE: FlagState = flagStateSchema.parse({
  environment_default: {
    enabled: true,
    value: { type: 'string', value: 'Checkout' },
    variants: [
      { id: 2, weight: 0 },
      { id: 3, weight: 0 },
    ],
  },
  segment_overrides: [
    {
      segment: { id: 2 },
      priority: 0,
      enabled: true,
      value: { type: 'string', value: 'Checkout' },
      variants: [
        { id: 2, weight: 33 },
        { id: 3, weight: 33 },
      ],
    },
  ],
});

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeOptions {
  /** Status per write: `rollout`, `complete`, `flag` (default 200). */
  fail?: Partial<Record<'rollout' | 'complete' | 'flag', number>>;
  status?: string;
  /** Status of the srm experiment (banner_copy); `status` only changes checkout_button. */
  srmStatus?: string;
  state?: FlagState;
  /** Overrides experiment 2's hypothesis (user-written text, e.g. a prompt injection). */
  hypothesis?: string;
}

/**
 * A real FlagsmithClient over a routed fetch. Writes update the served flag state the way
 * Flagsmith does: rollout → experiment override weights; flag PATCH → environment default.
 */
export function fakeFlagsmith(o: FakeOptions = {}) {
  const calls: Call[] = [];
  let state: FlagState = structuredClone(o.state ?? BEFORE);
  let archived = false;
  const exp = (id: number) => {
    const e = load(id === 2 ? 'clean' : 'srm', 'experiment');
    if (id !== 2) return o.srmStatus ? { ...e, status: o.srmStatus } : e;
    return {
      ...e,
      ...(o.status && { status: o.status }),
      ...(o.hypothesis !== undefined && { hypothesis: o.hypothesis }),
    };
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (url: URL | string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const path = u.pathname;
    calls.push({ method, path, body });
    const env = `/api/v1/environments/${ENV_KEY}`;
    const m = path.match(/experiments\/(\d+)\//);
    const id = m ? Number(m[1]) : 0;
    if (method === 'GET') {
      if (path === `${env}/experiments/`)
        return json({ count: 2, next: null, previous: null, results: [exp(2), exp(3)] });
      if (path === `${env}/experiment-metrics/`) return json(load('clean', 'metrics'));
      if (path.endsWith('/results/')) return json(load(id === 2 ? 'clean' : 'srm', 'results'));
      if (path.endsWith('/exposures/')) return json(load(id === 2 ? 'clean' : 'srm', 'exposures'));
      if (path === `${env}/experiments/${id}/`) return json(exp(id));
      if (path.startsWith(`/api/__future__/environments/${ENV_KEY}/features/`)) return json(state);
    }
    if (method === 'PATCH' && path.endsWith('/rollout/')) {
      if (o.fail?.rollout) return json({ detail: 'rollout rejected' }, o.fail.rollout);
      const ws = (
        body.multivariate_feature_state_values as {
          multivariate_feature_option: number;
          percentage_allocation: number;
        }[]
      ).map((x) => ({ id: x.multivariate_feature_option, weight: x.percentage_allocation }));
      state = {
        ...state,
        segment_overrides: state.segment_overrides.map((s) =>
          s.segment.id === 2 ? { ...s, variants: ws } : s,
        ),
      };
      return json({});
    }
    if (method === 'POST' && path.endsWith('/complete/')) {
      if (o.fail?.complete) return json({ detail: 'cannot complete' }, o.fail.complete);
      return json({ status: 'completed' });
    }
    if (method === 'PATCH' && path.includes('/__future__/')) {
      if (o.fail?.flag)
        return json({ detail: "Must include all feature's variants." }, o.fail.flag);
      state = {
        ...state,
        environment_default: { ...state.environment_default, ...body.environment_default },
      };
      return json(state);
    }
    if (method === 'PATCH' && /^\/api\/v1\/projects\/1\/features\/\d+\/$/.test(path)) {
      archived = Boolean(body.is_archived);
      const f = (load('clean', 'experiment') as { feature: Record<string, unknown> }).feature;
      return json({ default_enabled: true, project: 1, ...f, is_archived: archived });
    }
    return json({ detail: `unexpected ${method} ${path}` }, 404);
  };
  const client = new FlagsmithClient({
    apiUrl: 'http://fs/api/v1/',
    adminApiKey: ADMIN_KEY,
    environmentKey: ENV_KEY,
    projectId: 1,
    fetch: fetch as unknown as typeof globalThis.fetch,
    sleep: async () => {},
  });
  return {
    client,
    calls,
    writes: () => calls.filter((c) => c.method !== 'GET'),
    state: () => state,
    archived: () => archived,
  };
}
