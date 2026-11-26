import { z } from 'zod';

// Written from real v2.294.0 responses (Nov 26; fixtures in test/fixtures/). All objects are loose
// (zod 4's name for .passthrough()): unknown fields are kept.

const flagValue = z.union([z.string(), z.number(), z.boolean()]).nullable();

export const multivariateOptionSchema = z
  .object({
    id: z.number(),
    key: z.string(),
    type: z.string(),
    string_value: z.string().nullable(),
    integer_value: z.number().nullable(),
    boolean_value: z.boolean().nullable(),
    default_percentage_allocation: z.number(),
  })
  .loose();

/** Feature as embedded in an experiment. */
export const experimentFeatureSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    type: z.string(),
    initial_value: flagValue,
    multivariate_options: z.array(multivariateOptionSchema),
  })
  .loose();

export const experimentStatusSchema = z.enum(['created', 'running', 'paused', 'completed']);

export const experimentMetricLinkSchema = z
  .object({
    id: z.number(),
    metric: z.number(),
    metric_name: z.string(),
    aggregation: z.string(),
    direction: z.string(),
    expected_direction: z.string(),
  })
  .loose();

/**
 * The experiment's real traffic split. The options' `default_percentage_allocation` stays 0 for
 * UI-created experiments; allocations live here (control = 100 − sum, for SRM).
 */
export const experimentRolloutSchema = z
  .object({
    enabled: z.boolean(),
    rollout_percentage: z.number(),
    multivariate_feature_state_values: z.array(
      z
        .object({ multivariate_feature_option: z.number(), percentage_allocation: z.number() })
        .loose(),
    ),
  })
  .loose();

export const experimentSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    feature: experimentFeatureSchema,
    hypothesis: z.string().nullable(),
    status: experimentStatusSchema,
    metrics: z.array(experimentMetricLinkSchema),
    created_at: z.string(),
    updated_at: z.string(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    experiment_rollout: experimentRolloutSchema.optional(),
  })
  .loose();

const page = <T extends z.ZodType>(item: T) =>
  z
    .object({
      count: z.number(),
      next: z.string().nullable(),
      previous: z.string().nullable(),
      results: z.array(item),
    })
    .loose();

export const experimentListSchema = page(experimentSchema).extend({
  status_counts: z.record(z.string(), z.number()).optional(),
});

export const metricSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    description: z.string(),
    aggregation: z.string(),
    direction: z.string(),
    definition: z.object({ event: z.string() }).loose(),
    experiments: z.array(
      z.object({ id: z.number(), name: z.string(), status: z.string() }).loose(),
    ),
  })
  .loose();
export const metricListSchema = page(metricSchema);

export const featureSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    type: z.string(),
    default_enabled: z.boolean(),
    initial_value: flagValue,
    multivariate_options: z.array(multivariateOptionSchema),
    is_archived: z.boolean(),
    project: z.number(),
  })
  .loose();
export const featureListSchema = page(featureSchema);

export const warehouseConnectionSchema = z
  .object({
    id: z.number(),
    warehouse_type: z.string(),
    status: z.string(),
    status_detail: z.string().nullable(),
    name: z.string(),
    total_events_received: z.number().optional(),
    last_event_received_at: z.string().nullable().optional(),
  })
  .loose();
export const warehouseConnectionListSchema = z.array(warehouseConnectionSchema);

// Results / exposures: confirmed against recorded fixtures (test/fixtures/<scenario>/, task 5).
// Variant maps are keyed by variant *key* (`control`, `Variant_1`, ...), never by value.
const counts = z.record(z.string(), z.number()); // variant key → identities
const timeseries = (point: z.ZodObject) =>
  z.object({ points: z.array(point.loose()), granularity: z.string() }).loose();
const exposuresTimeseries = timeseries(z.object({ bucket: z.string(), new_identities: counts }));
const conversionsTimeseries = timeseries(
  z.object({ bucket: z.string(), converted_identities: counts }),
);

/** Per variant: `n` = exposed identities, `sum` = metric total, `sum_squares` (occurrence: = sum). */
const variantStatsSchema = z
  .object({ n: z.number(), sum: z.number(), sum_squares: z.number() })
  .loose();
/** Per non-control variant vs control; `null` when not computed (e.g. too few conversions). */
const inferenceSchema = z
  .object({
    lift: z.number(), // relative: 0.73 = +73 %
    ci_low: z.number(),
    ci_high: z.number(),
    chance_to_win: z.number(), // 0..1
  })
  .loose();
export const metricResultSchema = z
  .object({
    metric_id: z.number(),
    variants: z.record(z.string(), variantStatsSchema),
    inference: z.record(z.string(), inferenceSchema.nullable()),
    conversions_timeseries: conversionsTimeseries.optional(),
  })
  .loose();
/**
 * `srm_p_value` is null in v2.294 for UI-created experiments: the server reads the env-default
 * allocation (0 %), not `experiment_rollout` (TODO in its source). SunSet computes SRM itself.
 */
export const resultsSummarySchema = z
  .object({
    srm_p_value: z.number().nullable(),
    metrics: z.array(metricResultSchema),
    exposures_timeseries: exposuresTimeseries.optional(),
  })
  .loose();

const computation = <T extends z.ZodType>(payload: T) =>
  z
    .object({
      as_of: z.string().nullable(),
      last_error_at: z.string().nullable(),
      refresh_requested_at: z.string().nullable(),
      payload: payload.nullable(),
      is_final: z.boolean(),
    })
    .loose();

/** Inner object of `results/` once computed. */
export const resultsComputationSchema = computation(resultsSummarySchema);
export const exposuresPayloadSchema = z
  .object({ timeseries: exposuresTimeseries, excluded_identities: z.number() })
  .loose();
export const exposuresComputationSchema = computation(exposuresPayloadSchema);

/** `{"results": null}` until computed. */
export const resultsResponseSchema = z
  .object({ results: resultsComputationSchema.nullable() })
  .loose();
/** `{"exposures": null}` until computed. */
export const exposuresResponseSchema = z
  .object({ exposures: exposuresComputationSchema.nullable() })
  .loose();

export type MultivariateOption = z.infer<typeof multivariateOptionSchema>;
export type ExperimentStatus = z.infer<typeof experimentStatusSchema>;
export type ExperimentMetricLink = z.infer<typeof experimentMetricLinkSchema>;
export type Experiment = z.infer<typeof experimentSchema>;
export type Metric = z.infer<typeof metricSchema>;
export type Feature = z.infer<typeof featureSchema>;
export type ResultsResponse = z.infer<typeof resultsResponseSchema>;
export type ExposuresResponse = z.infer<typeof exposuresResponseSchema>;
export type WarehouseConnection = z.infer<typeof warehouseConnectionSchema>;
export type ExperimentRollout = z.infer<typeof experimentRolloutSchema>;
export type ResultsComputation = z.infer<typeof resultsComputationSchema>;
export type ExposuresComputation = z.infer<typeof exposuresComputationSchema>;
export type ResultsSummary = z.infer<typeof resultsSummarySchema>;
export type MetricResult = z.infer<typeof metricResultSchema>;

export type VariantValue = string | number | boolean | null;

/** Key of the control variant in results (the flag's environment default / initial value). */
export const CONTROL_KEY = 'control';

/** Option value as the SDK returns it (string, integer or boolean column). */
export function optionValue(o: MultivariateOption): VariantValue {
  return o.string_value ?? o.integer_value ?? o.boolean_value;
}

/** Results use variant keys; code compares values. Map key → value, control included. */
export function variantMap(experiment: Pick<Experiment, 'feature'>): Record<string, VariantValue> {
  const map: Record<string, VariantValue> = { [CONTROL_KEY]: experiment.feature.initial_value };
  for (const o of experiment.feature.multivariate_options) map[o.key] = optionValue(o);
  return map;
}

// ── Flag state (`/api/__future__/environments/{env}/features/{id}/`, read live Nov 26) ─────────
/** `value` is always a string on the wire; `type` says how to read it. */
export const typedValueSchema = z
  .object({ type: z.enum(['string', 'integer', 'boolean']), value: z.string().nullable() })
  .loose();
export const variantWeightSchema = z.object({ id: z.number(), weight: z.number() }).loose();
const flagStateEntry = {
  enabled: z.boolean(),
  value: typedValueSchema,
  variants: z.array(variantWeightSchema),
};
export const flagStateSchema = z
  .object({
    environment_default: z.object(flagStateEntry).loose(),
    /** Includes the experiment's system-segment override while it runs (and after `complete`). */
    segment_overrides: z.array(
      z
        .object({
          segment: z.object({ id: z.number() }).loose(),
          priority: z.number().nullable(),
          ...flagStateEntry,
        })
        .loose(),
    ),
  })
  .loose();
export type TypedValue = z.infer<typeof typedValueSchema>;
export type FlagState = z.infer<typeof flagStateSchema>;
