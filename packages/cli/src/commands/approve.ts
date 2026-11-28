import { join, relative } from 'node:path';
import pc from 'picocolors';
import {
  ApprovalRefusedError,
  EXIT_ERROR,
  cliRun,
  PLAN_DIR,
  PlanError,
  openAuditLog,
  findApprovedPlan,
  listPlans,
  loadPlan,
  planStatus,
  recheckPlan,
  saveMemo,
  savePlan,
  ship,
  writeMemo,
  type AuditLog,
  type ClosePlan,
  type FlagEvaluator,
  type GitHubApi,
  type LlmClient,
  type VerdictDrift,
} from '@sunset/core';
import {
  approvalGate,
  renderBeforeAfter,
  renderCompactMemo,
  renderSteps,
  type Ask,
} from '../approve.js';
import { WIDTH, wrap } from '../render/assess.js';
import { errorMessage, resolveAndAssess, type AssessDeps, type Assessed } from './assess.js';
import { cleanupApproved } from './clean.js';
import { liveApproveDeps, renderShipResult } from './close.js';

type Colors = ReturnType<typeof pc.createColors>;

export interface ApproveOptions {
  offline?: boolean;
  json?: boolean;
  /** App repo for the cleanup (default: config `targetRepo`, else the demo). */
  repo?: string;
  /** false (`--no-cleanup`) → stop after the Flagsmith part. */
  cleanup?: boolean;
}

export interface ApproveDeps extends AssessDeps {
  /** null = template memo (say why in `llmUnavailable`). */
  llm: LlmClient | null;
  llmUnavailable?: string;
  /** undefined = no terminal: approval is refused (there is no --yes). */
  ask?: Ask;
  /** Built only when the writes went through. */
  makeEvaluator: (feature: string) => FlagEvaluator;
  knownIdentities: () => string[];
  audit?: (plan: ClosePlan) => AuditLog;
  /** Strings kept out of the audit log (keys). */
  secrets?: string[];
  /** GitHub for the cleanup PR. undefined = no cleanup step (Flagsmith part only). */
  github?: () => GitHubApi | null;
}

/** What `close` already has when it hands over (so nothing is fetched or printed twice). */
export interface Handover {
  assessed: Assessed;
  memoPath: string;
  /** Filled with verdict / plan / result for `--json`. */
  json: Record<string, unknown>;
}

const line = (c: Colors) => c.dim('─'.repeat(WIDTH));

/** "Numbers moved" lines: same verdict, different data. */
export function renderDrift(d: VerdictDrift, c: Colors): string[] {
  const out = [c.yellow(`Numbers moved since the proposal (verdict unchanged: ${d.after}):`)];
  for (const x of d.checks) {
    const b = x.before ? `${x.before.measured} (${x.before.status})` : '—';
    const a = x.after ? `${x.after.measured} (${x.after.status})` : '—';
    out.push(c.yellow(`  ${x.title}: ${b} → ${a}`));
  }
  if (!d.checks.length) out.push(c.yellow('  (no check result changed; the raw results did)'));
  return out;
}

/**
 * `approve <planId>`, the only way a plan is executed: load the plan (missing / expired → refused)
 * → fresh snapshot + verdict (verdict changed → refused; numbers moved → diff, plan rebuilt) →
 * memo → gate (type the winner) → ship → verify → codemod → verify gate → PR.
 * `close` runs the same function after it made the plan.
 * Exit 0 shipped (+ PR) · 1 refused / declined / error / ship, verify or gate failed.
 */
export async function runApprove(
  planId: string,
  opts: ApproveOptions,
  deps: ApproveDeps,
  handover?: Handover,
): Promise<number> {
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s: string) => process.stderr.write(`${s}\n`));
  const c = pc.createColors(deps.color ?? false);
  const say = opts.json ? err : out;
  const cwd = deps.cwd ?? process.cwd();
  const rel = (p: string) => relative(cwd, p);
  const json: Record<string, unknown> = handover?.json ?? { planId };
  // `close` prints its own JSON; standalone approve prints here.
  const finish = (code: number) => {
    if (opts.json && !handover) out(JSON.stringify({ ...json, exitCode: code }, null, 2));
    return code;
  };
  const wantCleanup = opts.cleanup !== false && deps.github !== undefined;

  try {
    // 1. The plan. Approved / expired are refused before anything is fetched.
    const proposed = loadPlan(planId, cwd);
    const early = planStatus(proposed, { cwd, ...(deps.now && { now: deps.now }) });
    if (early.status === 'approved' || early.status === 'expired') {
      say(c.red(`Plan ${planId} is ${early.status}: ${early.reason}. Nothing was changed.`));
      return finish(EXIT_ERROR);
    }

    // 2. Fresh data: a changed verdict is refused, moved numbers are shown.
    const live =
      handover?.assessed ??
      (await resolveAndAssess(String(proposed.experimentId), { json: opts.json }, deps));
    const { plan, drift } = await recheckPlan(proposed, live, {
      client: deps.client,
      cwd,
      ...(deps.now && { now: deps.now }),
    });
    json.drift = drift;
    const planPath = drift.numbersMoved ? savePlan(plan, cwd) : null;

    // 3. Memo + what will change (close already showed both).
    let memoPath = handover?.memoPath;
    if (!handover) {
      const v = live.verdict;
      say(
        c.bold(
          `${plan.experimentName} · flag ${plan.flag.name} · ${v.kind.replace('_', ' ')} ${plan.winner.display} · plan ${plan.id}`,
        ),
      );
      for (const n of live.notes) say(c.yellow(n));
      if (drift.numbersMoved) say(renderDrift(drift, c).join('\n'));
      const now = deps.now ?? new Date();
      const memo = await writeMemo({
        snapshot: live.snapshot,
        verdict: v,
        config: live.config,
        llm: deps.llm,
        ...(deps.llmUnavailable && { unavailable: deps.llmUnavailable }),
        now,
      });
      memoPath = saveMemo(memo, plan.experimentId, now, cwd);
      json.memo = { path: rel(memoPath), source: memo.source, prose: memo.prose };
      if (memo.source.kind === 'template')
        say(
          c.dim(
            wrap(
              `memo: template prose (${memo.source.fallbackReason ?? 'no LLM'})`,
              WIDTH,
              '  ',
            ).join('\n'),
          ),
        );
      say(line(c));
      say(renderCompactMemo(memo, c).join('\n'));
      say(c.dim(`Full memo: ${rel(memoPath)}`));
      say(line(c));
      say(renderBeforeAfter(plan, c).join('\n'));
      say('');
      say(renderSteps(plan, c, { command: 'approve', cleanup: wantCleanup }).join('\n'));
      say(c.dim(`Plan ${plan.id} (expires ${plan.expiresAt})`));
      say(line(c));
    }
    json.plan = plan;

    if (!deps.ask) {
      say(
        c.red(
          `Approval needs an interactive terminal (there is no --yes for writes). Nothing was changed.`,
        ),
      );
      return finish(EXIT_ERROR);
    }

    // 4. Gate #1: the human types the winner.
    const audit = (
      deps.audit ??
      ((p: ClosePlan) =>
        openAuditLog({
          planId: p.id,
          experimentId: p.experimentId,
          cwd,
          secrets: deps.secrets ?? [],
        }))
    )(plan);
    const gate = await approvalGate(plan, deps.ask, c);
    const entry = audit.write({
      action: gate.approved ? 'approve' : 'decline',
      detail: {
        typed: gate.typed,
        expected: plan.winner.slug,
        verdict: live.verdict.kind,
        winner: plan.winner.key,
        snapshotHash: plan.verdict.snapshotHash,
        ...(drift.numbersMoved && { proposedSnapshotHash: proposed.verdict.snapshotHash }),
        memo: memoPath ? rel(memoPath) : null,
        plan: planPath ? rel(planPath) : join(PLAN_DIR, `${plan.id}.json`),
      },
    });
    json.approved = gate.approved;
    if (!gate.approved) {
      say(
        c.yellow(
          gate.typed === null
            ? 'Cancelled. Nothing was changed.'
            : `"${gate.typed.trim()}" is not "${plan.winner.slug}". Nothing was changed.`,
        ),
      );
      return finish(EXIT_ERROR);
    }
    const approved: ClosePlan = { ...plan, approval: { by: entry.actor, at: entry.ts } };
    savePlan(approved, cwd);
    say(c.green(`Approved by ${audit.actor}.`));

    // 5. Ship + verify.
    const result = await ship(approved, {
      client: deps.client,
      audit,
      evaluator: deps.makeEvaluator(plan.flag.name),
      knownIdentities: deps.knownIdentities(),
      config: live.config,
      cwd,
      now: () => (deps.now ? deps.now : new Date()),
      progress: (l) => say(l.startsWith('✓') ? c.green(l) : c.dim(l)),
    });
    json.result = result;
    say(line(c));
    say(renderShipResult(plan, result, rel(audit.path), c, wantCleanup).join('\n'));
    if (!result.ok || !wantCleanup) return finish(result.ok ? 0 : EXIT_ERROR);

    // 6. Code: codemod → verify gate → pull request (human gate #2 = merge).
    say(line(c));
    try {
      return finish(
        await cleanupApproved(
          findApprovedPlan(plan.experimentId, { cwd, planId: plan.id })!,
          { ...(opts.repo && { repo: opts.repo }) },
          { cwd, out: say, c, github: deps.github! },
        ),
      );
    } catch (e) {
      // The ship is done and audited; only the code half failed, and it can be retried on its own.
      const msg = errorMessage(e);
      err(c.red(msg));
      err(
        `The Flagsmith part is done. Fix that, then run: ${c.bold(cliRun(`clean ${plan.flag.name}`))}`,
      );
      json.error = msg;
      return finish(EXIT_ERROR);
    }
  } catch (e) {
    const msg = errorMessage(e);
    const refused = e instanceof ApprovalRefusedError || e instanceof PlanError;
    err(c.red(refused ? `${msg} Nothing was changed.` : msg));
    json.error = msg;
    return finish(EXIT_ERROR);
  }
}

export async function approveCommand(planId: string, opts: ApproveOptions): Promise<void> {
  const deps = liveApproveDeps(opts);
  if (deps) process.exitCode = await runApprove(planId, opts, deps);
}

/** `plans`: every saved plan, newest first, with its status. */
export function runPlans(
  opts: { json?: boolean },
  deps: { cwd?: string; now?: Date; out?: (s: string) => void; color?: boolean } = {},
): number {
  const out =
    deps.out ??
    ((s: string) =>
      process.stdout.write(`${s}
`));
  const c = pc.createColors(deps.color ?? false);
  const rows = listPlans({
    ...(deps.cwd && { cwd: deps.cwd }),
    ...(deps.now && { now: deps.now }),
  });
  if (opts.json) {
    out(
      JSON.stringify(
        rows.map(({ plan: p, status: s }) => ({
          id: p.id,
          experimentId: p.experimentId,
          experiment: p.experimentName,
          flag: p.flag.name,
          verdict: p.verdict.kind,
          winner: p.winner.key,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
          status: s.status,
          reason: s.reason,
          approval: s.approval,
        })),
        null,
        2,
      ),
    );
    return 0;
  }
  if (!rows.length) {
    out('No plans yet.');
    return 0;
  }
  const paint = { pending: c.cyan, approved: c.green, expired: c.dim, stale: c.yellow };
  for (const { plan: p, status: s } of rows)
    out(
      `${c.bold(p.id)}  ${paint[s.status](s.status.padEnd(8))}  ${p.flag.name} → ${p.winner.slug}  ${c.dim(`${p.createdAt.slice(0, 16).replace('T', ' ')} · ${s.reason}`)}`,
    );
  return 0;
}

export function plansCommand(opts: { json?: boolean }): void {
  process.exitCode = runPlans(opts, { color: pc.isColorSupported });
}
