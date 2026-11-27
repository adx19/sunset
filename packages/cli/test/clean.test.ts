import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadCleanupRecord, saveCleanupRecord, type GitHubApi } from '@sunset/core';
import { runAssess } from '../src/commands/assess.js';
import { runClean, runFinalizeCli } from '../src/commands/clean.js';
import { runClose } from '../src/commands/close.js';
import { fakeFlagsmith } from '../../core/test/fake-flagsmith.js';
import {
  demoRepo,
  fixturePlan,
  git,
  removeTemps,
  shippedAudit,
  workspace,
} from '../../core/test/cleanup-fixtures.js';
import { REF, checkout, hasBaseline } from '../../core/test/demo-copy.js';

afterAll(removeTemps);

const plan = fixturePlan();
const BRANCH = 'sunset/checkout_button-ship-buy_now';

/** GitHub fake whose PR can be merged by the test. */
function github() {
  const pr = { merged: false, opened: 0 };
  const api: GitHubApi = {
    defaultBranch: async () => 'main',
    ensureLabels: async () => [],
    openPullRequest: async () => {
      pr.opened++;
      return { number: 7, url: 'https://github.com/acme/shop/pull/7' };
    },
    getPullRequest: async () => ({
      state: pr.merged ? 'closed' : 'open',
      merged: pr.merged,
      mergedAt: pr.merged ? '2026-11-26T12:00:00Z' : null,
      url: 'https://github.com/acme/shop/pull/7',
      base: 'main',
    }),
  };
  return { api, pr };
}

function io() {
  const out: string[] = [];
  return { out, push: (s: string) => out.push(s), text: () => out.join('\n') };
}

describe('assess on a completed experiment (no verdict: allocations are 100/0/0 after a ship)', () => {
  it('closed by us → what shipped + cleanup status, exit 0, no results read', async () => {
    const cwd = workspace([plan], shippedAudit(plan.id));
    const fs = fakeFlagsmith({ status: 'completed' });
    const o = io();
    const code = await runAssess(
      'checkout_button',
      {},
      { client: fs.client, cwd, out: o.push, err: o.push },
    );
    expect(code).toBe(0);
    expect(o.text()).toContain('Closed: shipped buy_now on 2026-11-26 (plan sunset-a0dc)');
    expect(o.text()).toContain('Cleanup: code cleanup not started');
    expect(o.text()).not.toMatch(/INVESTIGATE/);
    expect(fs.calls.some((c) => c.path.endsWith('/results/'))).toBe(false);
  });

  it('PR open / merged comes from GitHub', async () => {
    const cwd = workspace([plan], shippedAudit(plan.id));
    saveCleanupRecord(
      {
        planId: plan.id,
        experimentId: 2,
        flag: plan.flag,
        winner: 'buy_now',
        repo: { path: '/x', owner: 'acme', name: 'shop' },
        branch: BRANCH,
        base: 'main',
        commit: 'abc',
        status: 'pr-open',
        pr: { number: 7, url: 'https://github.com/acme/shop/pull/7' },
        createdAt: '2026-11-26T10:00:00Z',
        machineMs: 9000,
        mergedAt: null,
        archivedAt: null,
      },
      cwd,
    );
    const gh = github();
    const run = async () => {
      const o = io();
      await runAssess(
        'checkout_button',
        {},
        {
          client: fakeFlagsmith({ status: 'completed' }).client,
          cwd,
          out: o.push,
          err: o.push,
          github: () => gh.api,
        },
      );
      return o.text();
    };
    expect(await run()).toContain('Cleanup: PR #7 open: https://github.com/acme/shop/pull/7');
    gh.pr.merged = true;
    expect(await run()).toContain(
      'Cleanup: PR #7 merged; next: npx sunset finalize checkout_button',
    );
  });

  it('completed outside us → no verdict, exit 2', async () => {
    const cwd = workspace([], []);
    const o = io();
    const code = await runAssess(
      'checkout_button',
      {},
      { client: fakeFlagsmith({ status: 'completed' }).client, cwd, out: o.push, err: o.push },
    );
    expect(code).toBe(2);
    expect(o.text()).toContain('Completed outside SunSet: no verdict.');
  });

  it('--json carries the plan and cleanup status', async () => {
    const cwd = workspace([plan], shippedAudit(plan.id));
    const o = io();
    await runAssess(
      'checkout_button',
      { json: true },
      { client: fakeFlagsmith({ status: 'completed' }).client, cwd, out: o.push, err: o.push },
    );
    expect(JSON.parse(o.text())).toMatchObject({
      closed: {
        planId: 'sunset-a0dc',
        winner: { slug: 'buy_now' },
        cleanupStatus: 'code cleanup not started',
      },
    });
  });
});

describe('close on an experiment we already shipped', () => {
  it('reports the plan and cleanup status; no verdict, no writes, nothing asked', async () => {
    const cwd = workspace([plan], shippedAudit(plan.id));
    const fs = fakeFlagsmith({ status: 'completed' });
    const o = io();
    const code = await runClose(
      'checkout_button',
      {},
      {
        client: fs.client,
        cwd,
        out: o.push,
        err: o.push,
        llm: null,
        makeEvaluator: () => {
          throw new Error('no SDK');
        },
        knownIdentities: () => [],
      },
    );
    expect(code).toBe(0);
    expect(o.text()).toContain('closed: shipped buy_now on 2026-11-26 (plan sunset-a0dc)');
    expect(o.text()).toContain('Cleanup: code cleanup not started');
    expect(fs.writes()).toEqual([]);
  });
});

describe('clean', () => {
  it('no approved plan → refused with a clear message, exit 1', async () => {
    const cwd = workspace([fixturePlan('sunset-cccc')], []);
    const o = io();
    const code = await runClean(
      'checkout_button',
      {},
      {
        client: fakeFlagsmith({ status: 'completed' }).client,
        cwd,
        out: o.push,
        err: o.push,
        github: () => null,
      },
    );
    expect(code).toBe(1);
    expect(o.text()).toMatch(/No approved SunSet plan for checkout_button \(experiment #2\)/);
    expect(o.text()).toMatch(/never re-assesses/);
  });

  it.skipIf(!hasBaseline())(
    '--dry-run prints the codemod report and changes nothing',
    async () => {
      const repo = checkout(REF);
      const cwd = workspace([plan], shippedAudit(plan.id));
      const o = io();
      const code = await runClean(
        'checkout_button',
        { dryRun: true, repo },
        {
          client: fakeFlagsmith({ status: 'completed' }).client,
          cwd,
          out: o.push,
          err: o.push,
          github: () => null,
        },
      );
      expect(code).toBe(0);
      expect(o.text()).toContain('Flag reads: 4/4 resolved · 3 files changed · 2 deleted · −');
      expect(o.text()).toContain('D src/checkout/OneClickCheckout.tsx');
      expect(o.text()).toContain('kept analytics: src/lib/orders.ts:5');
      expect(o.text()).toContain('Comments to review (1), not edited:');
      expect(o.text()).toContain('Dry run');
      expect(readFileSync(join(repo, 'src/pages/CheckoutPage.tsx'), 'utf8')).toContain(
        'OneClickCheckout',
      );
    },
    60_000,
  );
});

describe.skipIf(!hasBaseline())('clean → merge → finalize', () => {
  it('PR, then finalize: 2 until merged, 1 while main still reads the flag, then archive + time saved', async () => {
    const { repo } = demoRepo();
    const cwd = workspace([plan], shippedAudit(plan.id));
    const fs = fakeFlagsmith({ status: 'completed' });
    const gh = github();
    const deps = (o: ReturnType<typeof io>) => ({
      client: fs.client,
      cwd,
      out: o.push,
      err: o.push,
      github: () => gh.api,
    });

    // the gate: two quick commands (the real demo gate runs in codemod-demo.test.ts)
    const cfg = join(cwd, 'sunset.config.json');
    writeFileSync(
      cfg,
      JSON.stringify({
        verify: { commands: ['node -e "process.exit(0)"', 'node -e "process.exit(0)"'] },
      }),
    );

    const c1 = io();
    expect(await runClean('checkout_button', { repo }, deps(c1))).toBe(0);
    expect(c1.text()).toContain('✓ Pull request opened: https://github.com/acme/shop/pull/7');
    expect(c1.text()).toContain(
      'Review and merge it (gate #2), then run: npx sunset finalize checkout_button',
    );
    expect(gh.pr.opened).toBe(1);

    const f1 = io();
    expect(await runFinalizeCli('checkout_button', {}, deps(f1))).toBe(2);
    expect(f1.text()).toContain('not merged yet');

    // "merged" on GitHub, but main (origin) doesn't have it yet → the rescan finds the reads
    gh.pr.merged = true;
    const f2 = io();
    expect(await runFinalizeCli('checkout_button', {}, deps(f2))).toBe(1);
    expect(f2.text()).toMatch(/main still reads checkout_button in 4 place\(s\)/);
    expect(fs.archived()).toBe(false);

    // now really merge: the branch lands on origin/main
    git(repo, 'push', '-q', 'origin', `${BRANCH}:main`);
    const f3 = io();
    expect(await runFinalizeCli('checkout_button', {}, deps(f3))).toBe(0);
    expect(f3.text()).toContain('Re-scan of main: 0 reads of checkout_button');
    expect(f3.text()).toContain('✓ checkout_button archived in Flagsmith (HTTP 200)');
    expect(f3.text()).toContain('14 steps, ~45 min');
    expect(f3.text()).toMatch(/2 human approvals · \d+\.\d s machine time/);
    expect(fs.archived()).toBe(true);
    expect(fs.writes().map((w) => [w.method, w.path, w.body])).toEqual([
      ['PATCH', '/api/v1/projects/1/features/2/', { is_archived: true }],
    ]);
    expect(loadCleanupRecord(plan.id, cwd)).toMatchObject({
      status: 'archived',
      mergedAt: '2026-11-26T12:00:00Z',
    });

    const f4 = io();
    expect(await runFinalizeCli('checkout_button', {}, deps(f4))).toBe(0);
    expect(f4.text()).toContain('already archived');
  }, 180_000);
});
