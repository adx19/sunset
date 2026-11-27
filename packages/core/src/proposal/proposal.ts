import { BRAND } from '../brand.js';
import { cliRun } from '../cli-run.js';
import { readAuditLog } from '../audit/audit.js';
import { approvalOf, codemodInputFromPlan, findApprovedPlan } from '../cleanup/source.js';
import { targetRepo } from '../cleanup/status.js';
import { runCodemod } from '../codemod/run.js';
import type { CodemodReport } from '../codemod/types.js';
import {
  assessExperiment,
  resolveExperiment,
  type AssessExperimentDeps,
  type Assessed,
} from '../experiments/assess.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import { PR_LABELS, cleanupBranch, prTitle } from '../git/pr-body.js';
import { createClosePlan, isExpired, readPlans, savePlan, type ClosePlan } from '../plan/plan.js';
import type { Verdict } from '../verdict/verdict.js';

/**
 * Propose → approve. A proposal reads Flagsmith and the app repo and saves a plan file; it never
 * writes to Flagsmith or git. Only `approve` (a human in a terminal) executes a plan.
 */

export class ProposalError extends Error {
  override name = 'ProposalError';
}

/** Refused by `approve`: nothing was changed. */
export class ApprovalRefusedError extends Error {
  override name = 'ApprovalRefusedError';
}

/** The one command that executes a plan. */
export const approveCommand = (planId: string): string => cliRun(`approve ${planId}`);

const closable = (v: Verdict) => v.kind === 'SHIP' || v.kind === 'KEEP_CONTROL';
const verdictLabel = (v: Verdict) =>
  `${v.kind.replace('_', ' ')}${closable(v) && v.winner ? ` ${v.winner.key}` : ''}`;

// ── drift: what changed between the proposal and now ──

export interface CheckDrift {
  id: string;
  title: string;
  before: { status: string; measured: string } | null;
  after: { status: string; measured: string } | null;
}

export interface VerdictDrift {
  /** Verdict kind or winner changed: approve refuses. */
  changed: boolean;
  /** Same verdict, different data (snapshot hash). */
  numbersMoved: boolean;
  before: string;
  after: string;
  checks: CheckDrift[];
}

export function verdictDrift(planned: Verdict, current: Verdict): VerdictDrift {
  const changed = planned.kind !== current.kind || planned.winner?.key !== current.winner?.key;
  const ids = [...new Set([...planned.checks, ...current.checks].map((c) => c.id))];
  const checks: CheckDrift[] = [];
  for (const id of ids) {
    const b = planned.checks.find((c) => c.id === id);
    const a = current.checks.find((c) => c.id === id);
    if (b && a && b.status === a.status && b.measured === a.measured) continue;
    checks.push({
      id,
      title: (a ?? b)!.title,
      before: b ? { status: b.status, measured: b.measured } : null,
      after: a ? { status: a.status, measured: a.measured } : null,
    });
  }
  return {
    changed,
    numbersMoved: planned.snapshotHash !== current.snapshotHash,
    before: verdictLabel(planned),
    after: verdictLabel(current),
    checks,
  };
}

// ── status ──

export type PlanStatusKind = 'pending' | 'approved' | 'expired' | 'stale';

export interface PlanStatus {
  status: PlanStatusKind;
  /** One sentence for humans and agents. */
  reason: string;
  approval: { by: string; at: string } | null;
  /** Last successful flag write of this plan (it shipped), else null. */
  shippedAt: string | null;
  /** Only with a live assessment. */
  drift: VerdictDrift | null;
}

/**
 * approved (a human approved it) · expired (> 30 min old) · stale (the live verdict changed, or the
 * experiment is no longer running: approve would refuse) · pending (approve would go ahead).
 */
export function planStatus(
  plan: ClosePlan,
  opts: { cwd?: string; now?: Date; live?: Assessed } = {},
): PlanStatus {
  const cwd = opts.cwd ?? process.cwd();
  const a = approvalOf(plan, readAuditLog(cwd), cwd);
  const approval = plan.approval ?? (a ? { by: a.approvedBy, at: a.approvedAt } : null);
  const shippedAt = a?.shippedAt ?? null;
  const live = opts.live;
  const drift = live ? verdictDrift(plan.verdict, live.verdict) : null;
  const base = { approval, shippedAt, drift };
  if (approval)
    return {
      ...base,
      status: 'approved',
      reason: `approved by ${approval.by} at ${approval.at}${shippedAt ? `; shipped ${shippedAt}` : ''}`,
    };
  if (isExpired(plan, opts.now))
    return {
      ...base,
      status: 'expired',
      reason: `expired at ${plan.expiresAt}; propose again for a fresh plan`,
    };
  if (live && live.experiment.status !== 'running' && live.experiment.status !== 'paused')
    return {
      ...base,
      status: 'stale',
      reason: `the experiment is ${live.experiment.status} now; propose again`,
    };
  if (drift?.changed)
    return {
      ...base,
      status: 'stale',
      reason: `the verdict changed since the proposal (${drift.before} → ${drift.after}); re-run assess`,
    };
  return {
    ...base,
    status: 'pending',
    reason: `waiting for a human: ${approveCommand(plan.id)} (expires ${plan.expiresAt})${drift?.numbersMoved ? '; numbers moved since the proposal, approve shows the diff' : ''}`,
  };
}

/** Every plan with its status (no live check), newest first. */
export function listPlans(
  opts: { cwd?: string; now?: Date } = {},
): { plan: ClosePlan; status: PlanStatus }[] {
  return readPlans(opts.cwd)
    .reverse()
    .map((plan) => ({ plan, status: planStatus(plan, opts) }));
}

// ── propose ──

export interface CodemodPreview {
  repoPath: string;
  /** null when the dry run could not run (see `error`). */
  report: CodemodReport | null;
  error: string | null;
}

export interface PrPreview {
  title: string;
  branch: string;
  labels: string[];
}

export type ProposeResult =
  | { ok: false; assessed: Assessed; reason: string }
  | {
      ok: true;
      assessed: Assessed;
      plan: ClosePlan;
      planPath: string;
      codemod: CodemodPreview;
      pr: PrPreview;
      approveCommand: string;
    };

export interface ProposeDeps extends AssessExperimentDeps {
  client: FlagsmithClient;
}

/** Codemod dry run for the plan: in memory, the repo is only read. */
export async function codemodPreview(plan: ClosePlan, repoPath: string): Promise<CodemodPreview> {
  try {
    const { report } = await runCodemod(codemodInputFromPlan(plan, repoPath), { write: false });
    return { repoPath, report, error: null };
  } catch (e) {
    return { repoPath, report: null, error: (e as Error).message };
  }
}

/**
 * assess → plan (saved) → codemod dry run. Writes only the local plan/snapshot files: no Flagsmith
 * write, no branch, no file in the app repo. Non-closable verdicts get no plan (`ok: false`).
 */
export async function proposeClose(
  query: string,
  opts: { targetRepo?: string; refresh?: boolean },
  deps: ProposeDeps,
): Promise<ProposeResult> {
  const cwd = deps.cwd ?? process.cwd();
  const exp = await resolveExperiment(query, { json: true }, deps);
  if (exp.status === 'completed') {
    const closed = findApprovedPlan(exp.id, { cwd });
    throw new ProposalError(
      closed
        ? `${exp.name} is already closed: ${closed.plan.winner.slug} shipped (plan ${closed.plan.id}). Nothing to propose.`
        : `${exp.name} was completed outside ${BRAND.name}: no verdict, nothing to propose.`,
    );
  }
  const assessed = await assessExperiment(
    query,
    { refresh: Boolean(opts.refresh), json: true },
    deps,
    exp,
  );
  const v = assessed.verdict;
  if (!closable(v))
    return {
      ok: false,
      assessed,
      reason: `the verdict is ${v.kind.replace('_', ' ')}: only SHIP or KEEP CONTROL can be closed`,
    };
  const plan = await createClosePlan(deps.client, assessed.snapshot, v, {
    ...(deps.now && { now: deps.now }),
  });
  const planPath = savePlan(plan, cwd);
  const codemod = await codemodPreview(plan, targetRepo(cwd, opts.targetRepo));
  return {
    ok: true,
    assessed,
    plan,
    planPath,
    codemod,
    pr: { title: prTitle(plan), branch: cleanupBranch(plan), labels: PR_LABELS.map((l) => l.name) },
    approveCommand: approveCommand(plan.id),
  };
}

// ── approve: re-check before anything runs ──

export interface Recheck {
  /** The plan to execute: the proposal, or rebuilt on the fresh data (same id and expiry). */
  plan: ClosePlan;
  drift: VerdictDrift;
}

/**
 * Before approval: refuses an approved / expired plan, a completed experiment and a changed verdict
 * (ApprovalRefusedError, nothing changed). Same verdict with moved numbers → the plan is rebuilt on
 * the fresh snapshot and flag state (ship's freeze compares against them), keeping id and expiry.
 */
export async function recheckPlan(
  plan: ClosePlan,
  live: Assessed,
  deps: { client: FlagsmithClient; cwd?: string; now?: Date },
): Promise<Recheck> {
  const s = planStatus(plan, { ...deps, live });
  if (s.status === 'approved')
    throw new ApprovalRefusedError(`plan ${plan.id} is already approved (${s.reason}).`);
  if (s.status === 'expired')
    throw new ApprovalRefusedError(
      `plan ${plan.id} expired at ${plan.expiresAt}. Propose again (or run ${cliRun('close')}).`,
    );
  if (s.status === 'stale') {
    const d = s.drift!;
    throw new ApprovalRefusedError(
      d.changed
        ? `Data changed since the proposal: the verdict was ${d.before}, now it is ${d.after}. Re-run assess.`
        : `Plan ${plan.id} is stale: ${s.reason}.`,
    );
  }
  const drift = s.drift!;
  if (!drift.numbersMoved) return { plan, drift };
  const fresh = await createClosePlan(deps.client, live.snapshot, live.verdict, {
    id: plan.id,
    ...(deps.now && { now: deps.now }),
  });
  return {
    plan: { ...fresh, createdAt: plan.createdAt, expiresAt: plan.expiresAt },
    drift,
  };
}
