import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_CONFIG,
  formatStep,
  loadRepoProject,
  runCodemod,
  runVerifyGate,
  type CodemodInput,
} from '../src/index.js';
import { REF, checkout, hasBaseline, removeCopies } from './demo-copy.js';

/**
 * Integration: the real demo shop at its `baseline` tag, cleaned up for each possible winner.
 * Expected trees live in codemod-expected/demo/<slug>/ (update with `npx vitest run -u` and review
 * the diff). Skipped when ../sunset-demo or its baseline tag is missing.
 */
const FIXTURES = './codemod-expected/demo';

// checkout_button, from plan sunset-a0dc (the code compares values; maps are keyed by variant key)
const KEY_TO_VALUE = {
  control: 'Checkout',
  Variant_1: 'Buy now - free shipping',
  Variant_2: '1-click buy',
};
const KEY_TO_NAME = { control: 'control', Variant_1: 'buy_now', Variant_2: 'one_click' };
const WINNERS = [
  { slug: 'buy_now', key: 'Variant_1' },
  { slug: 'control', key: 'control' },
  { slug: 'one_click', key: 'Variant_2' },
] as const;

function listFiles(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? listFiles(join(dir, e.name), root) : [relative(root, join(dir, e.name))],
    )
    .map((p) => p.replace(/\\/g, '/'))
    .sort();
}

function typeErrors(repo: string): string {
  const project = loadRepoProject(repo);
  const diags = project.getPreEmitDiagnostics();
  return project.formatDiagnosticsWithColorAndContext(diags);
}

afterAll(removeCopies);

describe.skipIf(!hasBaseline())(`sunset-demo at ${REF}`, () => {
  it('typechecks before the codemod (sanity)', () => {
    expect(typeErrors(checkout(REF))).toBe('');
  }, 60_000);

  for (const w of WINNERS) {
    it(`winner ${w.slug}: all sites handled, typecheck passes, tree matches the expected one`, async () => {
      const repo = checkout(REF);
      const input: CodemodInput = {
        repoPath: repo,
        flagKey: 'checkout_button',
        winnerValue: KEY_TO_VALUE[w.key],
        loserValues: Object.entries(KEY_TO_VALUE)
          .filter(([k]) => k !== w.key)
          .map(([, v]) => v),
        keyToValue: KEY_TO_VALUE,
        keyToName: KEY_TO_NAME,
      };
      const { report, changes } = await runCodemod(input, { write: true });

      expect(report.unhandled).toEqual([]);
      expect(report.sitesFound).toBe(4);
      expect(report.sitesHandled).toBe(4);
      expect(report.keptAnalytics.map((k) => k.file)).toEqual(['src/lib/orders.ts']);
      expect(typeErrors(repo)).toBe('');

      const dir = `${FIXTURES}/${w.slug}`;
      await expect(listFiles(join(repo, 'src')).join('\n') + '\n').toMatchFileSnapshot(
        `${dir}/TREE.txt`,
      );
      for (const c of changes.filter((c) => c.after !== null)) {
        await expect(c.after).toMatchFileSnapshot(`${dir}/${c.path}`);
      }
      const { applied, ...summary } = report;
      const stable = { ...summary, rules: [...new Set(applied.map((a) => a.rule))].sort() };
      await expect(JSON.stringify(stable, null, 2) + '\n').toMatchFileSnapshot(
        `${dir}/report.json`,
      );

      // the demo's own checks (typecheck, vitest, build) pass on the cleaned tree
      const gate = await runVerifyGate(repo, DEFAULT_PROJECT_CONFIG.verify);
      const tails = gate.steps.flatMap((x) => x.tail).join(String.fromCharCode(10));
      expect(gate.steps.map(formatStep), tails).not.toContainEqual(expect.stringMatching(/✗/));

      // idempotent: a second run finds nothing
      const again = await runCodemod(input, { write: false });
      expect(again.report.sitesFound).toBe(0);
      expect(again.changes).toEqual([]);
    }, 300_000);
  }
});
