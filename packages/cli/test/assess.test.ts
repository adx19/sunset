import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROJECT_CONFIG_FILE,
  SNAPSHOT_DIR,
  assessmentSchema,
  experimentSchema,
  exposuresResponseSchema,
  metricListSchema,
  resultsResponseSchema,
  type FlagsmithClient,
} from '@sunset/core';
import { runAssess } from '../src/commands/assess.js';
import { WIDTH } from '../src/render/assess.js';

const fx = join(import.meta.dirname, '../../core/test/fixtures');
const load = (s: string, f: string): unknown =>
  JSON.parse(readFileSync(join(fx, s, `${f}.json`), 'utf8'));

/** Read-only fake client over the recorded fixtures (clean = id 2, srm = id 3). */
function fixtureClient(): FlagsmithClient {
  const byId: Record<number, string> = { 2: 'clean', 3: 'srm' };
  const exp = (id: number) => experimentSchema.parse(load(byId[id]!, 'experiment'));
  return {
    listExperiments: async () => [exp(2), exp(3)],
    getExperiment: async (id: number) => exp(id),
    getResults: async (id: number) => resultsResponseSchema.parse(load(byId[id]!, 'results')),
    getExposures: async (id: number) => exposuresResponseSchema.parse(load(byId[id]!, 'exposures')),
    listMetrics: async () => metricListSchema.parse(load('clean', 'metrics')).results,
    refreshResults: async () => null,
    refreshExposures: async () => null,
  } as unknown as FlagsmithClient;
}

async function run(query: string, opts: { json?: boolean } = {}, config?: object) {
  const cwd = mkdtempSync(join(tmpdir(), 'assess-'));
  if (config) writeFileSync(join(cwd, PROJECT_CONFIG_FILE), JSON.stringify(config));
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAssess(query, opts, {
    client: fixtureClient(),
    cwd,
    now: new Date('2026-11-26T08:00:00Z'),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), cwd };
}

describe('assess exit codes (fixtures)', () => {
  it('clean → SHIP → 0', async () => {
    const r = await run('checkout_button');
    expect(r.code).toBe(0);
    expect(r.out).toContain('SHIP  buy_now (Variant_1)');
    // Non-deciding check under SHIP reads quietly, not ✗.
    expect(r.out).toMatch(/– Control wins\s+not applicable \(a treatment wins\)/);
    expect(r.out).not.toContain('✗');
    // The preview is the plan's outline (one source of truth with `close`).
    expect(r.out).toContain('  1. ask you to approve (nothing changes before that)');
    expect(r.out).toContain('then check that 100 identities all get "Buy now - free shipping"');
  });
  it('srm → INVESTIGATE → 3', async () => {
    const r = await run('banner_copy');
    expect(r.code).toBe(3);
    expect(r.out).toContain('INVESTIGATE');
    expect(r.out).toContain('SRM (computed by SunSet; Flagsmith returned none)');
  });
  it('too few identities (config) → KEEP_RUNNING → 2', async () => {
    const r = await run('2', {}, { minIdentitiesPerVariant: 10_000 });
    expect(r.code).toBe(2);
    expect(r.out).toContain('KEEP RUNNING');
    expect(r.out).toContain('nothing: close refuses');
  });
  it('unknown experiment → 1 with the known list', async () => {
    const r = await run('nope');
    expect(r.code).toBe(1);
    expect(r.err).toContain('No experiment matches "nope"');
    expect(r.err).toContain('checkout_button');
  });
  it('ambiguous without a picker → 1', async () => {
    // "_" is in both names (checkout_button, banner_copy) but neither is an exact match.
    const r = await run('_');
    expect(r.code).toBe(1);
    expect(r.err).toContain('ambiguous');
  });
  it('bad config → 1', async () => {
    const r = await run('2', {}, { shipProbablity: 0.9 });
    expect(r.code).toBe(1);
  });
});

describe('assess output', () => {
  it('fits 120 columns and has every section', async () => {
    const { out } = await run('checkout_button');
    for (const l of out.split('\n')) expect(l.length, l).toBeLessThanOrEqual(WIDTH);
    for (const s of ['Primary metric', 'CHANCE TO WIN', 'Guardrails', 'Checks', 'would do'])
      expect(out).toContain(s);
    expect(out).toContain('first linked metric with an increase/decrease goal');
    expect(out).toMatch(
      /buy_now \(Variant_1\)\s+483\s+62\s+12\.8%\s+\+73\.1%\s+\[\+7\.1%, \+139\.2%\]\s+98\.5%/,
    );
    expect(out).toContain('refund_request');
    expect(out).toContain('not enough data to evaluate');
  });
  it('saves the snapshot', async () => {
    const { cwd } = await run('checkout_button');
    expect(readdirSync(join(cwd, SNAPSHOT_DIR))).toHaveLength(1);
  });
  it('--json = verdict + snapshot matching assessmentSchema; same exit code', async () => {
    const r = await run('checkout_button', { json: true });
    expect(r.code).toBe(0);
    const parsed = assessmentSchema.parse(JSON.parse(r.out));
    expect(parsed.verdict.kind).toBe('SHIP');
    expect(parsed.verdict.winner).toEqual({ key: 'Variant_1', value: 'Buy now - free shipping' });
    expect(parsed.snapshot.experiment.featureName).toBe('checkout_button');
  });
  it('--json error → {error} and 1', async () => {
    const r = await run('nope', { json: true });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toHaveProperty('error');
  });
  it('deterministic: same input → same output', async () => {
    const strip = (s: string) => s.replace(/saved to .*/, '');
    expect(strip((await run('2')).out)).toBe(strip((await run('2')).out));
  });
});
