import { createHash } from 'node:crypto';
import { z } from 'zod';
import { experimentSnapshotSchema, type ExperimentSnapshot } from '../snapshot/snapshot.js';
import {
  bestCandidate,
  verdictCheckSchema,
  controlOf,
  guardrailFindings,
  pct,
  primaryMetricOf,
  runChecks,
  signedPct,
  treatmentsOf,
  fmtCi,
  type VerdictCheck,
  type VerdictCheckId,
} from './checks.js';
import type { ProjectConfig } from './config.js';
import { pBetter } from './direction.js';

export const verdictKindSchema = z.enum(['SHIP', 'KEEP_CONTROL', 'KEEP_RUNNING', 'INVESTIGATE']);
const variantRef = z.object({
  key: z.string(),
  value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
});
export const verdictSchema = z.object({
  kind: verdictKindSchema,
  /** SHIP → the winning treatment; KEEP_CONTROL → control. */
  winner: variantRef.optional(),
  /** Variants whose code goes away (empty unless SHIP / KEEP_CONTROL). */
  losers: z.array(variantRef),
  primaryMetric: z.object({ name: z.string(), rule: z.enum(['config', 'first-goal']) }).nullable(),
  /** Precedence row that decided (1–5, see `decide`). */
  rule: z.number().int(),
  checks: z.array(verdictCheckSchema),
  headline: z.string(),
  snapshotHash: z.string(),
});
/** `assess --json` / MCP output. */
export const assessmentSchema = z.object({
  verdict: verdictSchema,
  snapshot: experimentSnapshotSchema,
});
export type VerdictKind = z.infer<typeof verdictKindSchema>;
export type Verdict = z.infer<typeof verdictSchema>;
export type Assessment = z.infer<typeof assessmentSchema>;

// ---------- hash ----------
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  return v;
}

/** sha256 of the snapshot with sorted keys and without `fetchedAt` (same data → same hash). */
export function snapshotHash(s: ExperimentSnapshot): string {
  const { fetchedAt: _ignored, ...rest } = s;
  return createHash('sha256')
    .update(JSON.stringify(canonical(rest)))
    .digest('hex');
}

// ---------- precedence ----------
/**
 * | # | Verdict      | When                                                                    |
 * | 1 | INVESTIGATE  | srm or quarantine fail; or the winner (primary-winner pass) breaks a guardrail |
 * | 2 | KEEP_RUNNING | no results, sample size fails, or inconclusive and age < maxDays         |
 * | 3 | SHIP         | primary-winner passes, no guardrail fail                                 |
 * | 4 | KEEP_CONTROL | control-wins passes, or age ≥ maxDays and still inconclusive             |
 * | 5 | KEEP_RUNNING | anything else (defensive fallback; unreachable with the rows above)      |
 * "Inconclusive" = neither primary-winner nor control-wins passes: otherwise row 2 would shadow
 * the control-wins half of row 4 before maxDays.
 */
function decide(
  st: Record<VerdictCheckId, VerdictCheck['status']>,
  age: number,
  c: ProjectConfig,
): {
  kind: VerdictKind;
  rule: number;
} {
  const winner = st['primary-winner'] === 'pass';
  const controlWins = st['control-wins'] === 'pass';
  const inconclusive = !winner && !controlWins;
  if (st.srm === 'fail' || st.quarantine === 'fail' || (winner && st.guardrails === 'fail'))
    return { kind: 'INVESTIGATE', rule: 1 };
  if (
    st['results-available'] === 'fail' ||
    st['sample-size'] === 'fail' ||
    (inconclusive && age < c.maxDays)
  )
    return { kind: 'KEEP_RUNNING', rule: 2 };
  if (winner) return { kind: 'SHIP', rule: 3 };
  if (controlWins || age >= c.maxDays) return { kind: 'KEEP_CONTROL', rule: 4 };
  return { kind: 'KEEP_RUNNING', rule: 5 };
}

// ---------- headline ----------
function headline(
  kind: VerdictKind,
  s: ExperimentSnapshot,
  c: ProjectConfig,
  by: Record<VerdictCheckId, VerdictCheck>,
): string {
  const metric = primaryMetricOf(s)?.name ?? 'the primary metric';
  const firstFail = (ids: VerdictCheckId[]) =>
    ids.map((id) => by[id]).find((k) => k.status === 'fail');
  switch (kind) {
    case 'INVESTIGATE': {
      const f = firstFail(['srm', 'quarantine', 'guardrails'])!;
      return f.id === 'guardrails'
        ? `Investigate: ${bestCandidate(s)!.variant.slug} wins on ${metric} but breaks a guardrail (${f.reason.replace(/^[^:]+: /, '')})`
        : `Investigate: ${f.reason} (${f.measured})`;
    }
    case 'KEEP_RUNNING': {
      const f = firstFail(['results-available', 'sample-size', 'primary-winner']);
      return `Keep running: ${f?.reason ?? 'inconclusive'}`;
    }
    case 'SHIP': {
      const { variant: v, inference: i } = bestCandidate(s)!;
      const notes: string[] = [];
      const g = guardrailFindings(s, c) ?? [];
      const bad = g.filter((x) => x.status !== 'pass');
      if (!bad.length) notes.push(g.length ? 'guardrails OK' : 'no guardrails linked');
      for (const x of bad)
        notes.push(
          x.pWorse === null
            ? `guardrail ${x.metric.name} unverified (not enough data)`
            : `guardrail ${x.metric.name} ${x.reason}`,
        );
      if (by.precision.status === 'warn') notes.push(`estimate is imprecise (95% CI ${fmtCi(i)})`);
      if (by.duration.status === 'warn') notes.push(by.duration.reason);
      return `${v.slug} beats control on ${metric}: ${signedPct(i.lift)} lift, ${pct(pBetter(i))} chance to win, ${notes.join(', ')}`;
    }
    case 'KEEP_CONTROL':
      return by['control-wins'].status === 'pass'
        ? `Keep control: no treatment beats control on ${metric} (${by['control-wins'].measured})`
        : `Keep control: still inconclusive after ${s.experiment.ageDays} days (simplest code wins)`;
  }
}

// ---------- entry point ----------
/** Pure and deterministic: same snapshot + config → same verdict and hash. */
export function assess(s: ExperimentSnapshot, c: ProjectConfig): Verdict {
  const checks = runChecks(s, c);
  const by = Object.fromEntries(checks.map((k) => [k.id, k])) as Record<
    VerdictCheckId,
    VerdictCheck
  >;
  const st = Object.fromEntries(checks.map((k) => [k.id, k.status])) as Record<
    VerdictCheckId,
    VerdictCheck['status']
  >;
  const { kind, rule } = decide(st, s.experiment.ageDays, c);
  const ref = (v: { key: string; value: string | number | boolean | null }) => ({
    key: v.key,
    value: v.value,
  });
  const control = controlOf(s);
  let winner: Verdict['winner'];
  let losers: Verdict['losers'] = [];
  if (kind === 'SHIP') {
    const w = bestCandidate(s)!.variant;
    winner = ref(w);
    losers = s.variants.filter((v) => v.key !== w.key).map(ref);
  } else if (kind === 'KEEP_CONTROL' && control) {
    winner = ref(control);
    losers = treatmentsOf(s).map(ref);
  }
  const pm = primaryMetricOf(s);
  return {
    kind,
    ...(winner && { winner }),
    losers,
    primaryMetric: pm && s.primaryRule !== 'none' ? { name: pm.name, rule: s.primaryRule } : null,
    rule,
    checks,
    headline: headline(kind, s, c, by),
    snapshotHash: snapshotHash(s),
  };
}

// ---------- display ----------
/**
 * A failed check that didn't decide anything and would read oddly as ✗: `control-wins` under SHIP
 * (a treatment won) and `primary-winner` under KEEP_CONTROL when control won. Returns the note to
 * show instead ("not applicable (a treatment wins)"), else null. Display only: the verdict keeps
 * the real status.
 */
export function notApplicableNote(
  check: VerdictCheck,
  v: Pick<Verdict, 'kind' | 'checks'>,
): string | null {
  if (check.status !== 'fail') return null;
  if (v.kind === 'SHIP' && check.id === 'control-wins') return 'not applicable (a treatment wins)';
  const controlWon = v.checks.some((k) => k.id === 'control-wins' && k.status === 'pass');
  if (v.kind === 'KEEP_CONTROL' && check.id === 'primary-winner' && controlWon)
    return 'not applicable (control wins)';
  return null;
}

// ---------- exit codes ----------
/**
 * Process exit codes for `assess` (documented in the README). 1 is reserved for errors, so a
 * script can tell "can't decide yet" (2) and "data looks wrong" (3) from a failure.
 */
export const EXIT_CODES: Readonly<Record<VerdictKind, number>> = {
  SHIP: 0,
  KEEP_CONTROL: 0,
  KEEP_RUNNING: 2,
  INVESTIGATE: 3,
};
export const EXIT_ERROR = 1;
export const exitCodeFor = (kind: VerdictKind): number => EXIT_CODES[kind];
