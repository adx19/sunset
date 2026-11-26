// Records real Admin API responses as test fixtures.
// Usage: npm run record-fixtures -- --scenario clean --experiment checkout_button [--timeout 900]
// Refreshes exposures + results, polls until both are recomputed after the refresh, then saves the
// raw JSON (experiment, results, exposures, metrics) to packages/core/test/fixtures/<scenario>/.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  FlagsmithApiError,
  FlagsmithClient,
  loadConfig,
  loadDotEnv,
} from '../packages/core/src/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_WAIT_S = 300; // refresh endpoints are rate-limited (~5 min)

type Computed = {
  as_of?: string | null;
  refresh_requested_at?: string | null;
  last_error_at?: string | null;
} | null;

/** POST a refresh; on 429 wait (Retry-After or 5 min) and try again until the deadline. */
async function refresh(name: string, fn: () => Promise<unknown>, deadline: number): Promise<void> {
  for (;;) {
    try {
      await fn();
      console.log(`  ${name}: refresh requested`);
      return;
    } catch (err) {
      if (!(err instanceof FlagsmithApiError) || err.status !== 429) throw err;
      const waitS = err.retryAfter ?? DEFAULT_WAIT_S;
      if (Date.now() + waitS * 1000 > deadline)
        throw new Error(`${name}: rate-limited past --timeout`);
      console.log(`  ${name}: rate-limited, waiting ${waitS}s`);
      await sleep(waitS * 1000);
    }
  }
}

/** Poll until `as_of` is at or after the refresh request (the server sets both). */
async function poll<T>(
  name: string,
  get: () => Promise<T>,
  pick: (r: T) => Computed,
  since: number,
  deadline: number,
): Promise<T> {
  for (;;) {
    const res = await get();
    const c = pick(res);
    const asOf = c?.as_of ? Date.parse(c.as_of) : NaN;
    if (c && asOf >= since - 1000) {
      console.log(`  ${name}: computed as_of ${c.as_of}`);
      return res;
    }
    if (c?.last_error_at && Date.parse(c.last_error_at) >= since) {
      throw new Error(`${name}: computation failed (last_error_at ${c.last_error_at})`);
    }
    if (Date.now() > deadline) throw new Error(`${name}: not computed before --timeout`);
    await sleep(3000);
  }
}

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      scenario: { type: 'string' },
      experiment: { type: 'string' },
      timeout: { type: 'string', default: '900' },
    },
  });
  if (!args.scenario || !args.experiment || !/^[a-z0-9_-]+$/.test(args.scenario)) {
    throw new Error('usage: --scenario <name> --experiment <id|name> [--timeout <s>]');
  }
  loadDotEnv(root);
  const client = FlagsmithClient.fromConfig(loadConfig());
  const deadline = Date.now() + Number(args.timeout) * 1000;

  const exps = await client.listExperiments();
  const exp = exps.find((e) => String(e.id) === args.experiment || e.name === args.experiment);
  if (!exp)
    throw new Error(
      `experiment "${args.experiment}" not found (${exps.map((e) => e.name).join(', ')})`,
    );
  console.log(
    `Recording "${args.scenario}" from experiment ${exp.id} (${exp.name}, ${exp.status})`,
  );

  const since = Date.now();
  await refresh('exposures', () => client.refreshExposures(exp.id), deadline);
  await refresh('results', () => client.refreshResults(exp.id), deadline);
  const exposures = await poll(
    'exposures',
    () => client.getExposures(exp.id),
    (r) => r.exposures as Computed,
    since,
    deadline,
  );
  const results = await poll(
    'results',
    () => client.getResults(exp.id),
    (r) => r.results as Computed,
    since,
    deadline,
  );

  // Raw responses (unparsed) so the schemas are tested against exactly what the server sent.
  const raw = {
    experiment: await client.request('GET', `${client.env}/experiments/${exp.id}/`),
    results,
    exposures,
    metrics: await client.request('GET', `${client.env}/experiment-metrics/`),
  };
  const dir = join(root, 'packages', 'core', 'test', 'fixtures', args.scenario);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(raw)) {
    writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(body, null, 2)}\n`);
  }
  console.log(`Saved ${Object.keys(raw).length} files to ${dir}`);
}

main().catch((err: unknown) => {
  console.error((err as Error).message);
  process.exit(1);
});
