import { z } from 'zod';
import type { ExperimentSnapshot, SnapshotMetric, SnapshotVariant } from '../snapshot/snapshot.js';
import type { ProjectConfig } from './config.js';
import {
  ciShowsBetter,
  isConsistent,
  lowerIsBetter,
  pBetter,
  pWorse,
  type Inference,
} from './direction.js';
import { chiSquaredGoodnessOfFit } from './stats.js';

/**
 * Verdict checks. Each is pure `(snapshot, config) => VerdictCheck`: no network, no clock, no randomness.
 * Missing or odd data never produces a `pass` that could lead to SHIP.
 */
export const verdictCheckStatusSchema = z.enum(['pass', 'warn', 'fail', 'skip']);
export const verdictCheckIdSchema = z.enum([
  'results-available',
  'srm',
  'quarantine',
  'sample-size',
  'primary-winner',
  'precision',
  'control-wins',
  'guardrails',
  'duration',
]);
export const verdictCheckSchema = z.object({
  id: verdictCheckIdSchema,
  title: z.string(),
  status: verdictCheckStatusSchema,
  /** What was measured, formatted for display ("p = 1.2e-11"). */
  measured: z.string(),
  /** The threshold it was compared against ("≥ 0.001"). */
  threshold: z.string(),
  reason: z.string(),
});
export type VerdictCheckStatus = z.infer<typeof verdictCheckStatusSchema>;
export type VerdictCheckId = z.infer<typeof verdictCheckIdSchema>;
export type VerdictCheck = z.infer<typeof verdictCheckSchema>;
export type VerdictCheckFn = (s: ExperimentSnapshot, c: ProjectConfig) => VerdictCheck;

// ---------- formatting (deterministic, 1 dp) ----------
export const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
export const signedPct = (x: number): string => `${x >= 0 ? '+' : ''}${pct(x)}`;
export const fmtP = (p: number): string =>
  p === 0 ? '0' : p < 0.001 ? p.toExponential(1) : p.toFixed(3);
export const fmtCi = (i: Inference): string => `[${signedPct(i.ciLow)}, ${signedPct(i.ciHigh)}]`;

// ---------- shared reads of the snapshot ----------
type MetricData = NonNullable<ExperimentSnapshot['results']>['perMetric'][string];

export function primaryMetricOf(s: ExperimentSnapshot): SnapshotMetric | undefined {
  return s.metrics.find((m) => m.role === 'primary');
}
export function metricData(s: ExperimentSnapshot, m: SnapshotMetric): MetricData | undefined {
  return s.results?.perMetric[String(m.id)];
}
export const controlOf = (s: ExperimentSnapshot): SnapshotVariant | undefined =>
  s.variants.find((v) => v.isControl);
export const treatmentsOf = (s: ExperimentSnapshot): SnapshotVariant[] =>
  s.variants.filter((v) => !v.isControl);

export interface Candidate {
  variant: SnapshotVariant;
  inference: Inference;
}

/**
 * Best treatment on the primary metric: highest chance to win among treatments with a
 * consistent inference (ties → variant order). With 2+ treatments this is a plain max, with no
 * multiple-comparison correction (README limitation).
 */
export function bestCandidate(s: ExperimentSnapshot): Candidate | null {
  const m = primaryMetricOf(s);
  const d = m && metricData(s, m);
  if (!m || !d) return null;
  let best: Candidate | null = null;
  for (const v of treatmentsOf(s)) {
    const i = d.inference[v.key];
    if (!i || !isConsistent(m, i)) continue;
    if (!best || pBetter(i) > pBetter(best.inference)) best = { variant: v, inference: i };
  }
  return best;
}

const mk = (
  id: VerdictCheckId,
  title: string,
  status: VerdictCheckStatus,
  measured: string,
  threshold: string,
  reason: string,
): VerdictCheck => ({ id, title, status, measured, threshold, reason });

/** Primary metric resolved and has results; other checks skip when this fails. */
function primaryReady(s: ExperimentSnapshot): { m: SnapshotMetric; d: MetricData } | null {
  const m = primaryMetricOf(s);
  const d = m && metricData(s, m);
  return m && d ? { m, d } : null;
}
const skipNoResults = (id: VerdictCheckId, title: string, threshold: string): VerdictCheck =>
  mk(id, title, 'skip', '–', threshold, 'no primary-metric results yet');

// ---------- 1. results-available ----------
export const resultsAvailable: VerdictCheckFn = (s) => {
  const t = 'Results available';
  const m = primaryMetricOf(s);
  if (!m)
    return mk(
      'results-available',
      t,
      'fail',
      'no primary metric',
      'primary metric with results',
      'no linked metric expected to increase/decrease; set primaryMetric in the config',
    );
  if (!s.results)
    return mk(
      'results-available',
      t,
      'fail',
      'none',
      'computed results',
      'results not computed yet',
    );
  if (!metricData(s, m))
    return mk(
      'results-available',
      t,
      'fail',
      `no data for ${m.name}`,
      'computed results',
      `results have no entry for the primary metric ${m.name}`,
    );
  return mk(
    'results-available',
    t,
    'pass',
    `as of ${s.results.asOf ?? 'unknown'}`,
    'computed results',
    `primary metric ${m.name} (${s.primaryRule === 'config' ? 'from config' : 'first goal metric'})`,
  );
};

// ---------- 2. srm ----------
export const SRM_LABEL = 'computed by SunSet; Flagsmith returned none';

/** Our χ² SRM on the primary metric's per-variant n vs planned allocations. Null → not testable. */
export function computeSrm(s: ExperimentSnapshot) {
  const r = primaryReady(s);
  if (!r || s.variants.some((v) => v.allocation === null)) return null;
  const observed = s.variants.map((v) => r.d.variants[v.key]?.n ?? 0);
  const shares = s.variants.map((v) => v.allocation!);
  const test = chiSquaredGoodnessOfFit(observed, shares);
  return test && { ...test, observed, shares };
}

export const srm: VerdictCheckFn = (s, c) => {
  const t = 'Sample ratio (SRM)';
  const threshold = `p ≥ ${fmtP(c.srmPValue)}`;
  if (!primaryReady(s)) return skipNoResults('srm', t, threshold);
  if (s.variants.some((v) => v.allocation === null))
    return mk('srm', t, 'skip', '–', threshold, 'planned traffic split unknown (no rollout)');
  const ours = computeSrm(s);
  const theirs = s.results!.srmPValue;
  if (!ours && theirs === null)
    return mk('srm', t, 'skip', '–', threshold, 'too few identities for a χ² test');
  const parts: string[] = [];
  if (ours)
    parts.push(`p = ${fmtP(ours.pValue)} (${theirs === null ? SRM_LABEL : 'computed by SunSet'})`);
  if (theirs !== null) parts.push(`p = ${fmtP(theirs)} (Flagsmith)`);
  // Conservative: the smaller p-value decides.
  const p = Math.min(ours?.pValue ?? 1, theirs ?? 1);
  const split = ours
    ? s.variants.map((v, k) => `${v.slug} ${ours.observed[k]}`).join(' vs ') +
      ` on a ${ours.shares.join('/')} split`
    : '';
  return p < c.srmPValue
    ? mk('srm', t, 'fail', parts.join('; '), threshold, `sample ratio mismatch: ${split}`)
    : mk(
        'srm',
        t,
        'pass',
        parts.join('; '),
        threshold,
        split ? `split matches plan: ${split}` : 'split matches plan',
      );
};

// ---------- 3. quarantine ----------
export const quarantine: VerdictCheckFn = (s, c) => {
  const t = 'Quarantined identities';
  const threshold = `≤ ${pct(c.maxQuarantinedShare)}`;
  if (!s.exposures) return mk('quarantine', t, 'skip', '–', threshold, 'no exposure data yet');
  const enrolled = s.exposures.total + s.exposures.quarantined;
  const share = enrolled > 0 ? s.exposures.quarantined / enrolled : 0;
  const measured = `${s.exposures.quarantined} of ${enrolled} (${pct(share)})`;
  return share > c.maxQuarantinedShare
    ? mk(
        'quarantine',
        t,
        'fail',
        measured,
        threshold,
        'too many identities saw more than one variant',
      )
    : mk('quarantine', t, 'pass', measured, threshold, 'identities saw a single variant');
};

// ---------- 4. sample-size ----------
export const sampleSize: VerdictCheckFn = (s, c) => {
  const t = 'Sample size';
  const r = primaryReady(s);
  const counts = r?.m.aggregation === 'occurrence';
  const threshold =
    `≥ ${c.minIdentitiesPerVariant} identities` +
    (counts ? `, ≥ ${c.minConversionsPerVariant} conversions` : '') +
    ' per variant';
  if (!r) return skipNoResults('sample-size', t, threshold);
  const short: string[] = [];
  let minN = Infinity;
  let minConv = Infinity;
  for (const v of s.variants) {
    const st = r.d.variants[v.key];
    const n = st?.n ?? 0;
    const conv = st?.sum ?? 0;
    minN = Math.min(minN, n);
    minConv = Math.min(minConv, conv);
    if (n < c.minIdentitiesPerVariant)
      short.push(`${v.slug} has ${n} identities (min ${c.minIdentitiesPerVariant})`);
    else if (counts && conv < c.minConversionsPerVariant)
      short.push(`${v.slug} has ${conv} conversions (min ${c.minConversionsPerVariant})`);
  }
  const measured = `min ${minN} identities` + (counts ? `, ${minConv} conversions` : '');
  return short.length
    ? mk('sample-size', t, 'fail', measured, threshold, `collecting data: ${short.join('; ')}`)
    : mk('sample-size', t, 'pass', measured, threshold, 'every variant has enough data');
};

// ---------- 5. primary-winner ----------
const direction = (m: SnapshotMetric) =>
  lowerIsBetter(m) ? 'lower is better' : 'higher is better';

export const primaryWinner: VerdictCheckFn = (s, c) => {
  const t = 'Primary winner';
  const threshold = `chance to win ≥ ${pct(c.shipProbability)} and CI excludes 0`;
  const r = primaryReady(s);
  if (!r) return skipNoResults('primary-winner', t, threshold);
  const odd = treatmentsOf(s).filter((v) => {
    const i = r.d.inference[v.key];
    return i && !isConsistent(r.m, i);
  });
  if (odd.length)
    return mk(
      'primary-winner',
      t,
      'fail',
      odd
        .map(
          (v) =>
            `${v.slug} ${pct(pBetter(r.d.inference[v.key]!))} vs CI ${fmtCi(r.d.inference[v.key]!)}`,
        )
        .join('; '),
      threshold,
      `chance to win and CI disagree on direction for ${odd.map((v) => v.slug).join(', ')} (${r.m.name}, ${direction(r.m)}); not trusting it`,
    );
  const best = bestCandidate(s);
  if (!best)
    return mk(
      'primary-winner',
      t,
      'fail',
      'no inference',
      threshold,
      'no treatment has inference yet',
    );
  const { variant: v, inference: i } = best;
  const measured = `${v.slug} ${pct(pBetter(i))}, lift ${signedPct(i.lift)} ${fmtCi(i)}`;
  if (pBetter(i) < c.shipProbability)
    return mk(
      'primary-winner',
      t,
      'fail',
      measured,
      threshold,
      `inconclusive: best is ${v.slug} at ${pct(pBetter(i))} chance to win (need ${pct(c.shipProbability)})`,
    );
  if (!ciShowsBetter(r.m, i))
    return mk(
      'primary-winner',
      t,
      'fail',
      measured,
      threshold,
      `${v.slug}'s 95% CI ${fmtCi(i)} includes no change`,
    );
  return mk(
    'primary-winner',
    t,
    'pass',
    measured,
    threshold,
    `${v.slug} beats control on ${r.m.name} (${direction(r.m)})`,
  );
};

// ---------- 5b. precision ----------
export const precision: VerdictCheckFn = (s, c) => {
  const t = 'Estimate precision';
  const threshold = `CI width ≤ ${(c.maxCiWidth * 100).toFixed(1)} pts`;
  if (!primaryReady(s)) return skipNoResults('precision', t, threshold);
  const best = bestCandidate(s);
  if (!best) return mk('precision', t, 'skip', '–', threshold, 'no treatment has inference yet');
  const w = best.inference.ciHigh - best.inference.ciLow;
  const measured = `${best.variant.slug} ${(w * 100).toFixed(1)} pts ${fmtCi(best.inference)}`;
  return w > c.maxCiWidth
    ? mk('precision', t, 'warn', measured, threshold, 'estimate is imprecise')
    : mk('precision', t, 'pass', measured, threshold, 'estimate is precise enough');
};

// ---------- 6. control-wins ----------
export const controlWins: VerdictCheckFn = (s, c) => {
  const t = 'Control wins';
  const threshold = `every treatment ≤ ${pct(c.controlWinsProbability)}`;
  const r = primaryReady(s);
  if (!r) return skipNoResults('control-wins', t, threshold);
  const ts = treatmentsOf(s);
  if (!ts.length) return mk('control-wins', t, 'skip', '–', threshold, 'no treatments');
  const parts: string[] = [];
  let ok = true;
  let why = '';
  for (const v of ts) {
    const i = r.d.inference[v.key];
    if (!i) {
      parts.push(`${v.slug} –`);
      ok = false;
      why ||= `${v.slug} has no inference yet`;
      continue;
    }
    parts.push(`${v.slug} ${pct(pBetter(i))}`);
    if (!isConsistent(r.m, i)) {
      ok = false;
      why ||= `${v.slug}: chance to win and CI disagree on direction`;
    } else if (pBetter(i) > c.controlWinsProbability) {
      ok = false;
      why ||= `${v.slug} may still beat control`;
    }
  }
  return ok
    ? mk(
        'control-wins',
        t,
        'pass',
        parts.join(', '),
        threshold,
        `no treatment beats control on ${r.m.name}`,
      )
    : mk('control-wins', t, 'fail', parts.join(', '), threshold, why);
};

// ---------- 7. guardrails ----------
export interface GuardrailFinding {
  metric: SnapshotMetric;
  status: Exclude<VerdictCheckStatus, 'skip'>;
  /** P(candidate worse than control); null without inference. */
  pWorse: number | null;
  reason: string;
}

/** Guardrail metrics evaluated for the best primary candidate. Null when there's no candidate. */
export function guardrailFindings(
  s: ExperimentSnapshot,
  c: ProjectConfig,
): GuardrailFinding[] | null {
  const best = bestCandidate(s);
  if (!best) return null;
  return s.metrics
    .filter((m) => m.role === 'guardrail')
    .map((m): GuardrailFinding => {
      const i = metricData(s, m)?.inference[best.variant.key] ?? null;
      if (!i)
        return {
          metric: m,
          status: c.requireGuardrailData ? 'fail' : 'warn',
          pWorse: null,
          reason: 'not enough data to evaluate',
        };
      if (!isConsistent(m, i))
        return {
          metric: m,
          status: 'fail',
          pWorse: pWorse(i),
          reason: 'chance to win and CI disagree on direction',
        };
      const w = pWorse(i);
      if (w >= c.guardrailBreachProbability)
        return { metric: m, status: 'fail', pWorse: w, reason: `${pct(w)} likely worse` };
      if (w >= c.guardrailWarnProbability)
        return { metric: m, status: 'warn', pWorse: w, reason: `${pct(w)} likely worse` };
      return { metric: m, status: 'pass', pWorse: w, reason: 'no sign of harm' };
    });
}

const RANK = { pass: 0, warn: 1, fail: 2 } as const;

export const guardrails: VerdictCheckFn = (s, c) => {
  const t = 'Guardrails';
  const threshold = `P(worse) < ${pct(c.guardrailWarnProbability)} (fail ≥ ${pct(c.guardrailBreachProbability)})`;
  if (!primaryReady(s)) return skipNoResults('guardrails', t, threshold);
  const f = guardrailFindings(s, c);
  if (!f) return mk('guardrails', t, 'skip', '–', threshold, 'no candidate treatment yet');
  if (!f.length)
    return mk('guardrails', t, 'skip', 'none linked', threshold, 'no guardrail metrics linked');
  const worst = f.reduce((a, g) => (RANK[g.status] > RANK[a.status] ? g : a));
  const who = bestCandidate(s)!.variant.slug;
  const measured = f
    .map((g) => `${g.metric.name} ${g.pWorse === null ? '–' : pct(g.pWorse)}`)
    .join(', ');
  const reason =
    worst.status === 'pass'
      ? `${who}: no guardrail shows harm`
      : `${who}: ` +
        f
          .filter((g) => g.status !== 'pass')
          .map((g) => `${g.metric.name} ${g.reason}`)
          .join('; ');
  return mk('guardrails', t, worst.status, measured, threshold, reason);
};

// ---------- 8. duration ----------
export const duration: VerdictCheckFn = (s, c) => {
  const t = 'Duration';
  const threshold = `${c.minDays}–${c.maxDays} days`;
  const d = s.experiment.ageDays;
  const measured = `${d} day${d === 1 ? '' : 's'}`;
  if (d < c.minDays)
    return mk(
      'duration',
      t,
      'warn',
      measured,
      threshold,
      `short runtime (${d} of ${c.minDays} days)`,
    );
  if (d >= c.maxDays)
    return mk('duration', t, 'warn', measured, threshold, `reached maxDays (${c.maxDays})`);
  return mk('duration', t, 'pass', measured, threshold, 'runtime within range');
};

/** All checks in display order. */
export const CHECKS: readonly VerdictCheckFn[] = [
  resultsAvailable,
  srm,
  quarantine,
  sampleSize,
  primaryWinner,
  precision,
  controlWins,
  guardrails,
  duration,
];

export const runChecks = (s: ExperimentSnapshot, c: ProjectConfig): VerdictCheck[] =>
  CHECKS.map((f) => f(s, c));
