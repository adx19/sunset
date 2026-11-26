import * as p from '@clack/prompts';
import { relative } from 'node:path';
import pc from 'picocolors';
import {
  BRAND,
  ConfigError,
  EXIT_ERROR,
  FlagsmithClient,
  assess,
  assessmentSchema,
  buildSnapshot,
  exitCodeFor,
  loadConfig,
  loadProjectConfig,
  matchExperiments,
  refreshResultsAndWait,
  type Experiment,
  type ExperimentSnapshot,
  type ProjectConfig,
  type RefreshOptions,
  type Verdict,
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

export class UsageError extends Error {}

export interface Assessed {
  experiment: Experiment;
  snapshot: ExperimentSnapshot;
  snapshotPath: string | null;
  verdict: Verdict;
  config: ProjectConfig;
  /** Refresh notes (rate-limited, timeout) to show next to the results. */
  notes: string[];
}

/** Shared by assess and close: resolve → (refresh) → snapshot (cached results) → verdict. */
export async function resolveAndAssess(
  query: string,
  opts: AssessOptions,
  deps: AssessDeps,
): Promise<Assessed> {
  const err =
    deps.err ??
    ((s: string) =>
      process.stderr.write(`${s}
`));
  const { config } = loadProjectConfig(deps.cwd);
  const all = await deps.client.listExperiments();
  const matches = matchExperiments(all, query);
  let exp: Experiment | undefined = matches[0];
  if (!matches.length)
    throw new UsageError(
      `No experiment matches "${query}". Known: ${all.map((e) => `${e.name} (flag ${e.feature.name}, id ${e.id})`).join(', ') || 'none'}`,
    );
  if (matches.length > 1) {
    const list = matches.map((e) => `${e.name} (flag ${e.feature.name}, id ${e.id})`).join(', ');
    if (opts.json || !deps.select)
      throw new UsageError(`"${query}" is ambiguous: ${list}. Pass the id.`);
    const picked = await deps.select(matches);
    if (!picked) throw new UsageError('Cancelled.');
    exp = picked;
  }

  const notes: string[] = [];
  if (opts.refresh) {
    if (!opts.json) err(pc.dim('Asking Flagsmith to recompute results (up to 90 s)…'));
    const r = await refreshResultsAndWait(deps.client, exp!.id, deps.refresh);
    const asOf = r.asOf ?? 'never';
    if (r.status === 'rate-limited')
      notes.push(
        `Flagsmith says it is too soon to refresh${r.retryAfter !== undefined ? ` (retry in ${r.retryAfter} s)` : ''}; results as of ${asOf}`,
      );
    else if (r.status === 'timeout')
      notes.push(`No new results within 90 s; results as of ${asOf}`);
    else if (!opts.json) err(pc.dim(`Results refreshed (as of ${asOf}).`));
  }

  const { snapshot, path } = await buildSnapshot(deps.client, exp!.id, {
    primaryMetric: config.primaryMetric,
    ...(deps.cwd !== undefined && { cwd: deps.cwd }),
    ...(deps.now && { now: deps.now }),
  });
  return {
    experiment: exp!,
    snapshot,
    snapshotPath: path,
    verdict: assess(snapshot, config),
    config,
    notes,
  };
}

/** User-facing message for an error; `known` = expected failure (no stack needed). */
export function errorMessage(e: unknown): string {
  let msg = e instanceof Error ? e.message : String(e);
  if (e instanceof ConfigError)
    msg += `
Run: ${BRAND.cli} doctor`;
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
    const {
      snapshot,
      snapshotPath: path,
      verdict,
      config,
      notes,
    } = await resolveAndAssess(query, opts, deps);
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

export async function assessCommand(query: string, opts: AssessOptions): Promise<void> {
  let client: FlagsmithClient;
  try {
    client = FlagsmithClient.fromConfig(loadConfig());
  } catch (e) {
    const msg = `${(e as Error).message}\nRun: ${BRAND.cli} doctor`;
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
  });
}
