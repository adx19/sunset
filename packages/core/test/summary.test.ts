import { describe, expect, it } from 'vitest';
import { experimentSchema } from '../src/flagsmith/schemas.js';
import {
  ageDays,
  glanceResults,
  primaryMetric,
  resolveVariant,
  slugFromValue,
  variantNames,
} from '../src/experiments/summary.js';

// Real v2.294.0 GET experiments/2/ (Nov 26), trimmed: auto keys, hyphen in "Buy now - free shipping".
const opt = (id: number, key: string, value: string) => ({
  id,
  key,
  type: 'unicode',
  string_value: value,
  integer_value: null,
  boolean_value: null,
  default_percentage_allocation: 0,
});
const exp = experimentSchema.parse({
  id: 2,
  name: 'checkout_button',
  feature: {
    id: 2,
    name: 'checkout_button',
    type: 'MULTIVARIATE',
    initial_value: 'Checkout',
    multivariate_options: [
      opt(2, 'Variant_1', 'Buy now - free shipping'),
      opt(3, 'Variant_2', '1-click buy'),
    ],
  },
  hypothesis: 'h',
  status: 'running',
  metrics: [
    {
      id: 2,
      metric: 2,
      metric_name: 'purchase',
      aggregation: 'occurrence',
      direction: 'up',
      expected_direction: 'increase',
    },
  ],
  created_at: '2026-11-26T04:00:08.831123Z',
  updated_at: '2026-11-26T04:00:09.023559Z',
  started_at: '2026-11-26T04:00:09.020911Z',
  ended_at: null,
});

describe('display names', () => {
  it('derives slugs from values for Variant_N keys', () => {
    expect(slugFromValue('Buy now - free shipping')).toBe('buy_now');
    expect(slugFromValue('Buy now — free shipping')).toBe('buy_now');
    expect(slugFromValue('1-click buy')).toBe('one_click');
    const n = variantNames(exp);
    expect(n.control!.display).toBe('control');
    expect(n.Variant_1!.display).toBe('buy_now (Variant_1)');
    expect(n.Variant_2!.display).toBe('one_click (Variant_2)');
  });

  it('keeps readable keys and resolves slug or key', () => {
    expect(resolveVariant(exp, 'one_click')?.key).toBe('Variant_2');
    expect(resolveVariant(exp, 'Variant_1')?.slug).toBe('buy_now');
    expect(resolveVariant(exp, 'nope')).toBeUndefined();
  });

  it('falls back to the key on slug collision', () => {
    const e = {
      feature: {
        ...exp.feature,
        multivariate_options: [opt(2, 'Variant_1', 'Buy now'), opt(3, 'Variant_2', 'Buy now!')],
      },
    };
    const n = variantNames(e);
    expect(n.Variant_1!.slug).toBe('buy_now');
    expect(n.Variant_2!.display).toBe('Variant_2');
  });
});

describe('results glance', () => {
  it('returns nulls before computation', () => {
    expect(glanceResults(exp, { results: null })).toEqual({
      enrolled: null,
      top: null,
      srmPValue: null,
    });
  });

  it('picks the treatment with the highest chance to win on the primary metric', () => {
    const inf = (c: number) => ({ lift: 0.1, ci_low: 0, ci_high: 0.2, chance_to_win: c });
    const res = {
      results: {
        as_of: '2026-11-26T10:00:00Z',
        last_error_at: null,
        refresh_requested_at: '2026-11-26T09:59:59Z',
        is_final: false,
        payload: {
          srm_p_value: 0.4,
          metrics: [
            {
              metric_id: 2,
              variants: {
                control: { n: 500, sum: 40, sum_squares: 40 },
                Variant_1: { n: 510, sum: 59, sum_squares: 59 },
                Variant_2: { n: 490, sum: 44, sum_squares: 44 },
              },
              inference: { control: null, Variant_1: inf(0.97), Variant_2: inf(0.6) },
            },
          ],
        },
      },
    };
    const g = glanceResults(exp, res);
    expect(g.enrolled).toBe(1500);
    expect(g.srmPValue).toBe(0.4);
    expect(g.top).toMatchObject({
      key: 'Variant_1',
      display: 'buy_now (Variant_1)',
      chanceToWin: 0.97,
    });
  });
});

describe('misc', () => {
  it('primary metric skips guardrails', () => {
    const g = {
      ...exp.metrics[0]!,
      metric: 3,
      metric_name: 'refund_request',
      expected_direction: 'not_increase',
    };
    expect(primaryMetric({ metrics: [g, exp.metrics[0]!] })?.metric_name).toBe('purchase');
  });

  it('age in whole days from started_at', () => {
    expect(ageDays(exp, new Date('2026-12-03T05:00:00Z'))).toBe(7);
  });
});
