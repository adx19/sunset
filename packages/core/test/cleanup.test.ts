import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CleanupError,
  GitPreconditionError,
  codemodInputFromPlan,
  commitMessage,
  findApprovedPlan,
  loadCleanupRecord,
  parseGitHubUrl,
  prBody,
  prTitle,
  runCleanup,
  timeSavedBox,
  type ApprovedPlan,
  type CodemodReport,
} from '../src/index.js';
import {
  MEMO,
  demoRepo,
  fakeGitHub,
  fixturePlan,
  git,
  removeTemps,
  shippedAudit,
  workspace,
} from './cleanup-fixtures.js';
import { hasBaseline } from './demo-copy.js';

afterAll(removeTemps);

describe('approved plan (the cleanup never re-assesses)', () => {
  it('latest approved plan for the experiment; unapproved plans are ignored', () => {
    const a = fixturePlan('sunset-aaaa');
    const b = fixturePlan('sunset-bbbb');
    const c = fixturePlan('sunset-cccc'); // never approved
    const cwd = workspace(
      [a, b, c],
      [
        ...shippedAudit('sunset-aaaa'),
        ...shippedAudit('sunset-bbbb').map((e) => ({ ...e, ts: e.ts.replace('09:', '10:') })),
      ],
    );
    const found = findApprovedPlan(2, { cwd })!;
    expect(found.plan.id).toBe('sunset-bbbb');
    expect(found.approvedBy).toBe('adx19');
    expect(found.shippedAt).toBe('2026-11-26T10:36:37.868Z');
    expect(found.verify).toEqual({ total: 100, passed: 100, random: 50, known: 50 });
    expect(found.memoPath).toBe('memo.md');
    expect(found.audit).toHaveLength(6);
    expect(findApprovedPlan(2, { cwd, planId: 'sunset-aaaa' })!.plan.id).toBe('sunset-aaaa');
  });

  it('no approved plan → null; a named plan that is unapproved, missing or for another experiment → error', () => {
    const cwd = workspace([fixturePlan('sunset-cccc')], []);
    expect(findApprovedPlan(2, { cwd })).toBeNull();
    expect(() => findApprovedPlan(2, { cwd, planId: 'sunset-cccc' })).toThrow(/never approved/);
    expect(() => findApprovedPlan(2, { cwd, planId: 'sunset-zzzz' })).toThrow(CleanupError);
    expect(() => findApprovedPlan(7, { cwd, planId: 'sunset-cccc' })).toThrow(/not #7/);
  });

  it('codemod input: values compared in code, keys for maps, slugs for comments', () => {
    expect(codemodInputFromPlan(fixturePlan(), '/repo')).toEqual({
      repoPath: '/repo',
      flagKey: 'checkout_button',
      winnerValue: 'Buy now - free shipping',
      loserValues: ['Checkout', '1-click buy'],
      keyToValue: {
        Variant_1: 'Buy now - free shipping',
        control: 'Checkout',
        Variant_2: '1-click buy',
      },
      keyToName: { Variant_1: 'buy_now', control: 'control', Variant_2: 'one_click' },
    });
  });
});

describe('pull request text', () => {
  const plan = fixturePlan();
  const approved: ApprovedPlan = {
    plan,
    approvedAt: '2026-11-26T09:36:34.863Z',
    approvedBy: 'adx19',
    shippedAt: '2026-11-26T09:36:37.868Z',
    verify: { total: 100, passed: 100, random: 50, known: 50 },
    memoPath: 'memo.md',
    audit: shippedAudit(plan.id),
  };
  const report: CodemodReport = {
    flagKey: 'checkout_button',
    winner: { key: 'Variant_1', value: 'Buy now - free shipping' },
    sitesFound: 4,
    sitesHandled: 4,
    unhandled: [],
    filesChanged: [
      'src/components/CheckoutButton.tsx',
      'src/lib/pricing.ts',
      'src/pages/CheckoutPage.tsx',
    ],
    filesDeleted: ['src/checkout/ClassicCheckout.tsx', 'src/checkout/OneClickCheckout.tsx'],
    linesRemoved: 58,
    linesAdded: 2,
    keptAnalytics: [
      {
        file: 'src/lib/orders.ts',
        line: 5,
        snippet: "flagsmith.trackEvent('purchase', { value: total })",
      },
    ],
    commentsToReview: [
      {
        file: 'src/lib/pricing.ts',
        line: 3,
        text: 'Order total. The 1-click variant waives the shipping fee.',
        mentions: ['1-click'],
      },
    ],
    applied: [
      { rule: 'ternary', file: 'src/components/CheckoutButton.tsx', line: 7 },
      { rule: 'variant-map', file: 'src/pages/CheckoutPage.tsx', line: 17 },
      { rule: 'dead-files', file: 'src/checkout/ClassicCheckout.tsx', line: 1 },
    ],
    formatting: 'detected (single quotes, width 100)',
  };
  const gate = {
    ok: true,
    durationMs: 9300,
    steps: [
      {
        command: 'npm run typecheck',
        label: 'typecheck',
        status: 'passed' as const,
        durationMs: 3100,
        exitCode: 0,
        tail: [],
      },
      {
        command: 'npm test -- --run',
        label: 'test',
        status: 'passed' as const,
        durationMs: 3900,
        exitCode: 0,
        tail: [],
      },
      {
        command: 'npm run build',
        label: 'build',
        status: 'passed' as const,
        durationMs: 2300,
        exitCode: 0,
        tail: [],
      },
    ],
  };

  it('title and commit message', () => {
    expect(prTitle(plan)).toBe('🌅 Ship buy_now: checkout_button experiment #2');
    expect(commitMessage(plan)).toBe(
      'refactor: removed losing variants of checkout_button (experiment #2, shipped buy_now)',
    );
  });

  it('body: verdict, evidence, Flagsmith + 100/100, cleanup, comments, gate, audit, finalize', async () => {
    const body = prBody({ approved, memo: MEMO, report, gate });
    await expect(body).toMatchFileSnapshot('./codemod-expected/pr-body.md');
    for (const s of [
      '## Evidence',
      '## Flagsmith changes',
      '**100/100 verified**',
      '## Code cleanup',
      '### Comments to review (1)',
      '## Verify gate',
      'typecheck ✓ 3.1s',
      '## Audit trail',
      'finalize checkout_button',
    ])
      expect(body).toContain(s);
    expect(body).not.toMatch(/environments\/[A-Za-z0-9]{10,}/); // no env key
  });

  it('body without a memo falls back to the checks table; unhandled sites get their own table', () => {
    const body = prBody({
      approved: { ...approved, memoPath: null },
      memo: null,
      report: {
        ...report,
        unhandled: [
          {
            file: 'src/x.ts',
            line: 9,
            snippet: 'track(flag.value)',
            reason: 'value passed to a function',
          },
        ],
      },
      gate,
    });
    expect(body).toContain('| Sample ratio (SRM) | pass |');
    expect(body).toContain('### ⚠ Not handled (1)');
    expect(body).toContain('value passed to a function');
  });

  it('time-saved box', () => {
    const box = timeSavedBox(41_200);
    expect(box.join('\n')).toContain('14 steps, ~45 min');
    expect(box.join('\n')).toContain('2 human approvals · 41.2 s machine time');
  });

  it('parses GitHub remotes', () => {
    expect(parseGitHubUrl('https://github.com/adx19/sunset-demo.git')).toEqual({
      owner: 'adx19',
      name: 'sunset-demo',
    });
    expect(parseGitHubUrl('git@github.com:adx19/sunset-demo.git')).toEqual({
      owner: 'adx19',
      name: 'sunset-demo',
    });
    expect(parseGitHubUrl('https://gitlab.com/a/b.git')).toBeNull();
  });
});

describe.skipIf(!hasBaseline())('runCleanup on the demo', () => {
  const plan = fixturePlan();
  const approvedIn = (cwd: string) => findApprovedPlan(2, { cwd })!;
  const ok = { commands: ['node -e "process.exit(0)"'], timeoutSec: 60 };

  it('branch → codemod → gate → one commit → push → PR; back on main', async () => {
    const { repo, bare } = demoRepo();
    const cwd = workspace([plan], shippedAudit(plan.id));
    const { gh, calls, opened } = fakeGitHub();
    const r = await runCleanup(
      { approved: approvedIn(cwd), repoPath: repo, verify: ok, cwd },
      { github: gh },
    );

    expect(r.status).toBe('pr-open');
    if (r.status !== 'pr-open') return;
    expect(r.branch).toBe('sunset/checkout_button-ship-buy_now');
    expect(r.report).toMatchObject({ sitesFound: 4, sitesHandled: 4, unhandled: [] });
    expect(calls).toEqual([
      'labels sunset,experiment-cleanup',
      'pr acme/shop sunset/checkout_button-ship-buy_now → main',
    ]);
    expect(opened[0]!.title).toBe('🌅 Ship buy_now: checkout_button experiment #2');
    expect(readFileSync(r.bodyPath, 'utf8')).toBe(opened[0]!.body);

    // one commit on the branch, pushed; main untouched and checked out, tree clean
    expect(git(bare, 'log', '--format=%s', 'main..sunset/checkout_button-ship-buy_now')).toBe(
      commitMessage(plan),
    );
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(repo, 'src/checkout/OneClickCheckout.tsx'))).toBe(true);
    expect(
      git(bare, 'show', '--stat', '--format=', 'sunset/checkout_button-ship-buy_now'),
    ).toContain('OneClickCheckout.tsx');
    expect(loadCleanupRecord(plan.id, cwd)).toMatchObject({
      status: 'pr-open',
      pr: { number: 1 },
      branch: r.branch,
    });
  }, 120_000);

  it('a deliberately broken test fails the gate: no push, no PR, branch kept locally', async () => {
    const { repo, bare } = demoRepo();
    const t = join(repo, 'src/pages/CheckoutPage.test.tsx');
    writeFileSync(t, readFileSync(t, 'utf8').replace('Total: \\$53\\.99', 'Total: \\$99\\.99'));
    git(repo, 'commit', '-q', '-am', 'break a test');
    git(repo, 'push', '-q', 'origin', 'main');
    const cwd = workspace([plan], shippedAudit(plan.id));
    const { gh, opened } = fakeGitHub();
    const r = await runCleanup(
      {
        approved: approvedIn(cwd),
        repoPath: repo,
        verify: { commands: ['npm test -- --run'], timeoutSec: 120 },
        cwd,
      },
      { github: gh },
    );
    expect(r.status).toBe('gate-failed');
    if (r.status !== 'gate-failed') return;
    expect(r.gate.steps[0]!.status).toBe('failed');
    expect(r.gate.steps[0]!.tail.join('\n')).toMatch(/fail/i);
    expect(opened).toEqual([]);
    expect(git(bare, 'branch', '--list', 'sunset/*')).toBe('');
    expect(git(repo, 'branch', '--list', 'sunset/*')).toContain(
      'sunset/checkout_button-ship-buy_now',
    );
    expect(git(repo, 'branch', '--show-current')).toBe('main');
  }, 180_000);

  it('refuses a dirty tree, an existing branch, or no GitHub token, changing nothing', async () => {
    const { repo } = demoRepo();
    const cwd = workspace([plan], shippedAudit(plan.id));
    const { gh } = fakeGitHub();
    const opts = { approved: approvedIn(cwd), repoPath: repo, verify: ok, cwd };

    await expect(runCleanup(opts, { github: null })).rejects.toThrow(/no GitHub token/);

    writeFileSync(join(repo, 'src/new.ts'), 'export const x = 1;\n');
    await expect(runCleanup(opts, { github: gh })).rejects.toThrow(GitPreconditionError);
    rmSync(join(repo, 'src/new.ts'));

    git(repo, 'branch', 'sunset/checkout_button-ship-buy_now');
    await expect(runCleanup(opts, { github: gh })).rejects.toThrow(/already exists/);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'branch', '--show-current')).toBe('main');
  }, 120_000);
});
