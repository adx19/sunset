import { z } from 'zod';
import { BRAND } from '../brand.js';
import type { ExperimentSnapshot, SnapshotVariant } from '../snapshot/snapshot.js';
import type { VariantValue } from '../flagsmith/schemas.js';
import type { Verdict } from '../verdict/verdict.js';

/**
 * The steps of `close`, in order. Single source of truth: the plan stores them, `ship` executes the
 * `request`s, and `closeOutline` (the `assess` preview, the memo's "What happens next") is built
 * from their `short` phrases. Order is forced by Flagsmith v2.294 (PLAN §4): rollout is rejected
 * after complete, and complete leaves the experiment's segment override live.
 */
export const stepStageSchema = z.enum(['approve', 'flagsmith', 'verify', 'code', 'pr']);
export const apiRequestSchema = z.object({
  method: z.enum(['GET', 'POST', 'PATCH']),
  /** Absolute URL path, e.g. `/api/v1/environments/<key>/experiments/2/rollout/`. */
  path: z.string(),
  body: z.unknown().optional(),
});
export const planStepSchema = z.object({
  n: z.number().int(),
  stage: stepStageSchema,
  /** Phase that implements it (4 = codemod / PR, not yet built). */
  phase: z.number().int(),
  /** Lower-case phrase used in the outline ("complete the experiment"). */
  short: z.string(),
  description: z.string(),
  request: apiRequestSchema.nullable(),
  expectedEffect: z.string(),
  /** Reason a step is skipped; currently always null (an already completed experiment gets no plan). */
  skip: z.string().nullable(),
});
export type StepStage = z.infer<typeof stepStageSchema>;
export type ApiRequest = z.infer<typeof apiRequestSchema>;
export type PlanStep = z.infer<typeof planStepSchema>;

/** Absolute paths of the write endpoints (from the client: `planPaths`). */
export interface PlanPaths {
  rollout: string;
  complete: string;
  flag: string;
}

/** Used when only the wording matters (the `assess` preview). */
export const PLACEHOLDER_PATHS: PlanPaths = {
  rollout: '/api/v1/environments/{env}/experiments/{id}/rollout/',
  complete: '/api/v1/environments/{env}/experiments/{id}/complete/',
  flag: '/api/__future__/environments/{env}/features/{feature}/',
};

/** Identities checked after the flag change: random ones + up to this many simulated ones. */
export const VERIFY_RANDOM = 50;
export const VERIFY_KNOWN_MAX = 50;

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

/**
 * The experiment is already completed: `rollout` is rejected after `complete`, and the public flag
 * API can't touch the experiment's system-segment override. So close makes no plan and changes
 * nothing; the CLI shows the current state and the manual fix (`completedReport`).
 */
export class AlreadyCompletedError extends PlanError {
  constructor(readonly experimentName: string) {
    super(
      `experiment "${experimentName}" is already completed: its segment override can't be changed through the API, so ${BRAND.cli} close changes nothing`,
    );
    this.name = 'AlreadyCompletedError';
  }
}

/** `{type, value}` as Flagsmith's write endpoints want it (`value` is always a string). */
export function typedValue(v: VariantValue): {
  type: 'string' | 'integer' | 'boolean';
  value: string;
} {
  if (typeof v === 'boolean') return { type: 'boolean', value: String(v) };
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new PlanError(`flag value ${v} is not an integer`);
    return { type: 'integer', value: String(v) };
  }
  if (v === null) throw new PlanError('control has no value (feature initial_value is null)');
  return { type: 'string', value: v };
}

export const fmtValue = (v: VariantValue): string => (typeof v === 'string' ? `"${v}"` : String(v));

const displayOf = (s: ExperimentSnapshot, key: string) =>
  s.variants.find((x) => x.key === key)?.display ?? key;

/** Treatments (flag options) with the weight each gets once the winner ships: winner 100, rest 0. */
function weights(s: ExperimentSnapshot, winner: SnapshotVariant) {
  const treatments = s.variants.filter((v) => !v.isControl && v.optionId !== null);
  return treatments.map((t) => ({ id: t.optionId!, weight: t.key === winner.key ? 100 : 0 }));
}

/** PATCH `experiments/{id}/rollout/` (no `audience`: keeps the experiment's own). */
export function rolloutBody(s: ExperimentSnapshot, winner: SnapshotVariant) {
  const control = s.variants.find((v) => v.isControl);
  if (!control) throw new PlanError('experiment has no control variant');
  return {
    enabled: true,
    rollout_percentage: 100,
    feature_state_value: typedValue(control.value),
    multivariate_feature_state_values: weights(s, winner).map((w) => ({
      multivariate_feature_option: w.id,
      percentage_allocation: w.weight,
    })),
  };
}

/** PATCH (never PUT) the flag: every option exactly once, total ≤ 100. */
export function flagBody(s: ExperimentSnapshot, winner: SnapshotVariant) {
  return { environment_default: { enabled: true, variants: weights(s, winner) } };
}

/**
 * Steps for SHIP / KEEP_CONTROL; [] for KEEP_RUNNING / INVESTIGATE (memo only). An already completed
 * experiment → AlreadyCompletedError (no rescue: its override can't be changed through the API).
 */
export function closeSteps(
  s: ExperimentSnapshot,
  v: Verdict,
  paths: PlanPaths = PLACEHOLDER_PATHS,
): PlanStep[] {
  if (v.kind !== 'SHIP' && v.kind !== 'KEEP_CONTROL') return [];
  if (!v.winner) throw new PlanError(`${v.kind} verdict without a winner`);
  const winner = s.variants.find((x) => x.key === v.winner!.key);
  if (!winner) throw new PlanError(`winner ${v.winner.key} is not a variant of the experiment`);
  const flag = s.experiment.featureName;
  const w = winner.display;
  const val = fmtValue(winner.value);
  const losers = v.losers.map((l) => displayOf(s, l.key)).join(', ');
  if (s.experiment.status === 'completed') throw new AlreadyCompletedError(s.experiment.name);

  const steps: Omit<PlanStep, 'n'>[] = [
    {
      stage: 'approve',
      phase: 3,
      short: 'ask you to approve (nothing changes before that)',
      description: `You type ${winner.slug} to approve; then the final snapshot is saved to the audit log`,
      request: null,
      expectedEffect: 'nothing in Flagsmith changes before this',
      skip: null,
    },
    {
      stage: 'flagsmith',
      phase: 3,
      short: `send 100% of the experiment to ${w}`,
      description: `Send every identity in the experiment (control cohort too) to ${w}`,
      request: { method: 'PATCH', path: paths.rollout, body: rolloutBody(s, winner) },
      expectedEffect: `experiment cohort: ${w} 100%, every other variant 0%`,
      skip: null,
    },
    {
      stage: 'flagsmith',
      phase: 3,
      short: 'complete the experiment',
      description: 'Complete the experiment (right after the rollout)',
      request: { method: 'POST', path: paths.complete },
      expectedEffect:
        'status → completed; its segment override stays live with the 100% split from the previous step',
      skip: null,
    },
    {
      stage: 'flagsmith',
      phase: 3,
      short: `set ${flag}'s default value to ${val}`,
      description: `Set ${flag}'s environment default to ${w} for everyone (PATCH, every option listed once)`,
      request: { method: 'PATCH', path: paths.flag, body: flagBody(s, winner) },
      expectedEffect: `everyone outside the experiment gets ${val} too`,
      skip: null,
    },
    {
      stage: 'verify',
      phase: 3,
      short: `check that ${VERIFY_RANDOM + VERIFY_KNOWN_MAX} identities all get ${val}`,
      description: `Evaluate ${flag} with the server key for ${VERIFY_RANDOM} random identities + up to ${VERIFY_KNOWN_MAX} simulated ones`,
      request: null,
      expectedEffect: `every identity gets ${val}; any mismatch is a loud failure`,
      skip: null,
    },
    {
      stage: 'code',
      phase: 4,
      short: `keep the ${w} branch, delete the ${losers} code (ts-morph), then run typecheck + tests on the cleanup branch`,
      description: `Codemod: keep the ${w} branch and delete the ${losers} code`,
      request: null,
      expectedEffect: 'a cleanup branch with only the winning code; typecheck + tests green',
      skip: null,
    },
    {
      stage: 'pr',
      phase: 4,
      short: `open a pull request with the decision memo; ${flag} is archived after you merge it`,
      description: 'Open a pull request with the memo, the diff and the audit trail',
      request: null,
      expectedEffect: `${flag} is archived after the merge (human gate #2)`,
      skip: null,
    },
  ];
  return steps.map((x, i) => ({ n: i + 1, ...x }));
}

/** The numbered outline shown by `assess` and the memo, built from `closeSteps`. */
export function closeOutline(s: ExperimentSnapshot, v: Verdict): string[] {
  if (s.experiment.status === 'completed' && (v.kind === 'SHIP' || v.kind === 'KEEP_CONTROL'))
    return [
      `nothing: the experiment is already completed, so its segment override can't be changed through the API. ${BRAND.cli} close shows the manual fix.`,
    ];
  const steps = closeSteps(s, v);
  if (!steps.length)
    return v.kind === 'KEEP_RUNNING'
      ? ['nothing: close refuses until the verdict is SHIP or KEEP CONTROL. Re-run assess later.']
      : ['nothing: close refuses while the data looks wrong. Fix the failed check above first.'];
  const of = (st: StepStage) => steps.filter((x) => x.stage === st).map((x) => x.short);
  return [
    of('approve').join(', '),
    `Flagsmith: ${of('flagsmith').join(', ')}; then ${of('verify').join(', ')}`,
    `code: ${of('code').join(', ')}`,
    of('pr').join(', '),
  ].map((l, i) => `${i + 1}. ${l}`);
}
