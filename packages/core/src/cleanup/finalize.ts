import { resolve } from 'node:path';
import type { AuditLog } from '../audit/audit.js';
import { runCodemod } from '../codemod/run.js';
import type { UnhandledSite } from '../codemod/types.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { GitHubApi } from '../git/github.js';
import { checkRepo } from '../git/repo.js';
import {
  CleanupError,
  codemodInputFromPlan,
  saveCleanupRecord,
  type ApprovedPlan,
  type CleanupRecord,
} from './source.js';

/**
 * After the human merged the cleanup PR (gate #2): the default branch must not read the flag any
 * more, then the flag is archived in Flagsmith.
 */

export type FinalizeResult =
  | { status: 'not-merged'; prState: 'open' | 'closed'; url: string }
  | { status: 'sites-remain'; sites: number; unhandled: UnhandledSite[]; base: string }
  | { status: 'already-archived'; record: CleanupRecord }
  | {
      status: 'archived';
      record: CleanupRecord;
      httpStatus: number;
      /** Machine time of the whole close: ship (audit timestamps) + cleanup + finalize. */
      machineMs: number;
    };

export interface FinalizeDeps {
  github: GitHubApi;
  client: Pick<FlagsmithClient, 'archiveFeature' | 'featurePath' | 'pathname'>;
  audit?: AuditLog;
  progress?: (line: string) => void;
  now?: () => Date;
}

/** Approve → verify in the audit log: how long the Flagsmith half took (machine time). */
export function shipMachineMs(a: ApprovedPlan): number {
  const approve = a.audit.find((e) => e.action === 'approve');
  const verify = a.audit.filter((e) => e.action === 'verify').at(-1);
  if (!approve || !verify) return 0;
  return Math.max(0, Date.parse(verify.ts) - Date.parse(approve.ts));
}

export async function runFinalize(
  approved: ApprovedPlan,
  record: CleanupRecord,
  opts: { cwd: string },
  deps: FinalizeDeps,
): Promise<FinalizeResult> {
  const started = Date.now();
  const say = deps.progress ?? (() => {});
  if (record.status === 'archived') return { status: 'already-archived', record };
  if (!record.pr)
    throw new CleanupError(
      `the cleanup of plan ${record.planId} has no pull request (status ${record.status}); fix the verify gate failure and run clean again`,
    );

  const repo = { owner: record.repo.owner, name: record.repo.name };
  const pr = await deps.github.getPullRequest(repo, record.pr.number);
  if (!pr.merged) return { status: 'not-merged', prState: pr.state, url: pr.url };
  say(`PR #${record.pr.number} merged ${pr.mergedAt ?? ''}`.trim());

  // Re-scan the default branch as merged (pull it first; the tree must be clean and on it)
  const { git } = await checkRepo(record.repo.path, { defaultBranch: pr.base, fetch: false });
  await git.pull('origin', pr.base, ['--ff-only']);
  const { report } = await runCodemod(
    codemodInputFromPlan(approved.plan, resolve(record.repo.path)),
    { write: false },
  );
  say(`Re-scan of ${pr.base}: ${report.sitesFound} reads of ${approved.plan.flag.name}`);
  if (report.sitesFound > 0)
    return {
      status: 'sites-remain',
      sites: report.sitesFound,
      unhandled: report.unhandled,
      base: pr.base,
    };

  const featureId = approved.plan.flag.id;
  const path = deps.client.pathname(deps.client.featurePath(featureId));
  const { feature, status } = await deps.client.archiveFeature(featureId);
  deps.audit?.write({
    action: 'archive',
    request: { method: 'PATCH', path, body: { is_archived: true } },
    responseStatus: status,
    detail: { feature: feature.name, isArchived: feature.is_archived, pr: record.pr.url },
  });
  if (!feature.is_archived)
    throw new CleanupError(
      `Flagsmith answered ${status} but ${feature.name} is not archived; archive it in the UI (Features → ${feature.name} → Archive)`,
    );

  const now = (deps.now?.() ?? new Date()).toISOString();
  const finalizeMs = Date.now() - started;
  const updated: CleanupRecord = {
    ...record,
    status: 'archived',
    mergedAt: pr.mergedAt,
    archivedAt: now,
    machineMs: record.machineMs + finalizeMs,
  };
  saveCleanupRecord(updated, opts.cwd);
  return {
    status: 'archived',
    record: updated,
    httpStatus: status,
    machineMs: shipMachineMs(approved) + updated.machineMs,
  };
}

/** The manual path SunSet replaces: an estimate, shown as such. */
export const MANUAL_STEPS: { step: string; minutes: number }[] = [
  { step: 'read the experiment stats and decide', minutes: 5 },
  { step: 'complete the experiment in Flagsmith', minutes: 1 },
  { step: 'edit the flag to serve the winner', minutes: 2 },
  { step: 'check a few identities get the winner', minutes: 3 },
  { step: 'find every place the code reads the flag', minutes: 5 },
  { step: 'edit each branch to keep the winner', minutes: 6 },
  { step: 'delete the losing components', minutes: 2 },
  { step: 'fix the now-unused imports', minutes: 2 },
  { step: 'run typecheck', minutes: 2 },
  { step: 'run the tests', minutes: 3 },
  { step: 'run the build', minutes: 2 },
  { step: 'create a branch and commit', minutes: 2 },
  { step: 'write the PR description with the evidence', minutes: 8 },
  { step: 'archive the flag after the merge', minutes: 2 },
];

export function timeSavedBox(machineMs: number, approvals = 2): string[] {
  const minutes = MANUAL_STEPS.reduce((n, s) => n + s.minutes, 0);
  const rows = [
    `Manual path (estimate): ${MANUAL_STEPS.length} steps, ~${minutes} min`,
    `  Flagsmith UI + IDE + terminal + GitHub`,
    `This close: ${approvals} human approvals · ${(machineMs / 1000).toFixed(1)} s machine time`,
    `  type the winner (gate #1) · merge the PR (gate #2)`,
  ];
  const w = Math.max(...rows.map((r) => r.length));
  return [
    `┌${'─'.repeat(w + 2)}┐`,
    ...rows.map((r) => `│ ${r.padEnd(w)} │`),
    `└${'─'.repeat(w + 2)}┘`,
  ];
}
