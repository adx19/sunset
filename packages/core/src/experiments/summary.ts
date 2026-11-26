import {
  CONTROL_KEY,
  resultsComputationSchema,
  variantMap,
  type Experiment,
  type ExperimentMetricLink,
  type ResultsResponse,
  type ResultsSummary,
  type VariantValue,
} from '../flagsmith/schemas.js';

const AUTO_KEY = /^Variant_\d+$/;
const DIGITS: Record<string, string> = {
  '0': 'zero',
  '1': 'one',
  '2': 'two',
  '3': 'three',
  '4': 'four',
  '5': 'five',
  '6': 'six',
  '7': 'seven',
  '8': 'eight',
  '9': 'nine',
};

/** First two words of a value as a slug: "Buy now - free shipping" → buy_now, "1-click buy" → one_click. */
export function slugFromValue(value: VariantValue): string | null {
  if (value === null) return null;
  const words =
    String(value)
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? [];
  const slug = words
    .slice(0, 2)
    .map((w) => DIGITS[w] ?? w)
    .join('_');
  return slug || null;
}

export interface VariantName {
  key: string;
  value: VariantValue;
  /** Readable name: the key, or a slug derived from the value when the key is auto-generated. */
  slug: string;
  /** What to show: `buy_now (Variant_1)` for auto keys, else the key. */
  display: string;
}

/**
 * Display-name rule (prompts/PHASE-1 §4): use the key unless it matches `Variant_\d+`; then derive a
 * slug from the value. Falls back to the key if the slug is empty or collides with another variant.
 */
export function variantNames(experiment: Pick<Experiment, 'feature'>): Record<string, VariantName> {
  const map = variantMap(experiment);
  const out: Record<string, VariantName> = {};
  const used = new Set(Object.keys(map).filter((k) => !AUTO_KEY.test(k)));
  for (const [key, value] of Object.entries(map)) {
    let slug = key;
    if (AUTO_KEY.test(key)) {
      const s = slugFromValue(value);
      if (s && !used.has(s)) slug = s;
      used.add(slug);
    }
    out[key] = { key, value, slug, display: slug === key ? key : `${slug} (${key})` };
  }
  return out;
}

/** Accepts either the slug or the key (approval gate, CLI args). */
export function resolveVariant(
  experiment: Pick<Experiment, 'feature'>,
  input: string,
): VariantName | undefined {
  const names = Object.values(variantNames(experiment));
  return names.find((n) => n.key === input) ?? names.find((n) => n.slug === input);
}

/**
 * Primary metric: the first link expected to increase/decrease (guardrails use not_*). Provisional
 * until task 5 shows how Flagsmith marks it.
 */
export function primaryMetric(
  experiment: Pick<Experiment, 'metrics'>,
): ExperimentMetricLink | undefined {
  const isGoal = (m: ExperimentMetricLink) => !m.expected_direction.startsWith('not_');
  return experiment.metrics.find(isGoal) ?? experiment.metrics[0];
}

/** Results payload, or null if not computed yet (or the shape is unknown). */
export function resultsPayload(res: ResultsResponse | null | undefined): ResultsSummary | null {
  if (!res?.results) return null;
  const parsed = resultsComputationSchema.safeParse(res.results);
  return parsed.success ? parsed.data.payload : null;
}

export interface TopVariant {
  key: string;
  display: string;
  chanceToWin: number;
  lift: number;
}

export interface ResultsGlance {
  enrolled: number | null;
  top: TopVariant | null;
  srmPValue: number | null;
}

/** Enrolled identities + best treatment on the primary metric (by chance to win). */
export function glanceResults(
  experiment: Pick<Experiment, 'feature' | 'metrics'>,
  res: ResultsResponse | null | undefined,
): ResultsGlance {
  const payload = resultsPayload(res);
  if (!payload) return { enrolled: null, top: null, srmPValue: null };
  const primary = primaryMetric(experiment);
  const result = payload.metrics.find((m) => m.metric_id === primary?.metric) ?? payload.metrics[0];
  if (!result) return { enrolled: null, top: null, srmPValue: payload.srm_p_value };
  const enrolled = Object.values(result.variants).reduce((a, v) => a + v.n, 0);
  const names = variantNames(experiment);
  let top: TopVariant | null = null;
  for (const [key, inf] of Object.entries(result.inference)) {
    if (key === CONTROL_KEY || !inf) continue;
    if (!top || inf.chance_to_win > top.chanceToWin)
      top = {
        key,
        display: names[key]?.display ?? key,
        chanceToWin: inf.chance_to_win,
        lift: inf.lift,
      };
  }
  return { enrolled, top, srmPValue: payload.srm_p_value };
}

/** Whole days since start (or creation), up to end or now. */
export function ageDays(
  experiment: Pick<Experiment, 'started_at' | 'created_at' | 'ended_at'>,
  now: Date = new Date(),
): number {
  const from = Date.parse(experiment.started_at ?? experiment.created_at);
  const to = experiment.ended_at ? Date.parse(experiment.ended_at) : now.getTime();
  return Math.max(0, Math.floor((to - from) / 86_400_000));
}
