import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Experiment } from '../flagsmith/schemas.js';
import { buildSnapshot, type ExperimentSnapshot } from '../snapshot/snapshot.js';
import { loadProjectConfig, type ProjectConfig } from '../verdict/config.js';
import { assess, type Verdict } from '../verdict/verdict.js';
import { refreshResultsAndWait, type RefreshOptions } from './refresh.js';
import { matchExperiments } from './resolve.js';

/** Shared by the CLI (`assess`, `close`, `approve`) and the MCP server: resolve → snapshot → verdict. */

/** A query that matches nothing, or several experiments when nobody can pick. */
export class UsageError extends Error {
  override name = 'UsageError';
}

export interface ResolveDeps {
  client: FlagsmithClient;
  /** Picks one of several matches; undefined = non-interactive (ambiguity is an error). */
  select?: (choices: Experiment[]) => Promise<Experiment | null>;
}

const describe = (e: Experiment) => `${e.name} (flag ${e.feature.name}, id ${e.id})`;

/** Experiment by id, name or flag name (asks via `select` when ambiguous and allowed). */
export async function resolveExperiment(
  query: string,
  opts: { json?: boolean },
  deps: ResolveDeps,
): Promise<Experiment> {
  const all = await deps.client.listExperiments();
  const matches = matchExperiments(all, query);
  if (!matches.length)
    throw new UsageError(
      `No experiment matches "${query}". Known: ${all.map(describe).join(', ') || 'none'}`,
    );
  if (matches.length === 1) return matches[0]!;
  const list = matches.map(describe).join(', ');
  if (opts.json || !deps.select)
    throw new UsageError(`"${query}" is ambiguous: ${list}. Pass the id.`);
  const picked = await deps.select(matches);
  if (!picked) throw new UsageError('Cancelled.');
  return picked;
}

export interface Assessed {
  experiment: Experiment;
  snapshot: ExperimentSnapshot;
  snapshotPath: string | null;
  verdict: Verdict;
  config: ProjectConfig;
  /** Refresh notes (rate-limited, timeout) to show next to the results. */
  notes: string[];
}

export interface AssessExperimentDeps extends ResolveDeps {
  cwd?: string;
  now?: Date;
  refresh?: RefreshOptions;
  /** Progress lines (refresh started / done). */
  progress?: (line: string) => void;
}

/** resolve → (refresh) → snapshot (cached results) → verdict. Reads only. */
export async function assessExperiment(
  query: string,
  opts: { refresh?: boolean; json?: boolean },
  deps: AssessExperimentDeps,
  resolved?: Experiment,
): Promise<Assessed> {
  const { config } = loadProjectConfig(deps.cwd);
  const exp = resolved ?? (await resolveExperiment(query, opts, deps));
  const notes: string[] = [];
  if (opts.refresh) {
    deps.progress?.('Asking Flagsmith to recompute results (up to 90 s)…');
    const r = await refreshResultsAndWait(deps.client, exp.id, deps.refresh);
    const asOf = r.asOf ?? 'never';
    if (r.status === 'rate-limited')
      notes.push(
        `Flagsmith says it is too soon to refresh${r.retryAfter !== undefined ? ` (retry in ${r.retryAfter} s)` : ''}; results as of ${asOf}`,
      );
    else if (r.status === 'timeout')
      notes.push(`No new results within 90 s; results as of ${asOf}`);
    else deps.progress?.(`Results refreshed (as of ${asOf}).`);
  }
  const { snapshot, path } = await buildSnapshot(deps.client, exp.id, {
    primaryMetric: config.primaryMetric,
    ...(deps.cwd !== undefined && { cwd: deps.cwd }),
    ...(deps.now && { now: deps.now }),
  });
  return {
    experiment: exp,
    snapshot,
    snapshotPath: path,
    verdict: assess(snapshot, config),
    config,
    notes,
  };
}
