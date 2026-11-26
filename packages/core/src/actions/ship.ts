import type { AuditAction, AuditLog } from '../audit/audit.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import { FlagsmithApiError } from '../flagsmith/client.js';
import type { FlagState } from '../flagsmith/schemas.js';
import type { ClosePlan } from '../plan/plan.js';
import { isExpired } from '../plan/plan.js';
import { fmtValue, type ApiRequest, type PlanStep } from '../plan/steps.js';
import { buildSnapshot } from '../snapshot/snapshot.js';
import type { ProjectConfig } from '../verdict/config.js';
import { assess } from '../verdict/verdict.js';
import { flagScopes, servesOnly } from './state.js';
import {
  pickVerifyIdentities,
  verifyFlag,
  type FlagEvaluator,
  type VerifyResult,
} from './verify.js';

/** Re-read just before the first write (step 1: freeze evidence). */
export interface FrozenEvidence {
  snapshotHash: string;
  snapshotPath: string | null;
  status: string;
}

export interface ShipDeps {
  client: FlagsmithClient;
  audit: AuditLog;
  evaluator: FlagEvaluator;
  /** Identities the simulator enrolled (`.identities.json`); up to 50 are checked. */
  knownIdentities: string[];
  /** Default: cached results → snapshot (saved) → assess → hash. */
  freeze?: () => Promise<FrozenEvidence>;
  config?: ProjectConfig;
  cwd?: string;
  now?: () => Date;
  random?: () => number;
  /** Progress lines for the terminal. */
  progress?: (line: string) => void;
}

export type ShipStage = 'freeze' | 'rollout' | 'complete' | 'update-flag' | 'verify';

export interface ShipResult {
  ok: boolean;
  /** Stage that stopped the sequence (null when ok). */
  failedAt: ShipStage | null;
  /** Write stages that went through. */
  done: ShipStage[];
  error: string | null;
  /** The write that failed, exactly as sent. */
  failedRequest: ApiRequest | null;
  /** Flag state read at the end (null if that read failed too). */
  state: FlagState | null;
  verify: VerifyResult | null;
  /** What to do by hand when it failed (no auto-rollback: complete can't be undone). */
  manualFix: string[];
  frozen: FrozenEvidence | null;
}

/** Thrown inside the sequence to stop before any write; carries a user-facing reason. */
class Refuse extends Error {}

const actionOf = (step: PlanStep): Exclude<ShipStage, 'freeze' | 'verify'> =>
  step.request!.path.endsWith('/rollout/')
    ? 'rollout'
    : step.request!.path.endsWith('/complete/')
      ? 'complete'
      : 'update-flag';

const errText = (e: unknown): string =>
  e instanceof FlagsmithApiError ? e.message : ((e as Error)?.message ?? String(e));

/** The parts of a flag state a human approved: enabled + weights per scope (not ids/timestamps). */
const comparable = (s: FlagState) =>
  JSON.stringify([
    s.environment_default.enabled,
    s.environment_default.variants.map((v) => [v.id, v.weight]),
    s.segment_overrides.map((o) => [
      o.segment.id,
      o.enabled,
      o.variants.map((v) => [v.id, v.weight]),
    ]),
  ]);

/**
 * Ships an approved plan. Order (forced by Flagsmith v2.294): freeze evidence → PATCH rollout →
 * POST complete (right after) → PATCH flag default → verify with the SDK. Stops at the first
 * failure and reports the exact state and the manual fix. Never retries a write, never rolls back.
 */
export async function ship(plan: ClosePlan, deps: ShipDeps): Promise<ShipResult> {
  const now = deps.now ?? (() => new Date());
  const say = deps.progress ?? (() => {});
  const { client, audit } = deps;
  const variants = [plan.winner, ...plan.losers];
  const w = plan.winner.display;
  const result: ShipResult = {
    ok: false,
    failedAt: null,
    done: [],
    error: null,
    failedRequest: null,
    state: null,
    verify: null,
    manualFix: [],
    frozen: null,
  };
  const readState = async () => {
    try {
      return await client.getFlagState(plan.flag.id);
    } catch {
      return null;
    }
  };

  // 1. Freeze evidence: same snapshot hash, same flag state, experiment still open, plan fresh.
  try {
    if (isExpired(plan, now()))
      throw new Refuse(`plan ${plan.id} expired at ${plan.expiresAt}; re-run close`);
    const freeze =
      deps.freeze ??
      (async () => {
        const { snapshot, path } = await buildSnapshot(client, plan.experimentId, {
          primaryMetric: deps.config?.primaryMetric,
          ...(deps.cwd !== undefined && { cwd: deps.cwd }),
          now: now(),
        });
        const v = assess(snapshot, deps.config!);
        return {
          snapshotHash: v.snapshotHash,
          snapshotPath: path,
          status: snapshot.experiment.status,
        };
      });
    const frozen = await freeze();
    result.frozen = frozen;
    const current = await client.getFlagState(plan.flag.id);
    audit.write({
      action: 'freeze-evidence',
      before: current,
      detail: {
        snapshotHash: frozen.snapshotHash,
        snapshotPath: frozen.snapshotPath,
        approvedHash: plan.verdict.snapshotHash,
        status: frozen.status,
      },
    });
    if (frozen.snapshotHash !== plan.verdict.snapshotHash)
      throw new Refuse(
        `the results changed since the plan was made (snapshot ${frozen.snapshotHash.slice(0, 12)} ≠ approved ${plan.verdict.snapshotHash.slice(0, 12)}); re-run close`,
      );
    if (frozen.status === 'completed')
      throw new Refuse(
        'the experiment was completed in the meantime; re-run close for the manual fix',
      );
    if (comparable(current) !== comparable(plan.before))
      throw new Refuse('the flag changed in Flagsmith since you saw "before"; re-run close');
    say(`✓ evidence frozen (snapshot ${frozen.snapshotHash.slice(0, 12)})`);
  } catch (e) {
    result.failedAt = 'freeze';
    result.error = errText(e);
    result.state = await readState();
    result.manualFix = ['Nothing was changed in Flagsmith.'];
    audit.write({ action: 'abort', detail: { stage: 'freeze', error: result.error } });
    return result;
  }

  // 2–4. The writes, exactly as planned and approved. No retries (a retried POST could act twice).
  for (const step of plan.steps.filter((s) => s.stage === 'flagsmith' && s.request && !s.skip)) {
    const action = actionOf(step);
    const req = step.request!;
    let status: number | null = null;
    try {
      await client.request(req.method, req.path, {
        ...(req.body !== undefined && { body: req.body }),
        retries: 0,
        onStatus: (x) => (status = x),
      });
      const after = action === 'update-flag' ? await readState() : null;
      audit.write({
        action: action as AuditAction,
        request: req,
        responseStatus: status,
        ...(after && { after }),
      });
      result.done.push(action);
      say(`✓ ${step.n}. ${step.description}`);
    } catch (e) {
      if (e instanceof FlagsmithApiError) status = e.status;
      result.failedAt = action;
      result.failedRequest = req;
      result.error = errText(e);
      result.state = await readState();
      audit.write({
        action: action as AuditAction,
        request: req,
        responseStatus: status,
        detail: { error: result.error },
      });
      result.manualFix = manualFix(action, plan);
      return result;
    }
  }

  // 5. Verify like an app would: every identity must get the winner's value.
  result.state = await readState();
  const ids = pickVerifyIdentities(deps.knownIdentities, {
    ...(deps.random && { random: deps.random }),
    tag: plan.id.split('-').pop()!,
  });
  say(`… checking ${ids.length} identities with the server key`);
  try {
    result.verify = await verifyFlag(deps.evaluator, ids, plan.winner.value);
  } finally {
    await deps.evaluator.close().catch(() => {});
  }
  const v = result.verify;
  audit.write({
    action: 'verify',
    ...(result.state && { after: result.state }),
    detail: {
      expected: v.expected,
      total: v.total,
      passed: v.passed,
      random: v.random,
      known: v.known,
      mismatches: v.mismatches.slice(0, 20),
      errors: v.errors.slice(0, 20),
    },
  });
  if (!v.ok) {
    result.failedAt = 'verify';
    result.error = `${v.total - v.passed} of ${v.total} identities do not get ${fmtValue(plan.winner.value)}`;
    const wrong = result.state
      ? flagScopes(result.state, variants, plan.experimentSegmentId).filter(
          (s) => !servesOnly(s, plan.winner.key),
        )
      : [];
    result.manualFix = [
      'The writes went through but some identities still get another value. Nothing is rolled back.',
      ...(wrong.length
        ? wrong.map(
            (s) => `Scope not at 100% ${w}: ${s.label} → set ${w} 100% in the Flagsmith UI.`,
          )
        : [
            'Every scope serves the winner: look for identity overrides or a cache on the listed identities.',
          ]),
    ];
    return result;
  }
  result.ok = true;
  return result;
}

/** What a human does after a failed write (the plan's exact request is printed by the CLI). */
export function manualFix(failed: ShipStage, plan: ClosePlan): string[] {
  const w = plan.winner.display;
  const exp = plan.experimentName;
  switch (failed) {
    case 'rollout':
      return [
        'The rollout was rejected, so nothing changed (complete and the flag change were not sent).',
        'Fix the cause above and re-run close.',
      ];
    case 'complete':
      return [
        `The experiment cohort already gets ${w} 100%, but "${exp}" is still running.`,
        'Re-run close: the rollout can be repeated while the experiment runs, then complete and the flag change follow.',
      ];
    case 'update-flag':
      return [
        `"${exp}" is completed and its cohort gets ${w} 100%, but everyone else still gets the old default.`,
        `In the Flagsmith UI: Features → ${plan.flag.name} → Value tab: ${w} 100%, every other variant 0%`,
        '(or send the PATCH shown above). Do not use PUT: it resets omitted fields.',
      ];
    default:
      return [];
  }
}
