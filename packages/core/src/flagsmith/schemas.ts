import { z } from 'zod';

// Written from real v2.294.0 responses (Nov 26). All objects are loose (zod 4's name for
// .passthrough()): unknown fields are kept. Results/exposures inner shapes are filled in from
// recorded fixtures in task 5; until then they stay `unknown`.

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

// Provisional (from the v2.294 source dataclasses, A3): confirmed against fixtures in task 5.
const variantStatsSchema = z.object({ n: z.number(), sum: z.number() }).loose();
const inferenceSchema = z
  .object({
    lift: z.number(),
    ci_low: z.number(),
    ci_high: z.number(),
    chance_to_win: z.number(),
  })
  .loose();
export const metricResultSchema = z
  .object({
    metric_id: z.number(),
    variants: z.record(z.string(), variantStatsSchema),
    inference: z.record(z.string(), inferenceSchema.nullable()),
  })
  .loose();
export const resultsSummarySchema = z
  .object({ srm_p_value: z.number().nullable(), metrics: z.array(metricResultSchema) })
  .loose();
/** Inner object of `results/` once computed: `{as_of, payload: ResultsSummary, is_final, ...}`. */
export const resultsComputationSchema = z
  .object({ as_of: z.string().nullable().optional(), payload: resultsSummarySchema.nullable() })
  .loose();

/** `{"results": null}` until computed. */
export const resultsResponseSchema = z.object({ results: z.unknown().nullable() }).loose();
/** `{"exposures": null}` until computed. */
export const exposuresResponseSchema = z.object({ exposures: z.unknown().nullable() }).loose();

export type MultivariateOption = z.infer<typeof multivariateOptionSchema>;
export type ExperimentStatus = z.infer<typeof experimentStatusSchema>;
export type ExperimentMetricLink = z.infer<typeof experimentMetricLinkSchema>;
export type Experiment = z.infer<typeof experimentSchema>;
export type Metric = z.infer<typeof metricSchema>;
export type Feature = z.infer<typeof featureSchema>;
export type ResultsResponse = z.infer<typeof resultsResponseSchema>;
export type ExposuresResponse = z.infer<typeof exposuresResponseSchema>;
export type WarehouseConnection = z.infer<typeof warehouseConnectionSchema>;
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
