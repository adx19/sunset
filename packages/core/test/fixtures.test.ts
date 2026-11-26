import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  experimentSchema,
  exposuresResponseSchema,
  metricListSchema,
  resultsResponseSchema,
  variantMap,
} from '../src/index.js';
import { glanceResults } from '../src/experiments/summary.js';

// Real v2.294.0 responses recorded by `npm run record-fixtures` (scripts/record-fixtures.ts).
const dir = join(import.meta.dirname, 'fixtures');
const scenarios = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
const load = (scenario: string, file: string): unknown =>
  JSON.parse(readFileSync(join(dir, scenario, `${file}.json`), 'utf8'));

const SCHEMAS: Record<string, z.ZodType> = {
  experiment: experimentSchema,
  results: resultsResponseSchema,
  exposures: exposuresResponseSchema,
  metrics: metricListSchema,
};

describe('recorded fixtures', () => {
  it('has the clean and srm scenarios', () => {
    expect(scenarios).toEqual(expect.arrayContaining(['clean', 'srm']));
  });

  for (const scenario of scenarios) {
    for (const [file, schema] of Object.entries(SCHEMAS)) {
      it(`${scenario}/${file}.json parses`, () => {
        const r = schema.safeParse(load(scenario, file));
        expect(r.error?.issues ?? []).toEqual([]);
      });
    }

    it(`${scenario}: results are computed and keyed by variant keys`, () => {
      const exp = experimentSchema.parse(load(scenario, 'experiment'));
      const res = resultsResponseSchema.parse(load(scenario, 'results'));
      const keys = Object.keys(variantMap(exp)).sort();
      const summary = res.results?.payload;
      expect(summary).toBeTruthy();
      for (const m of summary!.metrics) {
        expect(Object.keys(m.variants).sort()).toEqual(keys);
        expect(Object.keys(m.inference)).not.toContain('control');
      }
      // v2.294 never computes SRM for UI experiments (see resultsSummarySchema).
      expect(summary!.srm_p_value).toBeNull();
    });

    it(`${scenario}: exposures add up to the results' n (± excluded/late)`, () => {
      const res = resultsResponseSchema.parse(load(scenario, 'results'));
      const exp = exposuresResponseSchema.parse(load(scenario, 'exposures'));
      const exposed: Record<string, number> = {};
      for (const p of exp.exposures!.payload!.timeseries.points) {
        for (const [k, v] of Object.entries(p.new_identities)) exposed[k] = (exposed[k] ?? 0) + v;
      }
      const first = res.results!.payload!.metrics[0]!;
      for (const [k, s] of Object.entries(first.variants)) {
        expect(Math.abs((exposed[k] ?? 0) - s.n)).toBeLessThanOrEqual(1);
      }
    });
  }

  it('clean: Variant_1 (buy now) leads purchase with ~98.5 % chance to win', () => {
    const exp = experimentSchema.parse(load('clean', 'experiment'));
    const glance = glanceResults(exp, resultsResponseSchema.parse(load('clean', 'results')));
    expect(glance).toMatchObject({
      enrolled: 1501,
      top: { key: 'Variant_1', display: 'buy_now (Variant_1)' },
    });
    const purchase = resultsResponseSchema.parse(load('clean', 'results')).results!.payload!
      .metrics[0]!;
    expect(purchase.inference.Variant_1!.chance_to_win).toBeCloseTo(0.985, 2);
    // Guardrail (refund_request, not_increase) is linked, but inference is null at these counts.
    expect(exp.metrics.map((m) => m.expected_direction)).toEqual(['increase', 'not_increase']);
  });

  it('allocations live in experiment_rollout, not the options', () => {
    const exp = experimentSchema.parse(load('clean', 'experiment'));
    expect(
      exp.feature.multivariate_options.every((o) => o.default_percentage_allocation === 0),
    ).toBe(true);
    expect(
      exp.experiment_rollout!.multivariate_feature_state_values.map((v) => v.percentage_allocation),
    ).toEqual([33, 33]);
  });

  it('srm: exposures are visibly skewed against a 50/50 split', () => {
    const res = resultsResponseSchema.parse(load('srm', 'results'));
    const v = res.results!.payload!.metrics[0]!.variants;
    expect(v.control!.n).toBe(757);
    expect(v.long_returns!.n).toBe(515);
  });
});
