import { resolve } from 'node:path';
import pc from 'picocolors';
import {
  BRAND,
  CleanupError,
  EXIT_ERROR,
  FlagsmithClient,
  formatStep,
  findApprovedPlan,
  githubToken,
  loadCleanupRecord,
  loadConfig,
  loadProjectConfig,
  octokitGitHub,
  openAuditLog,
  runCleanup,
  runFinalize,
  timeSavedBox,
  type ApprovedPlan,
  type AuditLog,
  type CleanupRecord,
  type CodemodReport,
  type Experiment,
  type GitHubApi,
} from '@sunset/core';
import { renderReport } from '../render/cleanup.js';
import { errorMessage, resolveExperiment, selectExperiment, type AssessDeps } from './assess.js';

type Colors = ReturnType<typeof pc.createColors>;

export interface CleanupCliOptions {
  repo?: string;
  plan?: string;
  dryRun?: boolean;
}

export interface CleanupCliDeps {
  cwd: string;
  out: (s: string) => void;
  c: Colors;
  /** null = no token (a live cleanup is refused before anything changes). */
  github: () => GitHubApi | null;
  audit?: (a: ApprovedPlan) => AuditLog;
}

/** `--repo`, else `targetRepo` in the project config, else `../<slug>-demo` (relative to cwd). */
export function targetRepo(cwd: string, flag?: string): string {
  if (flag) return resolve(cwd, flag);
  const { config } = loadProjectConfig(cwd);
  return resolve(cwd, config.targetRepo ?? `../${BRAND.slug}-demo`);
}

/**
 * The code half, shared by `close` (after a ship) and `clean`: codemod → verify gate → PR.
 * Exit 0 PR opened / dry run / nothing to clean · 1 gate failed or error.
 */
export async function cleanupApproved(
  approved: ApprovedPlan,
  opts: CleanupCliOptions,
  deps: CleanupCliDeps,
): Promise<number> {
  const { out, c, cwd } = deps;
  const plan = approved.plan;
  const repoPath = targetRepo(cwd, opts.repo);
  const { config } = loadProjectConfig(cwd);
  out(
    c.bold(
      `Code cleanup: keep ${plan.winner.display}, remove ${plan.losers.map((l) => l.display).join(', ')} · plan ${plan.id} · ${repoPath}`,
    ),
  );
  const github = opts.dryRun ? null : deps.github();
  const audit = opts.dryRun
    ? undefined
    : (
        deps.audit ??
        ((a: ApprovedPlan) =>
          openAuditLog({ planId: a.plan.id, experimentId: a.plan.experimentId, cwd }))
      )(approved);
  const r = await runCleanup(
    { approved, repoPath, verify: config.verify, cwd, dryRun: Boolean(opts.dryRun) },
    {
      github,
      ...(audit && { audit }),
      progress: (l) => out(c.dim(l)),
      onGateStep: (s) => {
        const line = `  ${formatStep(s)}`;
        out(
          s.status === 'passed'
            ? c.green(line)
            : s.status === 'skipped'
              ? c.dim(line)
              : c.red(line),
        );
      },
    },
  );
  out(renderReport(r.report, c).join('\n'));
  const secs = `${(r.machineMs / 1000).toFixed(1)} s`;
  switch (r.status) {
    case 'dry-run':
      out(c.bold(`Dry run (${secs}): nothing was changed.`));
      return 0;
    case 'nothing-to-clean':
      out(`No code reads ${plan.flag.name}: nothing to clean (${secs}).`);
      return 0;
    case 'gate-failed': {
      const failed = r.gate.steps.find((s) => s.status === 'failed' || s.status === 'timeout')!;
      out(c.red(c.bold(`✗ Verify gate failed at "${failed.command}": no pull request.`)));
      for (const l of failed.tail) out(c.dim(`  │ ${l}`));
      out(
        `The cleanup is kept on the local branch ${c.bold(r.branch)} (not pushed). Inspect: git -C ${repoPath} checkout ${r.branch}`,
      );
      return EXIT_ERROR;
    }
    case 'pr-open':
      out(c.green(c.bold(`✓ Pull request opened: ${r.pr.url}`)));
      out(c.dim(`  ${r.gate.steps.map(formatStep).join(' · ')} · ${secs} machine time`));
      out(
        `Review and merge it (gate #2), then run: ${c.bold(`${BRAND.cli} finalize ${plan.flag.name}`)}`,
      );
      return 0;
  }
}

/** Approved plan for a completed experiment, or a clear refusal. */
export function approvedOrRefuse(exp: Experiment, cwd: string, planId?: string): ApprovedPlan {
  const a = findApprovedPlan(exp.id, { cwd, ...(planId && { planId }) });
  if (!a)
    throw new CleanupError(
      `No approved ${BRAND.name} plan for ${exp.name} (experiment #${exp.id}). The cleanup only uses the winner a human approved in \`${BRAND.cli} close\`; it never re-assesses a ${exp.status} experiment. Nothing was changed.`,
    );
  return a;
}

export interface CleanDeps extends AssessDeps {
  github: () => GitHubApi | null;
  audit?: (a: ApprovedPlan) => AuditLog;
}

/** `clean <experiment>`: code only, from the approved plan. */
export async function runClean(
  query: string,
  opts: CleanupCliOptions,
  deps: CleanDeps,
): Promise<number> {
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s: string) => process.stderr.write(`${s}\n`));
  const c = pc.createColors(deps.color ?? false);
  const cwd = deps.cwd ?? process.cwd();
  try {
    const exp = await resolveExperiment(query, {}, deps);
    const approved = approvedOrRefuse(exp, cwd, opts.plan);
    return await cleanupApproved(approved, opts, {
      cwd,
      out,
      c,
      github: deps.github,
      ...(deps.audit && { audit: deps.audit }),
    });
  } catch (e) {
    err(c.red(errorMessage(e)));
    return EXIT_ERROR;
  }
}

export interface FinalizeDeps extends AssessDeps {
  github: () => GitHubApi | null;
  audit?: (a: ApprovedPlan) => AuditLog;
}

/**
 * `finalize <experiment>`: PR merged → default branch has 0 reads → archive the flag.
 * Exit 0 archived (or already) · 2 PR not merged yet · 1 error / reads remain.
 */
export async function runFinalizeCli(
  query: string,
  opts: { plan?: string },
  deps: FinalizeDeps,
): Promise<number> {
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s: string) => process.stderr.write(`${s}\n`));
  const c = pc.createColors(deps.color ?? false);
  const cwd = deps.cwd ?? process.cwd();
  try {
    const exp = await resolveExperiment(query, {}, deps);
    const approved = approvedOrRefuse(exp, cwd, opts.plan);
    const record = loadCleanupRecord(approved.plan.id, cwd);
    if (!record)
      throw new CleanupError(
        `No cleanup for plan ${approved.plan.id} yet: run ${BRAND.cli} clean ${approved.plan.flag.name} first.`,
      );
    const github = deps.github();
    if (!github)
      throw new CleanupError(
        'No GitHub token: set GITHUB_TOKEN in .env or log in with `gh auth login`.',
      );
    const audit = (
      deps.audit ??
      ((a: ApprovedPlan) =>
        openAuditLog({ planId: a.plan.id, experimentId: a.plan.experimentId, cwd }))
    )(approved);
    const r = await runFinalize(
      approved,
      record,
      { cwd },
      {
        github,
        client: deps.client,
        audit,
        progress: (l) => out(c.dim(l)),
      },
    );
    switch (r.status) {
      case 'not-merged':
        out(
          c.yellow(
            `PR ${r.url} is ${r.prState === 'open' ? 'not merged yet' : 'closed without merge'}. Nothing was changed.`,
          ),
        );
        return 2;
      case 'sites-remain':
        out(
          c.red(
            `${r.base} still reads ${approved.plan.flag.name} in ${r.sites} place(s); the flag stays live. Nothing was changed.`,
          ),
        );
        for (const u of r.unhandled) out(c.red(`  ${u.file}:${u.line} ${u.snippet}`));
        return EXIT_ERROR;
      case 'already-archived':
        out(`${approved.plan.flag.name} was already archived on ${r.record.archivedAt}.`);
        return 0;
      case 'archived':
        out(
          c.green(
            c.bold(
              `✓ ${approved.plan.flag.name} archived in Flagsmith (HTTP ${r.httpStatus}); no code reads it any more.`,
            ),
          ),
        );
        out(timeSavedBox(r.machineMs).join('\n'));
        return 0;
    }
  } catch (e) {
    err(c.red(errorMessage(e)));
    return EXIT_ERROR;
  }
}

// ── commander actions ──

function liveDeps() {
  const config = loadConfig();
  const client = FlagsmithClient.fromConfig(config);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    client,
    color: pc.isColorSupported,
    ...(interactive && { select: selectExperiment }),
    github: () => {
      const t = githubToken();
      return t ? octokitGitHub(t) : null;
    },
  };
}

export async function cleanCommand(query: string, opts: CleanupCliOptions): Promise<void> {
  try {
    process.exitCode = await runClean(query, opts, liveDeps());
  } catch (e) {
    console.error(pc.red(errorMessage(e)));
    process.exitCode = EXIT_ERROR;
  }
}

export async function finalizeCommand(query: string, opts: { plan?: string }): Promise<void> {
  try {
    process.exitCode = await runFinalizeCli(query, opts, liveDeps());
  } catch (e) {
    console.error(pc.red(errorMessage(e)));
    process.exitCode = EXIT_ERROR;
  }
}
