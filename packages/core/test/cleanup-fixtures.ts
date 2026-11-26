import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUDIT_FILE,
  DEFAULT_PROJECT_CONFIG as C,
  PLAN_DIR,
  assess,
  buildClosePlan,
  experimentSchema,
  exposuresResponseSchema,
  flagStateSchema,
  mapSnapshot,
  metricListSchema,
  resultsResponseSchema,
  savePlan,
  type AuditEntry,
  type ClosePlan,
  type GitHubApi,
} from '../src/index.js';
import { REF, checkout, removeCopies } from './demo-copy.js';

/** Shared by the core and CLI cleanup tests: the shipped checkout_button plan, its audit, repos. */

const fx = (f: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/clean', `${f}.json`), 'utf8'));
const NOW = new Date('2026-11-26T09:36:00.000Z');

/** The recorded checkout_button experiment → SHIP buy_now (Variant_1). */
export function fixturePlan(id = 'sunset-a0dc', now = NOW): ClosePlan {
  const s = mapSnapshot(
    {
      experiment: experimentSchema.parse(fx('experiment')),
      results: resultsResponseSchema.parse(fx('results')),
      exposures: exposuresResponseSchema.parse(fx('exposures')),
      metrics: metricListSchema.parse(fx('metrics')).results,
    },
    { now },
  );
  const before = flagStateSchema.parse({
    environment_default: {
      enabled: true,
      value: { type: 'string', value: 'Checkout' },
      variants: [
        { id: 2, weight: 0 },
        { id: 3, weight: 0 },
      ],
    },
    segment_overrides: [],
  });
  return buildClosePlan({
    snapshot: s,
    verdict: assess(s, C),
    before,
    paths: { rollout: '/r/', complete: '/c/', flag: '/f/' },
    now,
    id,
  });
}

const entry = (
  planId: string,
  action: AuditEntry['action'],
  ts: string,
  extra: Partial<AuditEntry> = {},
): AuditEntry => ({
  ts,
  planId,
  experimentId: 2,
  actor: 'adx19',
  action,
  ...extra,
});

export function shippedAudit(planId: string): AuditEntry[] {
  return [
    entry(planId, 'approve', '2026-11-26T09:36:34.863Z', {
      detail: { typed: 'buy_now', memo: 'memo.md' },
    }),
    entry(planId, 'freeze-evidence', '2026-11-26T09:36:35.762Z', {
      detail: { snapshotHash: '900c160e218e6e460e25' },
    }),
    entry(planId, 'rollout', '2026-11-26T09:36:36.518Z', {
      request: { method: 'PATCH', path: '/api/v1/environments/{env}/experiments/2/rollout/' },
      responseStatus: 200,
    }),
    entry(planId, 'complete', '2026-11-26T09:36:36.991Z', {
      request: { method: 'POST', path: '/api/v1/environments/{env}/experiments/2/complete/' },
      responseStatus: 200,
    }),
    entry(planId, 'update-flag', '2026-11-26T09:36:37.868Z', {
      request: { method: 'PATCH', path: '/api/__future__/environments/{env}/features/2/' },
      responseStatus: 200,
    }),
    entry(planId, 'verify', '2026-11-26T09:36:40.074Z', {
      detail: { total: 100, passed: 100, random: 50, known: 50 },
    }),
  ];
}

const temps: string[] = [];
export const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
export function removeTemps(): void {
  removeCopies();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
}
export function workspace(plans: ClosePlan[], audit: AuditEntry[]): string {
  const cwd = tempDir('ws-');
  for (const p of plans) savePlan(p, cwd);
  mkdirSync(join(cwd, PLAN_DIR, '..'), { recursive: true });
  writeFileSync(join(cwd, AUDIT_FILE), audit.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(join(cwd, 'memo.md'), MEMO);
  return cwd;
}

export const MEMO = `# Decision memo: checkout_button

## TL;DR

The rules say ship buy_now.

## Evidence

| Variant | Identities | Rate |
|---|---|---|
| control | 526 | 7.4% |
| buy_now (Variant_1) | 483 | 12.8% |

### Guardrails (judged for buy_now (Variant_1))

| Guardrail | Status |
|---|---|
| refund_request | ⚠ not enough data to evaluate |

## Risks & caveats

- Short runtime (0 of 7 days): results may still move

## Recommendation

Ship buy_now (Variant_1).
`;

/** A copy of the demo at baseline, committed, with an origin that is a local bare repo (via insteadOf). */

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const URL_ = 'https://github.com/acme/shop.git';

export function demoRepo(): { repo: string; bare: string } {
  const repo = checkout(REF);
  const bare = tempDir('bare-');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', URL_);
  git(repo, 'config', `url.${bare.replace(/\\/g, '/')}.insteadOf`, URL_);
  git(repo, 'push', '-q', 'origin', 'main');
  return { repo, bare };
}

export function fakeGitHub() {
  const calls: string[] = [];
  const opened: { title: string; body: string; head: string; base: string; labels: string[] }[] =
    [];
  const gh: GitHubApi = {
    defaultBranch: async () => 'main',
    ensureLabels: async (_r, labels) => {
      calls.push(`labels ${labels.map((l) => l.name).join(',')}`);
      return [];
    },
    openPullRequest: async (r, pr) => {
      opened.push(pr);
      calls.push(`pr ${r.owner}/${r.name} ${pr.head} → ${pr.base}`);
      return { number: 1, url: 'https://github.com/acme/shop/pull/1' };
    },
    getPullRequest: async () => ({
      state: 'open',
      merged: false,
      mergedAt: null,
      url: '',
      base: 'main',
    }),
  };
  return { gh, calls, opened };
}
