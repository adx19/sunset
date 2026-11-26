import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AlreadyCompletedError,
  BRAND,
  DEFAULT_PROJECT_CONFIG as C,
  FlagsmithClient,
  PLAN_TTL_MS,
  PlanError,
  assess,
  buildClosePlan,
  closeOutline,
  closeSteps,
  createClosePlan,
  experimentOverride,
  experimentSchema,
  exposuresResponseSchema,
  flagStateSchema,
  isExpired,
  loadPlan,
  mapSnapshot,
  metricListSchema,
  planPaths,
  resultsResponseSchema,
  savePlan,
  typedValue,
  type ExperimentSnapshot,
  type FlagState,
} from '../src/index.js';
import { PRIMARY, inf, makeSnapshot } from './make-snapshot.js';

const fx = (f: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/clean', `${f}.json`), 'utf8'));
const NOW = new Date('2026-11-26T09:00:00.000Z');

/** The recorded checkout_button experiment: SHIP buy_now (Variant_1, option 2); one_click = 3. */
const clean = (over: Partial<ExperimentSnapshot['experiment']> = {}): ExperimentSnapshot => {
  const s = mapSnapshot(
    {
      experiment: experimentSchema.parse(fx('experiment')),
      results: resultsResponseSchema.parse(fx('results')),
      exposures: exposuresResponseSchema.parse(fx('exposures')),
      metrics: metricListSchema.parse(fx('metrics')).results,
    },
    { now: NOW },
  );
  return { ...s, experiment: { ...s.experiment, ...over } };
};

/** As read live (Nov 26): default 0/0, the experiment's system segment 2 carries 33/33. */
const BEFORE: FlagState = flagStateSchema.parse({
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

const PATHS = {
  rollout: '/api/v1/environments/K/experiments/2/rollout/',
  complete: '/api/v1/environments/K/experiments/2/complete/',
  flag: '/api/__future__/environments/K/features/2/',
};

const plan = (s: ExperimentSnapshot, before: FlagState = BEFORE) =>
  buildClosePlan({
    snapshot: s,
    verdict: assess(s, C),
    before,
    paths: PATHS,
    now: NOW,
    id: 'sunset-test',
  });

describe('close plan: SHIP', () => {
  const s = clean();
  const p = plan(s);

  it('the fixture ships buy_now', () => {
    expect(p.verdict.kind).toBe('SHIP');
    expect(p.winner).toEqual({
      key: 'Variant_1',
      value: 'Buy now - free shipping',
      optionId: 2,
      display: 'buy_now (Variant_1)',
      slug: 'buy_now',
    });
    expect(p.losers.map((l) => l.key)).toEqual(['control', 'Variant_2']);
    expect(p.verdict.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('steps in the order Flagsmith forces, with the exact bodies', () => {
    expect(p.steps.map((x) => [x.n, x.stage, x.request?.method ?? null])).toEqual([
      [1, 'approve', null],
      [2, 'flagsmith', 'PATCH'],
      [3, 'flagsmith', 'POST'],
      [4, 'flagsmith', 'PATCH'],
      [5, 'verify', null],
      [6, 'code', null],
      [7, 'pr', null],
    ]);
    expect(p.steps[1]!.request).toEqual({
      method: 'PATCH',
      path: PATHS.rollout,
      body: {
        enabled: true,
        rollout_percentage: 100,
        feature_state_value: { type: 'string', value: 'Checkout' },
        multivariate_feature_state_values: [
          { multivariate_feature_option: 2, percentage_allocation: 100 },
          { multivariate_feature_option: 3, percentage_allocation: 0 },
        ],
      },
    });
    expect(p.steps[1]!.request!.body).not.toHaveProperty('audience');
    expect(p.steps[2]!.request).toEqual({ method: 'POST', path: PATHS.complete });
    expect(p.steps[3]!.request).toEqual({
      method: 'PATCH',
      path: PATHS.flag,
      body: {
        environment_default: {
          enabled: true,
          variants: [
            { id: 2, weight: 100 },
            { id: 3, weight: 0 },
          ],
        },
      },
    });
    expect(p.steps.filter((x) => x.phase === 4).map((x) => x.stage)).toEqual(['code', 'pr']);
    expect(p.steps.every((x) => x.skip === null)).toBe(true);
  });

  it('every flag option appears exactly once and weights total ≤ 100', () => {
    const v = (
      p.steps[3]!.request!.body as {
        environment_default: { variants: { id: number; weight: number }[] };
      }
    ).environment_default.variants;
    expect(v.map((x) => x.id).sort()).toEqual([2, 3]);
    expect(v.reduce((a, x) => a + x.weight, 0)).toBeLessThanOrEqual(100);
  });

  it('before is the live state; after moves the default and the experiment override to the winner', () => {
    expect(p.before).toEqual(BEFORE);
    expect(p.experimentSegmentId).toBe(2);
    const want = [
      { id: 2, weight: 100 },
      { id: 3, weight: 0 },
    ];
    expect(p.after.environment_default.variants).toEqual(want);
    expect(p.after.environment_default.value).toEqual(BEFORE.environment_default.value);
    expect(p.after.segment_overrides[0]!.variants).toEqual(want);
  });

  it('id, createdAt and expiresAt (+30 min)', () => {
    expect(p.id).toBe('sunset-test');
    expect(p.createdAt).toBe(NOW.toISOString());
    expect(Date.parse(p.expiresAt) - Date.parse(p.createdAt)).toBe(PLAN_TTL_MS);
    expect(isExpired(p, new Date(NOW.getTime() + PLAN_TTL_MS - 1))).toBe(false);
    expect(isExpired(p, new Date(NOW.getTime() + PLAN_TTL_MS + 1))).toBe(true);
    const generated = buildClosePlan({
      snapshot: s,
      verdict: assess(s, C),
      before: BEFORE,
      paths: PATHS,
    });
    expect(generated.id).toMatch(new RegExp(`^${BRAND.slug}-[0-9a-f]{4}$`));
  });

  it('saved to .<slug>/plans/<id>.json and loads back', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'plan-'));
    const path = savePlan(p, cwd);
    expect(path).toBe(join(cwd, `.${BRAND.slug}`, 'plans', 'sunset-test.json'));
    expect(loadPlan('sunset-test', cwd)).toEqual(p);
  });

  it('already completed → no plan (no rescue), outline says why', () => {
    const done = clean({ status: 'completed' });
    expect(() => plan(done)).toThrow(AlreadyCompletedError);
    expect(() => closeSteps(done, assess(done, C))).toThrow(/can't be changed through the API/);
    expect(closeOutline(done, assess(done, C))).toEqual([
      expect.stringMatching(/^nothing: the experiment is already completed/),
    ]);
  });

  it('no step is ever skipped', () => {
    expect(p.steps.every((x) => x.skip === null)).toBe(true);
  });
});

describe('close plan per verdict', () => {
  const winnerLoses = inf(PRIMARY, 'b', {
    lift: -0.3,
    ciLow: -0.5,
    ciHigh: -0.1,
    chanceToWin: 0.01,
  });
  const synthBefore = flagStateSchema.parse({
    environment_default: {
      enabled: true,
      value: { type: 'string', value: 'a' },
      variants: [{ id: 91, weight: 0 }],
    },
    segment_overrides: [],
  });

  it('KEEP_CONTROL → winner = control (no option), every option 0', () => {
    const s = makeSnapshot(winnerLoses);
    const p = plan(s, synthBefore);
    expect(p.verdict.kind).toBe('KEEP_CONTROL');
    expect(p.winner).toMatchObject({ key: 'control', optionId: null, value: 'a' });
    expect(p.losers.map((l) => l.key)).toEqual(['b']);
    expect(p.steps[1]!.request!.body).toMatchObject({
      feature_state_value: { type: 'string', value: 'a' },
      multivariate_feature_state_values: [
        { multivariate_feature_option: 91, percentage_allocation: 0 },
      ],
    });
    expect(p.steps[3]!.request!.body).toEqual({
      environment_default: { enabled: true, variants: [{ id: 91, weight: 0 }] },
    });
    expect(p.experimentSegmentId).toBeNull();
  });

  it('KEEP_RUNNING and INVESTIGATE → no steps, no plan', () => {
    const running = makeSnapshot({ results: null });
    const srm = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { control: { n: 1200 }, b: { n: 800 } } } } },
    });
    for (const [s, kind] of [
      [running, 'KEEP_RUNNING'],
      [srm, 'INVESTIGATE'],
    ] as const) {
      const v = assess(s, C);
      expect(v.kind).toBe(kind);
      expect(closeSteps(s, v)).toEqual([]);
      expect(() => plan(s, synthBefore)).toThrow(PlanError);
      expect(closeOutline(s, v)[0]).toMatch(/^nothing: close refuses/);
    }
  });
});

describe('plan helpers', () => {
  it('typedValue: value is always a string', () => {
    expect(typedValue('x')).toEqual({ type: 'string', value: 'x' });
    expect(typedValue(3)).toEqual({ type: 'integer', value: '3' });
    expect(typedValue(false)).toEqual({ type: 'boolean', value: 'false' });
    expect(() => typedValue(null)).toThrow(PlanError);
    expect(() => typedValue(1.5)).toThrow(PlanError);
  });

  it('experimentOverride: exactly one override with the planned weights, else null', () => {
    const s = clean();
    expect(experimentOverride(BEFORE, s)).toBe(2);
    const twin = {
      ...BEFORE,
      segment_overrides: [
        ...BEFORE.segment_overrides,
        { ...BEFORE.segment_overrides[0]!, segment: { id: 9 } },
      ],
    };
    expect(experimentOverride(twin, s)).toBeNull();
    expect(experimentOverride({ ...BEFORE, segment_overrides: [] }, s)).toBeNull();
  });

  it('outline: 4 numbered lines from the steps', () => {
    const s = clean();
    const o = closeOutline(s, assess(s, C));
    expect(o).toEqual([
      '1. ask you to approve (nothing changes before that)',
      '2. Flagsmith: send 100% of the experiment to buy_now (Variant_1), complete the experiment, set checkout_button\'s default value to "Buy now - free shipping"; then check that 100 identities all get "Buy now - free shipping"',
      '3. code: keep the buy_now (Variant_1) branch, delete the control, one_click (Variant_2) code (ts-morph), then run typecheck + tests on the cleanup branch',
      '4. open a pull request with the decision memo; checkout_button is archived after you merge it',
    ]);
  });

  it('planPaths + createClosePlan read the flag via /api/__future__/ (one GET, no writes)', async () => {
    const calls: { method: string; url: string }[] = [];
    const fetch = (async (url: URL, init: RequestInit) => {
      calls.push({ method: init.method!, url: String(url) });
      return new Response(JSON.stringify(BEFORE), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const client = new FlagsmithClient({
      apiUrl: 'http://localhost:8000/api/v1/',
      adminApiKey: 'secret',
      environmentKey: 'K',
      projectId: 1,
      fetch,
    });
    expect(planPaths(client, 2, 2)).toEqual(PATHS);
    const s = clean();
    const p = await createClosePlan(client, s, assess(s, C), { now: NOW });
    expect(calls).toEqual([
      { method: 'GET', url: 'http://localhost:8000/api/__future__/environments/K/features/2/' },
    ]);
    expect(p.steps[1]!.request!.path).toBe(PATHS.rollout);
  });
});
