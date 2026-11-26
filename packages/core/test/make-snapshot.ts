import type { ExperimentSnapshot } from '../src/index.js';

type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> | null }
    : T;
export type SnapshotOverrides = DeepPartial<ExperimentSnapshot>;

/** Metric ids used by the base snapshot. */
export const PRIMARY = '1';
export const GUARDRAIL = '2';

/**
 * A synthetic snapshot that SHIPs `b` by default: 50/50, 1000 identities per arm, purchase up
 * +30 % at 99 % chance to win, refunds flat, 10 days old.
 */
function base(): ExperimentSnapshot {
  return {
    experiment: {
      id: 9,
      name: 'synthetic',
      hypothesis: 'b sells more',
      status: 'running',
      startedAt: '2026-11-16T00:00:00Z',
      endedAt: null,
      ageDays: 10,
      featureId: 90,
      featureName: 'synthetic_flag',
    },
    variants: [
      {
        key: 'control',
        value: 'a',
        optionId: null,
        isControl: true,
        allocation: 50,
        slug: 'control',
        display: 'control',
      },
      {
        key: 'b',
        value: 'b',
        optionId: 91,
        isControl: false,
        allocation: 50,
        slug: 'b',
        display: 'b',
      },
    ],
    metrics: [
      {
        id: 1,
        name: 'purchase',
        event: 'purchase',
        aggregation: 'occurrence',
        direction: 'up',
        expectedDirection: 'increase',
        role: 'primary',
      },
      {
        id: 2,
        name: 'refund_request',
        event: 'refund_request',
        aggregation: 'occurrence',
        direction: 'down',
        expectedDirection: 'not_increase',
        role: 'guardrail',
      },
    ],
    primaryRule: 'first-goal',
    results: {
      asOf: '2026-11-26T00:00:00Z',
      srmPValue: null,
      perMetric: {
        [PRIMARY]: {
          variants: {
            control: { n: 1000, sum: 100, mean: 0.1 },
            b: { n: 1000, sum: 130, mean: 0.13 },
          },
          inference: { b: { lift: 0.3, ciLow: 0.05, ciHigh: 0.55, chanceToWin: 0.99 } },
        },
        [GUARDRAIL]: {
          variants: {
            control: { n: 1000, sum: 20, mean: 0.02 },
            b: { n: 1000, sum: 20, mean: 0.02 },
          },
          inference: { b: { lift: 0, ciLow: -0.4, ciHigh: 0.4, chanceToWin: 0.5 } },
        },
      },
    },
    exposures: {
      asOf: '2026-11-26T00:00:00Z',
      perVariant: { control: 1000, b: 1000 },
      quarantined: 0,
      total: 2000,
    },
    fetchedAt: '2026-11-26T08:00:00.000Z',
  };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Objects merge, arrays and `null` replace, `undefined` is ignored. */
function merge(target: unknown, patch: unknown): unknown {
  if (patch === undefined) return target;
  if (!isObj(patch) || !isObj(target)) return patch;
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch)) out[k] = merge(target[k], v);
  return out;
}

export function makeSnapshot(...overrides: SnapshotOverrides[]): ExperimentSnapshot {
  return overrides.reduce<ExperimentSnapshot>((s, o) => merge(s, o) as ExperimentSnapshot, base());
}

/** Override one treatment's inference on a metric (null → no inference). */
export const inf = (
  metric: string,
  key: string,
  i: { lift: number; ciLow: number; ciHigh: number; chanceToWin: number } | null,
): SnapshotOverrides => ({ results: { perMetric: { [metric]: { inference: { [key]: i } } } } });
