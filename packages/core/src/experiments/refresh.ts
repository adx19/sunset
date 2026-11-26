import { FlagsmithApiError, type FlagsmithClient } from '../flagsmith/client.js';

export interface RefreshOutcome {
  /** updated: new `as_of` seen · rate-limited: Flagsmith said "too soon" · timeout: no new `as_of` in time. */
  status: 'updated' | 'rate-limited' | 'timeout';
  previousAsOf: string | null;
  asOf: string | null;
  /** Seconds from Retry-After on a 429. */
  retryAfter?: number;
}

export interface RefreshOptions {
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const is429 = (e: unknown): e is FlagsmithApiError =>
  e instanceof FlagsmithApiError && e.status === 429;

const asOfOf = async (client: FlagsmithClient, id: number) =>
  (await client.getResults(id)).results?.as_of ?? null;

/**
 * Asks Flagsmith to recompute results (and exposures), then polls until results `as_of` changes.
 * Both refresh endpoints are rate-limited per experiment (429 + Retry-After): a 429 on results
 * returns `rate-limited` at once so the caller falls back to the cached results; a 429 on
 * exposures is ignored (cached exposures are used). Other errors propagate.
 */
export async function refreshResultsAndWait(
  client: FlagsmithClient,
  id: number,
  opts: RefreshOptions = {},
): Promise<RefreshOutcome> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const pollMs = opts.pollMs ?? 3_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  const previousAsOf = await asOfOf(client, id);
  try {
    await client.refreshResults(id);
  } catch (e) {
    if (!is429(e)) throw e;
    return {
      status: 'rate-limited',
      previousAsOf,
      asOf: previousAsOf,
      ...(e.retryAfter !== undefined && { retryAfter: e.retryAfter }),
    };
  }
  try {
    await client.refreshExposures(id);
  } catch (e) {
    if (!is429(e)) throw e;
  }

  const start = now();
  let asOf = previousAsOf;
  while (now() - start < timeoutMs) {
    await sleep(pollMs);
    asOf = await asOfOf(client, id);
    if (asOf !== null && asOf !== previousAsOf) return { status: 'updated', previousAsOf, asOf };
  }
  return { status: 'timeout', previousAsOf, asOf };
}
