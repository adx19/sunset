import * as p from '@clack/prompts';
import { relative } from 'node:path';
import pc from 'picocolors';
import {
  BRAND,
  cliRun,
  ConfigError,
  EXIT_ERROR,
  FlagsmithClient,
  assessExperiment,
  assessmentSchema,
  cleanupStatus,
  exitCodeFor,
  loadConfig,
  findApprovedPlan,
  githubToken,
  loadCleanupRecord,
  octokitGitHub,
  resolveExperiment,
  type Assessed,
  type Experiment,
  type GitHubApi,
  type RefreshOptions,
} from '@sunset/core';
import { renderAssessment } from '../render/assess.js';

export interface AssessOptions {
  json?: boolean;
  refresh?: boolean;
}

export interface AssessDeps {
  client: FlagsmithClient;
  cwd?: string;
  now?: Date;
  out?: (s: string) => void;
  err?: (s: string) => void;
  color?: boolean;
  /** Picks one of several matches; undefined = non-interactive (ambiguity is an error). */
  select?: (choices: Experiment[]) => Promise<Experiment | null>;
  refresh?: RefreshOptions;
  /** For the cleanup status of a closed experiment (PR open / merged); null = no token. */
  github?: () => GitHubApi | null;
}

/** Interactive picker (TTY only). */
export async function selectExperiment(choices: Experiment[]): Promise<Experiment | null> {
  const picked = await p.select({
    message: 'Several experiments match. Which one?',
    options: choices.map((e) => ({
      value: e.id,
      label: e.name,
      hint: `flag ${e.feature.name} · ${e.status} · id ${e.id}`,
    })),
  });
  if (p.isCancel(picked)) return null;
  return choices.find((e) => e.id === picked) ?? null;
}

export { UsageError, resolveExperiment, type Assessed } from '@sunset/core';

/** Shared by assess, close and approve: core `assessExperiment` with refresh progress on stderr. */
export function resolveAndAssess(
  query: string,
  opts: AssessOptions,
  deps: AssessDeps,
  resolved?: Experiment,
): Promise<Assessed> {
  const err =
    deps.err ??
    ((s: string) =>
      process.stderr.write(`${s}
`));
  return assessExperiment(
    query,
    opts,
    { ...deps, ...(!opts.json && { progress: (l: string) => err(pc.dim(l)) }) },
    resolved,
  );
}

/** User-facing message for an error; `known` = expected failure (no stack needed). */
export function errorMessage(e: unknown): string {
  let msg = e instanceof Error ? e.message : String(e);
  if (e instanceof ConfigError)
    msg += `
Run: ${cliRun('doctor')}`;
  return msg;
}

/** Runs `assess` and returns the exit code (0 SHIP/KEEP_CONTROL · 2 KEEP_RUNNING · 3 INVESTIGATE · 1 error). */
export async function runAssess(
  query: string,
  opts: AssessOptions,
  deps: AssessDeps,
): Promise<number> {
  const out =
    deps.out ??
    ((s: string) =>
      process.stdout.write(`${s}
`));
  const err =
    deps.err ??
    ((s: string) =>
      process.stderr.write(`${s}
`));
  try {
    const exp = await resolveExperiment(query, opts, deps);
    if (exp.status === 'completed') return await assessCompleted(exp, opts, deps, out);
    const {
      snapshot,
      snapshotPath: path,
      verdict,
      config,
      notes,
    } = await resolveAndAssess(query, opts, deps, exp);
    if (opts.json) {
      for (const n of notes) err(n);
      out(JSON.stringify(assessmentSchema.parse({ verdict, snapshot }), null, 2));
    } else {
      out(
        renderAssessment(
          {
            snapshot,
            verdict,
            config,
            notes,
            snapshotPath: path && relative(deps.cwd ?? process.cwd(), path),
          },
          { color: deps.color ?? false },
        ),
      );
    }
    return exitCodeFor(verdict.kind);
  } catch (e) {
    const msg = errorMessage(e);
    if (opts.json) out(JSON.stringify({ error: msg }));
    else err(pc.red(msg));
    return EXIT_ERROR;
  }
}

/**
 * A completed experiment gets no verdict: its allocations were rewritten by the ship (100/0/0), so
 * the checks would be meaningless. Closed by us → what shipped and where the cleanup stands (exit 0);
 * otherwise → exit 2.
 */
async function assessCompleted(
  exp: Experiment,
  opts: AssessOptions,
  deps: AssessDeps,
  out: (s: string) => void,
): Promise<number> {
  const c = pc.createColors(deps.color ?? false);
  const cwd = deps.cwd ?? process.cwd();
  const a = findApprovedPlan(exp.id, { cwd });
  const title = `${exp.name} · flag ${exp.feature.name} · completed`;
  if (!a) {
    if (opts.json)
      out(
        JSON.stringify(
          { experiment: { id: exp.id, name: exp.name, status: exp.status }, closed: null },
          null,
          2,
        ),
      );
    else out(`${c.bold(title)}\nCompleted outside ${BRAND.name}: no verdict.`);
    return 2;
  }
  const date = (a.shippedAt ?? a.approvedAt).slice(0, 10);
  const record = loadCleanupRecord(a.plan.id, cwd);
  const cleanup = await cleanupStatus(record, deps.github?.() ?? null);
  if (opts.json)
    out(
      JSON.stringify(
        {
          experiment: { id: exp.id, name: exp.name, status: exp.status },
          closed: {
            winner: a.plan.winner,
            planId: a.plan.id,
            shippedAt: a.shippedAt,
            approvedBy: a.approvedBy,
            cleanup: record,
            cleanupStatus: cleanup,
          },
        },
        null,
        2,
      ),
    );
  else
    out(
      [
        c.bold(title),
        c.green(`Closed: shipped ${a.plan.winner.slug} on ${date} (plan ${a.plan.id})`),
        `Cleanup: ${cleanup}`,
      ].join('\n'),
    );
  return 0;
}

export async function assessCommand(query: string, opts: AssessOptions): Promise<void> {
  let client: FlagsmithClient;
  try {
    client = FlagsmithClient.fromConfig(loadConfig());
  } catch (e) {
    const msg = `${(e as Error).message}\nRun: ${cliRun('doctor')}`;
    if (opts.json) process.stdout.write(`${JSON.stringify({ error: msg })}\n`);
    else console.error(pc.red(msg));
    process.exitCode = EXIT_ERROR;
    return;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  process.exitCode = await runAssess(query, opts, {
    client,
    color: pc.isColorSupported,
    ...(interactive && { select: selectExperiment }),
    github: () => {
      const t = githubToken();
      return t ? octokitGitHub(t) : null;
    },
  });
}
