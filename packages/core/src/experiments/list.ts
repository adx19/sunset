import type { FlagsmithClient } from '../flagsmith/client.js';
import type { ExperimentStatus, ResultsResponse } from '../flagsmith/schemas.js';
import { ageDays, glanceResults, primaryMetric, type TopVariant } from './summary.js';

export interface ExperimentRow {
  id: number;
  name: string;
  flag: string;
  status: ExperimentStatus;
  primaryMetric: string | null;
  /** Identities in the results (null until results are computed). */
  enrolled: number | null;
  top: TopVariant | null;
  srmPValue: number | null;
  ageDays: number;
  /** Set when results could not be read. */
  resultsError?: string;
}

/** One row per experiment (shared by `list` and the MCP server). Reads cached results only. */
export async function listExperimentRows(
  client: FlagsmithClient,
  now: Date = new Date(),
): Promise<ExperimentRow[]> {
  const exps = await client.listExperiments();
  return Promise.all(
    exps.map(async (e) => {
      let res: ResultsResponse | null = null;
      let resultsError: string | undefined;
      try {
        res = await client.getResults(e.id);
      } catch (err) {
        resultsError = (err as Error).message;
      }
      const g = glanceResults(e, res);
      const row: ExperimentRow = {
        id: e.id,
        name: e.name,
        flag: e.feature.name,
        status: e.status,
        primaryMetric: primaryMetric(e)?.metric_name ?? null,
        enrolled: g.enrolled,
        top: g.top,
        srmPValue: g.srmPValue,
        ageDays: ageDays(e, now),
      };
      if (resultsError) row.resultsError = resultsError;
      return row;
    }),
  );
}
