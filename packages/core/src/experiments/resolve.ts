/** Minimal shape needed to match an experiment by id, name or flag name. */
export interface MatchableExperiment {
  id: number;
  name: string;
  feature: { name: string };
}

/**
 * Experiments matching `query`: an exact id wins outright; else exact (case-insensitive) name or
 * flag-name matches; else substring matches on either. Order follows the input list. Several
 * results → the caller asks the user (or fails when non-interactive).
 */
export function matchExperiments<T extends MatchableExperiment>(exps: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  if (/^\d+$/.test(q)) {
    const byId = exps.filter((e) => e.id === Number(q));
    if (byId.length) return byId;
  }
  const exact = exps.filter(
    (e) => e.name.toLowerCase() === q || e.feature.name.toLowerCase() === q,
  );
  if (exact.length) return exact;
  return exps.filter(
    (e) => e.name.toLowerCase().includes(q) || e.feature.name.toLowerCase().includes(q),
  );
}
