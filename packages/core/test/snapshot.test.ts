import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  experimentSchema,
  experimentSnapshotSchema,
  exposuresResponseSchema,
  mapSnapshot,
  metricListSchema,
  resultsResponseSchema,
  saveSnapshot,
  SnapshotError,
  type RawExperimentData,
} from '../src/index.js';

const dir = join(import.meta.dirname, 'fixtures');
const load = (s: string, f: string): unknown =>
  JSON.parse(readFileSync(join(dir, s, `${f}.json`), 'utf8'));
const raw = (s: string): RawExperimentData => ({
  experiment: experimentSchema.parse(load(s, 'experiment')),
  results: resultsResponseSchema.parse(load(s, 'results')),
  exposures: exposuresResponseSchema.parse(load(s, 'exposures')),
  metrics: metricListSchema.parse(load(s, 'metrics')).results,
});
const now = new Date('2026-11-26T08:00:00Z');

describe('mapSnapshot (recorded fixtures)', () => {
  it('clean: variants, allocations, roles, results, exposures', () => {
    const s = mapSnapshot(raw('clean'), { now });
    expect(experimentSnapshotSchema.parse(s)).toEqual(s);
    expect(s.experiment).toMatchObject({ id: 2, featureName: 'checkout_button', ageDays: 0 });
    expect(s.variants.map((v) => [v.key, v.value, v.optionId, v.isControl, v.allocation])).toEqual([
      ['control', 'Checkout', null, true, 34],
      ['Variant_1', 'Buy now - free shipping', 2, false, 33],
      ['Variant_2', '1-click buy', 3, false, 33],
    ]);
    expect(s.variants[1]!.display).toBe('buy_now (Variant_1)');
    expect(s.primaryRule).toBe('first-goal');
    expect(s.metrics.map((m) => [m.name, m.event, m.role])).toEqual([
      ['purchase', 'purchase', 'primary'],
      ['refund_request', 'refund_request', 'guardrail'],
    ]);
    const purchase = s.results!.perMetric['2']!;
    expect(purchase.variants.Variant_1).toEqual({ n: 483, sum: 62, mean: 62 / 483 });
    expect(purchase.inference.Variant_1!.chanceToWin).toBeCloseTo(0.985, 3);
    expect(purchase.inference.Variant_1!.lift).toBeCloseTo(0.731, 3);
    expect(s.results!.perMetric['3']!.inference).toEqual({ Variant_1: null, Variant_2: null });
    expect(s.results!.srmPValue).toBeNull();
    expect(s.exposures!.quarantined).toBe(0);
    // ±1 vs results n is normal (one manual identity).
    const n = Object.values(purchase.variants).reduce((a, v) => a + v.n, 0);
    expect(Math.abs(s.exposures!.total - n)).toBeLessThanOrEqual(1);
  });

  it('srm: 50/50 split, 757 vs 515', () => {
    const s = mapSnapshot(raw('srm'), { now });
    expect(s.variants.map((v) => [v.key, v.allocation])).toEqual([
      ['control', 50],
      ['long_returns', 50],
    ]);
    const v = s.results!.perMetric['2']!.variants;
    expect([v.control!.n, v.long_returns!.n]).toEqual([757, 515]);
  });

  it('primaryMetric from config; unknown name throws', () => {
    const s = mapSnapshot(raw('clean'), { now, primaryMetric: 'purchase' });
    expect(s.primaryRule).toBe('config');
    expect(() => mapSnapshot(raw('clean'), { primaryMetric: 'nope' })).toThrow(SnapshotError);
  });

  it('no goal metric → no primary; informational → secondary', () => {
    const r = raw('clean');
    r.experiment.metrics = r.experiment.metrics.map((m, i) =>
      i === 0 ? { ...m, direction: 'informational', expected_direction: 'increase' } : m,
    );
    const s = mapSnapshot(r, { now });
    expect(s.primaryRule).toBe('none');
    expect(s.metrics.map((m) => m.role)).toEqual(['secondary', 'guardrail']);
  });

  it('results/exposures not computed yet → null', () => {
    const s = mapSnapshot(
      { ...raw('clean'), results: { results: null }, exposures: null },
      { now },
    );
    expect(s.results).toBeNull();
    expect(s.exposures).toBeNull();
  });

  it('saves to .<slug>/snapshots/<id>-<ts>.json', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'snap-'));
    const path = saveSnapshot(mapSnapshot(raw('clean'), { now }), cwd);
    expect(path).toMatch(/2-2026-11-26T08-00-00-000Z\.json$/);
    expect(readdirSync(join(path, '..'))).toHaveLength(1);
  });
});
