import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BRAND } from '../brand.js';
import type { AuditLog } from '../audit/audit.js';
import { runCodemod } from '../codemod/run.js';
import type { CodemodReport } from '../codemod/types.js';
import type { GitHubApi } from '../git/github.js';
import { PR_LABELS, cleanupBranch, commitMessage, prBody, prTitle } from '../git/pr-body.js';
import { GitPreconditionError, branchExists, checkRepo } from '../git/repo.js';
import { runVerifyGate, type GateResult, type GateStep } from '../verify/gate.js';
import {
  CleanupError,
  codemodInputFromPlan,
  saveCleanupRecord,
  type ApprovedPlan,
  type CleanupRecord,
} from './source.js';

/**
 * The code half of close: on a new branch of the app repo, codemod → verify gate → commit → push →
 * pull request. No PR unless every gate command passes; a failed gate keeps the branch (local only).
 */

export interface CleanupOptions {
  approved: ApprovedPlan;
  repoPath: string;
  verify: { commands: string[]; timeoutSec: number };
  /** Where `.<slug>/` lives (plans, audit, cleanups, PR bodies). */
  cwd: string;
  /** Codemod in memory only: no branch, no gate, no PR. */
  dryRun?: boolean;
}

export interface CleanupDeps {
  /** null → refused before anything changes (a PR can't be opened). Unused in a dry run. */
  github: GitHubApi | null;
  audit?: AuditLog;
  progress?: (line: string) => void;
  onGateStep?: (step: GateStep) => void;
  now?: () => Date;
}

export type CleanupResult =
  | { status: 'dry-run'; report: CodemodReport; machineMs: number }
  | { status: 'nothing-to-clean'; report: CodemodReport; machineMs: number }
  | {
      status: 'gate-failed';
      report: CodemodReport;
      gate: GateResult;
      branch: string;
      commit: string;
      machineMs: number;
    }
  | {
      status: 'pr-open';
      report: CodemodReport;
      gate: GateResult;
      branch: string;
      commit: string;
      pr: { number: number; url: string };
      bodyPath: string;
      machineMs: number;
    };

export const PR_DIR = join(`.${BRAND.slug}`, 'prs');

export async function runCleanup(opts: CleanupOptions, deps: CleanupDeps): Promise<CleanupResult> {
  const started = Date.now();
  const say = deps.progress ?? (() => {});
  const plan = opts.approved.plan;
  const repoPath = resolve(opts.repoPath);
  const input = codemodInputFromPlan(plan, repoPath);

  if (opts.dryRun) {
    const { report } = await runCodemod(input, { write: false });
    return { status: 'dry-run', report, machineMs: Date.now() - started };
  }
  if (!deps.github)
    throw new CleanupError(
      'no GitHub token: set GITHUB_TOKEN in .env or log in with `gh auth login` (nothing was changed)',
    );

  // Preconditions (nothing changes before they all pass)
  const pre = await checkRepo(repoPath, { fetch: false });
  const base = await deps.github.defaultBranch(pre.origin);
  const { git, origin } = await checkRepo(repoPath, { defaultBranch: base });
  const branch = cleanupBranch(plan);
  if (await branchExists(git, branch))
    throw new GitPreconditionError(
      `branch ${branch} already exists (locally or on origin); delete it to redo the cleanup: git branch -D ${branch}`,
    );

  say(`Branch ${branch} from ${base}`);
  await git.checkoutLocalBranch(branch);
  let committed = false;
  const backToBase = async () => {
    if (!committed) {
      // the tree was clean before: everything uncommitted is the codemod's
      await git.reset(['--hard']);
      await git.clean('f', ['-d']);
    }
    await git.checkout(base);
    if (!committed) await git.deleteLocalBranch(branch, true);
  };

  try {
    const { report, changes } = await runCodemod(input, { write: true });
    say(
      `Codemod: ${report.sitesHandled}/${report.sitesFound} sites, ${report.filesChanged.length} changed, ${report.filesDeleted.length} deleted, −${report.linesRemoved}/+${report.linesAdded}`,
    );
    if (changes.length === 0) {
      await backToBase();
      return { status: 'nothing-to-clean', report, machineMs: Date.now() - started };
    }

    const gate = await runVerifyGate(repoPath, {
      ...opts.verify,
      ...(deps.onGateStep && { onStep: deps.onGateStep }),
    });

    await git.add(['-A']);
    await git.commit(commitMessage(plan));
    committed = true;
    const commit = await git.revparse(['HEAD']);
    deps.audit?.write({
      action: 'cleanup',
      detail: {
        repo: `${origin.owner}/${origin.name}`,
        branch,
        commit,
        sitesFound: report.sitesFound,
        sitesHandled: report.sitesHandled,
        unhandled: report.unhandled.length,
        filesChanged: report.filesChanged,
        filesDeleted: report.filesDeleted,
        linesRemoved: report.linesRemoved,
        linesAdded: report.linesAdded,
        commentsToReview: report.commentsToReview.length,
        gate: gate.steps.map((s) => ({ command: s.command, status: s.status, ms: s.durationMs })),
      },
    });

    const record: CleanupRecord = {
      planId: plan.id,
      experimentId: plan.experimentId,
      flag: plan.flag,
      winner: plan.winner.slug,
      repo: { path: repoPath, owner: origin.owner, name: origin.name },
      branch,
      base,
      commit,
      status: 'gate-failed',
      pr: null,
      createdAt: (deps.now?.() ?? new Date()).toISOString(),
      machineMs: 0,
      mergedAt: null,
      archivedAt: null,
    };

    if (!gate.ok) {
      await git.checkout(base);
      const machineMs = Date.now() - started;
      saveCleanupRecord({ ...record, machineMs }, opts.cwd);
      return { status: 'gate-failed', report, gate, branch, commit, machineMs };
    }

    // PR body first, to a file (reviewable even if GitHub fails)
    const memo = opts.approved.memoPath
      ? readFileSync(resolve(opts.cwd, opts.approved.memoPath), 'utf8')
      : null;
    const body = prBody({ approved: opts.approved, memo, report, gate });
    const dir = resolve(opts.cwd, PR_DIR);
    mkdirSync(dir, { recursive: true });
    const bodyPath = join(dir, `${plan.id}.md`);
    writeFileSync(bodyPath, body);

    say(`Push ${branch} to ${origin.owner}/${origin.name}`);
    await git.push(['-u', 'origin', branch]);
    await deps.github.ensureLabels(origin, PR_LABELS);
    const pr = await deps.github.openPullRequest(origin, {
      title: prTitle(plan),
      body,
      head: branch,
      base,
      labels: PR_LABELS.map((l) => l.name),
    });
    await git.checkout(base);
    deps.audit?.write({
      action: 'pull-request',
      detail: { number: pr.number, url: pr.url, branch, base, commit },
    });
    const machineMs = Date.now() - started;
    saveCleanupRecord({ ...record, status: 'pr-open', pr, machineMs }, opts.cwd);
    return { status: 'pr-open', report, gate, branch, commit, pr, bodyPath, machineMs };
  } catch (e) {
    await backToBase().catch(() => {});
    throw e;
  }
}
