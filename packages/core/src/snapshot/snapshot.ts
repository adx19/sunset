import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { BRAND } from '../brand.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import {
  CONTROL_KEY,
  optionValue,
  type Experiment,
  type ExperimentMetricLink,
  type ExposuresResponse,
  type Metric,
  type ResultsResponse,
} from '../flagsmith/schemas.js';
import { ageDays, variantNames } from '../experiments/summary.js';

/**
 * The only thing verdict rules see. Built from raw API JSON by `mapSnapshot` (pure) and fetched +
 * saved by `buildSnapshot`. Exported as a zod schema for `assess --json` / MCP (Phase 5).
 */
const value = z.union([z.string(), z.number(), z.boolean()]).nullable();

export const metricRoleSchema = z.enum(['primary', 'guardrail', 'secondary']);
/** How the primary metric was chosen (there is no API marker; shown in output). */
export const primaryRuleSchema = z.enum(['config', 'first-goal', 'none']);

const variantStats = z.object({ n: z.number(), mean: z.number(), sum: z.number() });
/**
 * Per treatment vs control. `chanceToWin` = P(treatment is *better*): the backend flips it for
 * lower-is-better metrics (`MetricSpec.lower_is_better`, PLAN §4). Not observable in the recorded
 * fixtures (the only decrease-side metric, refund_request, has null inference), so it's taken
 * as-is and covered by a synthetic test in the rules.
 */
const inference = z
  .object({ lift: z.number(), ciLow: z.number(), ciHigh: z.number(), chanceToWin: z.number() })
  .nullable();

export const experimentSnapshotSchema = z.object({
  experiment: z.object({
    id: z.number(),
    name: z.string(),
    hypothesis: z.string().nullable(),
    status: z.string(),
    startedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
    ageDays: z.number(),
    featureId: z.number(),
    featureName: z.string(),
  }),
  variants: z.array(
    z.object({
      key: z.string(),
      value,
      /** Multivariate option id; null for control (the flag's initial value). */
      optionId: z.number().nullable(),
      isControl: z.boolean(),
      /** Planned traffic share in percent from `experiment_rollout` (control = 100 − rest); null if unknown. */
      allocation: z.number().nullable(),
      /** `buy_now (Variant_1)` for auto-generated keys, else the key. */
      display: z.string(),
    }),
  ),
  metrics: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      event: z.string(),
      aggregation: z.string(),
      direction: z.string(),
      expectedDirection: z.string(),
      role: metricRoleSchema,
    }),
  ),
  primaryRule: primaryRuleSchema,
  results: z
    .object({
      asOf: z.string().nullable(),
      srmPValue: z.number().nullable(),
      /** Keyed by metric id (as a string: JSON object keys). */
      perMetric: z.record(
        z.string(),
        z.object({
          variants: z.record(z.string(), variantStats),
          inference: z.record(z.string(), inference),
        }),
      ),
    })
    .nullable(),
  exposures: z
    .object({
      asOf: z.string().nullable(),
      /** Identities per variant key (sum of the exposure timeseries). */
      perVariant: z.record(z.string(), z.number()),
      /** `excluded_identities`: saw more than one variant, left out of results. */
      quarantined: z.number(),
      /** Sum of `perVariant` (quarantined not included). */
      total: z.number(),
    })
    .nullable(),
  fetchedAt: z.string(),
});

export type ExperimentSnapshot = z.infer<typeof experimentSnapshotSchema>;
export type SnapshotMetric = ExperimentSnapshot['metrics'][number];
export type SnapshotVariant = ExperimentSnapshot['variants'][number];
export type MetricRole = z.infer<typeof metricRoleSchema>;
export type PrimaryRule = z.infer<typeof primaryRuleSchema>;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export interface RawExperimentData {
  experiment: Experiment;
  results: ResultsResponse | null;
  exposures: ExposuresResponse | null;
  /** Project metrics (for the event name); may be empty. */
  metrics: Metric[];
}

export interface SnapshotOptions {
  /** `primaryMetric` from the project config (metric name). */
  primaryMetric?: string | undefined;
  /** Clock for `ageDays` / `fetchedAt` (tests). */
  now?: Date;
}

const isGoal = (m: ExperimentMetricLink) =>
  m.direction !== 'informational' &&
  (m.expected_direction === 'increase' || m.expected_direction === 'decrease');
const isGuardrail = (m: ExperimentMetricLink) =>
  m.direction !== 'informational' && m.expected_direction.startsWith('not_');

/** Config name if set (must be linked), else the first goal metric; none → no primary. */
export function choosePrimary(
  links: ExperimentMetricLink[],
  configured?: string,
): { link: ExperimentMetricLink | undefined; rule: PrimaryRule } {
  if (configured) {
    const link = links.find((m) => m.metric_name === configured);
    if (!link)
      throw new SnapshotError(
        `primaryMetric "${configured}" is not linked to this experiment (linked: ${
          links.map((m) => m.metric_name).join(', ') || 'none'
        })`,
      );
    return { link, rule: 'config' };
  }
  const link = links.find(isGoal);
  return link ? { link, rule: 'first-goal' } : { link: undefined, rule: 'none' };
}

/** Pure: raw API responses → snapshot. */
export function mapSnapshot(
  raw: RawExperimentData,
  opts: SnapshotOptions = {},
): ExperimentSnapshot {
  const now = opts.now ?? new Date();
  const e = raw.experiment;
  const names = variantNames(e);

  // Allocations: options keep 0 % for UI experiments; the split lives on experiment_rollout.
  const alloc = new Map<number, number>();
  for (const v of e.experiment_rollout?.multivariate_feature_state_values ?? [])
    alloc.set(v.multivariate_feature_option, v.percentage_allocation);
  const hasRollout = e.experiment_rollout !== undefined;
  const treatmentShare = [...alloc.values()].reduce((a, b) => a + b, 0);

  const variants: SnapshotVariant[] = [
    {
      key: CONTROL_KEY,
      value: e.feature.initial_value,
      optionId: null,
      isControl: true,
      allocation: hasRollout ? 100 - treatmentShare : null,
      display: names[CONTROL_KEY]?.display ?? CONTROL_KEY,
    },
    ...e.feature.multivariate_options.map((o) => ({
      key: o.key,
      value: optionValue(o),
      optionId: o.id,
      isControl: false,
      allocation: hasRollout ? (alloc.get(o.id) ?? 0) : null,
      display: names[o.key]?.display ?? o.key,
    })),
  ];

  const primary = choosePrimary(e.metrics, opts.primaryMetric);
  const events = new Map(raw.metrics.map((m) => [m.id, m.definition.event]));
  const metrics: SnapshotMetric[] = e.metrics.map((m) => ({
    id: m.metric,
    name: m.metric_name,
    event: events.get(m.metric) ?? m.metric_name,
    aggregation: m.aggregation,
    direction: m.direction,
    expectedDirection: m.expected_direction,
    role: m === primary.link ? 'primary' : isGuardrail(m) ? 'guardrail' : 'secondary',
  }));

  const r = raw.results?.results;
  const results =
    r?.payload == null
      ? null
      : {
          asOf: r.as_of,
          srmPValue: r.payload.srm_p_value,
          perMetric: Object.fromEntries(
            r.payload.metrics.map((m) => [
              String(m.metric_id),
              {
                variants: Object.fromEntries(
                  Object.entries(m.variants).map(([k, s]) => [
                    k,
                    { n: s.n, sum: s.sum, mean: s.n > 0 ? s.sum / s.n : 0 },
                  ]),
                ),
                inference: Object.fromEntries(
                  Object.entries(m.inference).map(([k, i]) => [
                    k,
                    i && {
                      lift: i.lift,
                      ciLow: i.ci_low,
                      ciHigh: i.ci_high,
                      chanceToWin: i.chance_to_win,
                    },
                  ]),
                ),
              },
            ]),
          ),
        };

  const x = raw.exposures?.exposures;
  let exposures: ExperimentSnapshot['exposures'] = null;
  if (x?.payload) {
    const perVariant: Record<string, number> = {};
    // Points are typed loosely by the shared timeseries helper; new_identities is validated as counts.
    for (const p of x.payload.timeseries.points)
      for (const [k, n] of Object.entries(p.new_identities as Record<string, number>))
        perVariant[k] = (perVariant[k] ?? 0) + n;
    exposures = {
      asOf: x.as_of,
      perVariant,
      quarantined: x.payload.excluded_identities,
      total: Object.values(perVariant).reduce((a, b) => a + b, 0),
    };
  }

  return {
    experiment: {
      id: e.id,
      name: e.name,
      hypothesis: e.hypothesis,
      status: e.status,
      startedAt: e.started_at,
      endedAt: e.ended_at,
      ageDays: ageDays(e, now),
      featureId: e.feature.id,
      featureName: e.feature.name,
    },
    variants,
    metrics,
    primaryRule: primary.rule,
    results,
    exposures,
    fetchedAt: now.toISOString(),
  };
}

/** `.<slug>/snapshots` under cwd. */
export const SNAPSHOT_DIR = join(`.${BRAND.slug}`, 'snapshots');

/** Saves to `<dir>/<id>-<ts>.json` (ts filesystem-safe). Returns the path. */
export function saveSnapshot(snapshot: ExperimentSnapshot, cwd: string = process.cwd()): string {
  const dir = resolve(cwd, SNAPSHOT_DIR);
  mkdirSync(dir, { recursive: true });
  const ts = snapshot.fetchedAt.replace(/[:.]/g, '-');
  const path = join(dir, `${snapshot.experiment.id}-${ts}.json`);
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`);
  return path;
}

export interface BuildSnapshotOptions extends SnapshotOptions {
  /** Save under `.<slug>/snapshots` (default true). */
  save?: boolean;
  cwd?: string;
}

/**
 * Reads cached results/exposures (no refresh; that's `assess --refresh`) and maps them.
 * Read-only against Flagsmith.
 */
export async function buildSnapshot(
  client: FlagsmithClient,
  experimentId: number,
  opts: BuildSnapshotOptions = {},
): Promise<{ snapshot: ExperimentSnapshot; path: string | null }> {
  const [experiment, results, exposures, metrics] = await Promise.all([
    client.getExperiment(experimentId),
    client.getResults(experimentId),
    client.getExposures(experimentId),
    client.listMetrics(),
  ]);
  const snapshot = mapSnapshot({ experiment, results, exposures, metrics }, opts);
  const path = opts.save === false ? null : saveSnapshot(snapshot, opts.cwd);
  return { snapshot, path };
}
