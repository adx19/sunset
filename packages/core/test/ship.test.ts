import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_CONFIG as C,
  VERIFY_KNOWN_MAX,
  VERIFY_RANDOM,
  buildSnapshot,
  assess,
  createClosePlan,
  openAuditLog,
  pickVerifyIdentities,
  readAuditLog,
  redact,
  ship,
  type ClosePlan,
  type FlagEvaluator,
  type VariantValue,
} from '../src/index.js';
import { ADMIN_KEY, ENV_KEY, fakeFlagsmith } from './fake-flagsmith.js';

const NOW = new Date('2026-11-26T09:00:00.000Z');
const WINNER = 'Buy now - free shipping';
const KNOWN = Array.from({ length: 80 }, (_, i) => `sim-clean-s42-${String(i).padStart(5, '0')}`);

function evaluator(valueFor: (id: string) => VariantValue | Error = () => WINNER) {
  const seen: { id: string; transient: boolean }[] = [];
  let closed = false;
  const ev: FlagEvaluator = {
    async value(id, transient) {
      seen.push({ id, transient });
      const v = valueFor(id);
      if (v instanceof Error) throw v;
      return v;
    },
    async close() {
      closed = true;
    },
  };
  return { ev, seen, closed: () => closed };
}

async function setup(opts: Parameters<typeof fakeFlagsmith>[0] = {}) {
  const fs = fakeFlagsmith(opts);
  const cwd = mkdtempSync(join(tmpdir(), 'ship-'));
  const { snapshot } = await buildSnapshot(fs.client, 2, { now: NOW, save: false });
  const plan = await createClosePlan(fs.client, snapshot, assess(snapshot, C), {
    now: NOW,
    id: 'sunset-ab12',
  });
  fs.calls.length = 0;
  const audit = openAuditLog({
    planId: plan.id,
    experimentId: plan.experimentId,
    cwd,
    actor: 'tester',
    secrets: [ADMIN_KEY, ENV_KEY],
    now: () => NOW,
  });
  const run = (
    p: ClosePlan = plan,
    ev = evaluator(),
    freeze = async () => ({
      snapshotHash: p.verdict.snapshotHash,
      snapshotPath: null,
      status: 'running',
    }),
  ) =>
    ship(p, {
      client: fs.client,
      audit,
      evaluator: ev.ev,
      knownIdentities: KNOWN,
      freeze,
      now: () => NOW,
      random: () => 0.5,
    });
  return { fs, plan, cwd, run };
}

describe('ship: happy path', () => {
  it('sends rollout → complete → flag PATCH in that order with the exact bodies, then verifies 100/100', async () => {
    const { fs, plan, cwd, run } = await setup();
    const ev = evaluator();
    const r = await run(plan, ev);
    expect(r.ok).toBe(true);
    expect(r.done).toEqual(['rollout', 'complete', 'update-flag']);
    expect(fs.writes()).toEqual([
      {
        method: 'PATCH',
        path: `/api/v1/environments/${ENV_KEY}/experiments/2/rollout/`,
        body: {
          enabled: true,
          rollout_percentage: 100,
          feature_state_value: { type: 'string', value: 'Checkout' },
          multivariate_feature_state_values: [
            { multivariate_feature_option: 2, percentage_allocation: 100 },
            { multivariate_feature_option: 3, percentage_allocation: 0 },
          ],
        },
      },
      {
        method: 'POST',
        path: `/api/v1/environments/${ENV_KEY}/experiments/2/complete/`,
        body: undefined,
      },
      {
        method: 'PATCH',
        path: `/api/__future__/environments/${ENV_KEY}/features/2/`,
        body: {
          environment_default: {
            enabled: true,
            variants: [
              { id: 2, weight: 100 },
              { id: 3, weight: 0 },
            ],
          },
        },
      },
    ]);
    expect(fs.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(r.verify).toMatchObject({
      total: 100,
      passed: 100,
      random: VERIFY_RANDOM,
      known: VERIFY_KNOWN_MAX,
      ok: true,
    });
    // random identities are transient (not stored); the known ones are the real enrolled identities
    expect(ev.seen.filter((x) => x.transient)).toHaveLength(VERIFY_RANDOM);
    expect(ev.seen.filter((x) => !x.transient).every((x) => KNOWN.includes(x.id))).toBe(true);
    expect(ev.closed()).toBe(true);
    expect(r.state).toEqual(plan.after);

    const log = readAuditLog(cwd);
    expect(log.map((e) => e.action)).toEqual([
      'freeze-evidence',
      'rollout',
      'complete',
      'update-flag',
      'verify',
    ]);
    expect(log.filter((e) => e.request).map((e) => e.responseStatus)).toEqual([200, 200, 200]);
    expect(log.find((e) => e.action === 'update-flag')!.after).toEqual(plan.after);
    const raw = readFileSync(join(cwd, '.sunset', 'audit.jsonl'), 'utf8');
    expect(raw).not.toContain(ENV_KEY);
    expect(raw).not.toContain(ADMIN_KEY);
    expect(raw).toContain('/api/v1/environments/{env}/experiments/2/rollout/');
    expect(log.every((e) => e.actor === 'tester' && e.planId === 'sunset-ab12')).toBe(true);
  });

  it('KEEP_CONTROL: every option at 0 in both writes', async () => {
    const { fs, plan, run } = await setup();
    const control = {
      key: 'control',
      value: 'Checkout',
      optionId: null,
      display: 'control',
      slug: 'control',
    };
    const zero = [
      { id: 2, weight: 0 },
      { id: 3, weight: 0 },
    ];
    const p: ClosePlan = {
      ...plan,
      winner: control,
      steps: plan.steps.map((s) =>
        s.request?.path.endsWith('/rollout/')
          ? {
              ...s,
              request: {
                ...s.request,
                body: {
                  ...(s.request.body as object),
                  multivariate_feature_state_values: zero.map((z) => ({
                    multivariate_feature_option: z.id,
                    percentage_allocation: 0,
                  })),
                },
              },
            }
          : s.request?.method === 'PATCH'
            ? {
                ...s,
                request: {
                  ...s.request,
                  body: { environment_default: { enabled: true, variants: zero } },
                },
              }
            : s,
      ),
    };
    const r = await run(
      p,
      evaluator(() => 'Checkout'),
    );
    expect(r.ok).toBe(true);
    expect(fs.state().environment_default.variants).toEqual(zero);
  });
});

describe('ship: refuses before any write', () => {
  it.each([
    ['results changed (snapshot hash)', { hash: 'f'.repeat(64) }, /results changed/],
    ['experiment completed meanwhile', { status: 'completed' }, /completed in the meantime/],
  ])('%s', async (_n, f, msg) => {
    const { fs, plan, cwd, run } = await setup();
    const r = await run(plan, evaluator(), async () => ({
      snapshotHash: f.hash ?? plan.verdict.snapshotHash,
      snapshotPath: null,
      status: f.status ?? 'running',
    }));
    expect(r).toMatchObject({ ok: false, failedAt: 'freeze', done: [] });
    expect(r.error).toMatch(msg);
    expect(fs.writes()).toEqual([]);
    expect(readAuditLog(cwd).map((e) => e.action)).toEqual(['freeze-evidence', 'abort']);
  });

  it('flag changed since "before" was shown', async () => {
    const { fs, plan, run } = await setup();
    const p = {
      ...plan,
      before: {
        ...plan.before,
        environment_default: { ...plan.before.environment_default, enabled: false },
      },
    };
    const r = await run(p);
    expect(r.error).toMatch(/flag changed/);
    expect(fs.writes()).toEqual([]);
  });

  it('expired plan', async () => {
    const { fs, plan, run } = await setup();
    const r = await run({ ...plan, expiresAt: '2026-11-26T08:00:00.000Z' });
    expect(r.error).toMatch(/expired/);
    expect(fs.writes()).toEqual([]);
  });

  it('default freeze re-reads the snapshot and matches the approved hash', async () => {
    const fs = fakeFlagsmith();
    const cwd = mkdtempSync(join(tmpdir(), 'ship-'));
    const { snapshot } = await buildSnapshot(fs.client, 2, { now: NOW, save: false });
    const plan = await createClosePlan(fs.client, snapshot, assess(snapshot, C), { now: NOW });
    const r = await ship(plan, {
      client: fs.client,
      audit: openAuditLog({ planId: plan.id, experimentId: 2, cwd, actor: 't' }),
      evaluator: evaluator().ev,
      knownIdentities: [],
      config: C,
      cwd,
      now: () => NOW,
    });
    expect(r.ok).toBe(true);
    expect(r.frozen!.snapshotHash).toBe(plan.verdict.snapshotHash);
    expect(r.verify!.total).toBe(VERIFY_RANDOM);
  });
});

describe('ship: failures stop loudly, no retry, no rollback', () => {
  it('rollout rejected → nothing else sent', async () => {
    const { fs, run } = await setup({ fail: { rollout: 400 } });
    const r = await run();
    expect(r).toMatchObject({ ok: false, failedAt: 'rollout', done: [] });
    expect(fs.writes().map((w) => w.method)).toEqual(['PATCH']);
    expect(r.manualFix.join(' ')).toMatch(/nothing changed/);
  });

  it('complete fails (500) → sent once, flag PATCH not sent, state + manual fix reported', async () => {
    const { fs, cwd, run } = await setup({ fail: { complete: 500 } });
    const r = await run();
    expect(r).toMatchObject({ ok: false, failedAt: 'complete', done: ['rollout'] });
    expect(fs.writes().map((w) => `${w.method} ${w.path.split('/').at(-2)}`)).toEqual([
      'PATCH rollout',
      'POST complete',
    ]);
    expect(r.failedRequest!.path).toMatch(/complete\/$/);
    expect(r.state!.segment_overrides[0]!.variants).toEqual([
      { id: 2, weight: 100 },
      { id: 3, weight: 0 },
    ]);
    expect(r.manualFix.join(' ')).toMatch(/Re-run close/);
    const last = readAuditLog(cwd).at(-1)!;
    expect(last).toMatchObject({ action: 'complete', responseStatus: 500 });
    expect(JSON.stringify(last)).not.toContain(ENV_KEY);
  });

  it('flag PATCH fails → manual fix names the Value tab', async () => {
    const { run } = await setup({ fail: { flag: 400 } });
    const r = await run();
    expect(r).toMatchObject({ failedAt: 'update-flag', done: ['rollout', 'complete'] });
    expect(r.manualFix.join(' ')).toMatch(/Value tab/);
  });

  it('verification mismatch → lists identities and the scope that is wrong', async () => {
    const { run } = await setup({ fail: {} });
    const bad = new Set(KNOWN.slice(0, 80));
    const r = await run(
      undefined,
      evaluator((id) => (bad.has(id) ? 'Checkout' : WINNER)),
    );
    expect(r).toMatchObject({ ok: false, failedAt: 'verify' });
    expect(r.verify!.mismatches).toHaveLength(VERIFY_KNOWN_MAX);
    expect(r.verify!.mismatches[0]).toMatchObject({ kind: 'known', got: 'Checkout' });
    expect(r.error).toMatch(/50 of 100 identities do not get "Buy now - free shipping"/);
  });

  it('SDK errors count as failures', async () => {
    const { run } = await setup();
    const r = await run(
      undefined,
      evaluator(() => new Error('ECONNREFUSED')),
    );
    expect(r.ok).toBe(false);
    expect(r.verify!.errors).toHaveLength(100);
  });
});

describe('verify identities + redaction', () => {
  it('50 random + up to 50 known, no duplicates', () => {
    const ids = pickVerifyIdentities(KNOWN, { tag: 'x' });
    expect(ids).toHaveLength(100);
    expect(new Set(ids.map((i) => i.id)).size).toBe(100);
    expect(pickVerifyIdentities(KNOWN.slice(0, 3))).toHaveLength(VERIFY_RANDOM + 3);
  });

  it('redacts secret keys, token-looking values and known secrets; keeps hashes', () => {
    const hash = 'a'.repeat(64);
    expect(
      redact(
        {
          Authorization: 'Api-Key x',
          nested: { token: 't', ok: 1 },
          v: 'ser.abc',
          h: hash,
          p: '/e/S3CRET/',
        },
        ['S3CRET'],
      ),
    ).toEqual({
      Authorization: '[redacted]',
      nested: { token: '[redacted]', ok: 1 },
      v: '[redacted]',
      h: hash,
      p: '/e/[redacted]/',
    });
  });
});
