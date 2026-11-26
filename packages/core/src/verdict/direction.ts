import type { ExperimentSnapshot, SnapshotMetric } from '../snapshot/snapshot.js';

/**
 * SIGN CONVENTION: the one place where the direction of Flagsmith's inference is interpreted.
 * Every rule goes through these helpers; nothing else reads `chanceToWin` / `lift` signs directly.
 *
 * Assumptions (from the backend's `MetricSpec.lower_is_better`, PLAN §4; NOT observable in the
 * recorded fixtures because the only lower-is-better metric there, refund_request, has null
 * inference; pinned by the "lower-is-better" tests in test/verdict.test.ts):
 *   A. `chanceToWin` = P(treatment is BETTER than control). For a lower-is-better metric the
 *      backend has already flipped it, so 0.98 on `refund_request` means "98 % sure refunds fell".
 *   B. `lift`, `ciLow`, `ciHigh` are NOT flipped: relative change (treatment − control) / control.
 *      So an improvement on a lower-is-better metric has a NEGATIVE lift and CI.
 *   C. Lower is better when the metric's `direction` is `down`; for any other direction value
 *      (`informational`, unknown) we fall back to the expected direction (`decrease`/`not_increase`).
 *
 * Safety net: if A and B disagree for an inference (P(better) ≥ 0.5 while the whole CI says
 * "worse", or the reverse), it's `inconsistent`. Rules never SHIP or KEEP_CONTROL on an
 * inconsistent primary inference and fail a guardrail that has one, so a wrong assumption makes
 * SunSet stall (KEEP_RUNNING / INVESTIGATE), never ship the wrong variant.
 */
export type Inference = NonNullable<
  NonNullable<ExperimentSnapshot['results']>['perMetric'][string]['inference'][string]
>;
type MetricDir = Pick<SnapshotMetric, 'direction' | 'expectedDirection'>;

export function lowerIsBetter(m: MetricDir): boolean {
  if (m.direction === 'down') return true;
  if (m.direction === 'up') return false;
  return m.expectedDirection === 'decrease' || m.expectedDirection === 'not_increase';
}

/** P(treatment better than control). Assumption A. */
export const pBetter = (i: Inference): number => i.chanceToWin;
/** P(treatment worse than control): what a guardrail cares about. */
export const pWorse = (i: Inference): number => 1 - i.chanceToWin;

/** The whole CI lies on the improving side of 0. Assumption B. */
export const ciShowsBetter = (m: MetricDir, i: Inference): boolean =>
  lowerIsBetter(m) ? i.ciHigh < 0 : i.ciLow > 0;
/** The whole CI lies on the worsening side of 0. */
export const ciShowsWorse = (m: MetricDir, i: Inference): boolean =>
  lowerIsBetter(m) ? i.ciLow > 0 : i.ciHigh < 0;

/** False when chance-to-win and the CI point in opposite directions (see safety net above). */
export const isConsistent = (m: MetricDir, i: Inference): boolean =>
  !(pBetter(i) >= 0.5 && ciShowsWorse(m, i)) && !(pBetter(i) < 0.5 && ciShowsBetter(m, i));
