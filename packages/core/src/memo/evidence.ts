import type { ExperimentSnapshot } from '../snapshot/snapshot.js';
import type { ProjectConfig } from '../verdict/config.js';
import {
  bestCandidate,
  controlOf,
  guardrailFindings,
  metricData,
  pct,
  primaryMetricOf,
  signedPct,
} from '../verdict/checks.js';
import { lowerIsBetter } from '../verdict/direction.js';
import { notApplicableNote, type Verdict } from '../verdict/verdict.js';
import { closeOutline } from '../plan/steps.js';

/**
 * Everything the memo says with a number, already formatted by code. The LLM gets this as JSON
 * and may only reuse its numbers (the validator extracts the allowed set from the same JSON).
 */
export interface MemoEvidence {
  experiment: {
    name: string;
    flag: string;
    hypothesis: string | null;
    status: string;
    ageDays: number;
  };
  verdict: {
    kind: Verdict['kind'];
    /** "SHIP buy_now (Variant_1)", "KEEP CONTROL", … */
    label: string;
    /** Exact words the recommendation must use ("ship buy_now"). */
    phrase: string;
    headline: string;
    winner: string | null;
    losers: string[];
    snapshot: string;
  };
  primaryMetric: { name: string; aggregation: string; goal: string; chosenBy: string } | null;
  /** One row per variant (strings as printed). */
  scorecard: Record<string, string>[];
  guardrails: { judgedFor: string | null; rows: Record<string, string>[] };
  checks: { check: string; status: string; measured: string; need: string; note: string }[];
  /** Plain-English warnings the memo must state (from warn/fail checks + simulated traffic). */
  caveats: string[];
  trafficSimulated: boolean;
  nextSteps: string[];
}

const goal = (m: { direction: string; expectedDirection: string }) =>
  lowerIsBetter(m) ? 'lower is better' : 'higher is better';
const fmtMean = (x: number) => x.toFixed(1);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function verdictLabel(v: Verdict, s: ExperimentSnapshot): string {
  const w = v.winner && s.variants.find((x) => x.key === v.winner!.key);
  return v.kind === 'SHIP' && w ? `SHIP ${w.display}` : v.kind.replace('_', ' ');
}

export function verdictPhrase(v: Verdict, s: ExperimentSnapshot): string {
  const w = v.winner && s.variants.find((x) => x.key === v.winner!.key);
  return {
    SHIP: `ship ${w?.slug ?? ''}`.trim(),
    KEEP_CONTROL: 'keep control',
    KEEP_RUNNING: 'keep running',
    INVESTIGATE: 'investigate',
  }[v.kind];
}

/** Warn checks (plus failed ones unless SHIP; not-applicable ones skipped) in plain English. */
function caveats(s: ExperimentSnapshot, v: Verdict, c: ProjectConfig): string[] {
  const out: string[] = [];
  const best = bestCandidate(s);
  for (const k of v.checks) {
    if (notApplicableNote(k, v)) continue;
    if (k.status === 'warn') {
      if (k.id === 'precision' && best) {
        const i = best.inference;
        out.push(
          `Wide 95% CI: ${best.variant.slug}'s true lift could be anywhere from ${signedPct(i.ciLow)} to ${signedPct(i.ciHigh)} (estimate is imprecise)`,
        );
      } else if (k.id === 'duration') out.push(`${cap(k.reason)}: results may still move`);
      else if (k.id === 'guardrails') {
        for (const g of guardrailFindings(s, c) ?? [])
          if (g.status === 'warn')
            out.push(
              g.pWorse === null
                ? `Guardrail ${g.metric.name} is unverified: not enough data to evaluate`
                : `Guardrail ${g.metric.name}: ${g.reason}`,
            );
      } else out.push(`${k.title}: ${k.reason} (${k.measured})`);
    } else if (k.status === 'fail' && v.kind !== 'SHIP')
      out.push(`${k.title} failed: ${k.reason} (${k.measured})`);
  }
  if (c.simulatedTraffic) out.push('The traffic is simulated (demo data), not real users');
  return out;
}

export function buildEvidence(s: ExperimentSnapshot, v: Verdict, c: ProjectConfig): MemoEvidence {
  const pm = primaryMetricOf(s);
  const d = pm && metricData(s, pm);
  const rate = pm?.aggregation === 'occurrence';
  const best = bestCandidate(s);
  const name = (k: string) => s.variants.find((x) => x.key === k)?.display ?? k;

  const scorecard = !pm
    ? []
    : s.variants.map((x) => {
        const st = d?.variants[x.key];
        const i = d?.inference[x.key];
        const row: Record<string, string> = {
          variant: x.display + (x.isControl && x.display !== 'control' ? ' (control)' : ''),
          identities: String(st?.n ?? s.exposures?.perVariant[x.key] ?? 0),
        };
        row[rate ? 'conversions' : 'sum'] = st ? (rate ? String(st.sum) : fmtMean(st.sum)) : '–';
        row[rate ? 'rate' : 'mean'] = st ? (rate ? pct(st.mean) : fmtMean(st.mean)) : '–';
        row.lift = x.isControl ? '' : i ? signedPct(i.lift) : '–';
        row.ci95 = x.isControl ? '' : i ? `${signedPct(i.ciLow)} to ${signedPct(i.ciHigh)}` : '–';
        row.chanceToWin = x.isControl ? '' : i ? pct(i.chanceToWin) : 'not enough data';
        return row;
      });

  const control = controlOf(s);
  const findings = guardrailFindings(s, c) ?? [];
  const cell = (m: (typeof findings)[number]['metric'], key: string | undefined) => {
    const st = key ? metricData(s, m)?.variants[key] : undefined;
    if (!st) return '–';
    return m.aggregation === 'occurrence' ? `${pct(st.mean)} (${st.sum})` : fmtMean(st.mean);
  };
  const guardrails = {
    judgedFor: best ? best.variant.display : null,
    rows: findings.map((f) => ({
      guardrail: f.metric.name,
      goal: goal(f.metric),
      control: cell(f.metric, control?.key),
      candidate: cell(f.metric, best?.variant.key),
      pWorse: f.pWorse === null ? '–' : pct(f.pWorse),
      status: f.status,
      note: f.reason,
    })),
  };

  return {
    experiment: {
      name: s.experiment.name,
      flag: s.experiment.featureName,
      hypothesis: s.experiment.hypothesis,
      status: s.experiment.status,
      ageDays: s.experiment.ageDays,
    },
    verdict: {
      kind: v.kind,
      label: verdictLabel(v, s),
      phrase: verdictPhrase(v, s),
      headline: v.headline,
      winner: v.winner ? name(v.winner.key) : null,
      losers: v.losers.map((l) => name(l.key)),
      snapshot: v.snapshotHash.slice(0, 12),
    },
    primaryMetric:
      pm && v.primaryMetric
        ? {
            name: pm.name,
            aggregation: pm.aggregation,
            goal: goal(pm),
            chosenBy:
              v.primaryMetric.rule === 'config'
                ? 'project config'
                : 'first linked metric with an increase/decrease goal',
          }
        : null,
    scorecard,
    guardrails,
    checks: v.checks.map((k) => {
      const na = notApplicableNote(k, v);
      return na
        ? { check: k.title, status: 'n/a', measured: '–', need: k.threshold, note: na }
        : {
            check: k.title,
            status: k.status,
            measured: k.measured,
            need: k.threshold,
            note: k.reason,
          };
    }),
    caveats: caveats(s, v, c),
    trafficSimulated: c.simulatedTraffic,
    nextSteps: closeOutline(s, v),
  };
}
