import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROJECT_CONFIG_FILE,
  loadPlan,
  proposeClose,
  readAuditLog,
  savePlan,
  type ClosePlan,
  type FlagEvaluator,
} from '@sunset/core';
import { runApprove, runPlans } from '../src/commands/approve.js';
import { ADMIN_KEY, ENV_KEY, fakeFlagsmith } from '../../core/test/fake-flagsmith.js';

const NOW = new Date('2026-11-26T09:00:00.000Z');
const WINNER = 'Buy now - free shipping';
const evaluator: FlagEvaluator = { value: async () => WINNER, close: async () => {} };

/** A proposal (as the MCP server makes it), then `approve` on it. */
async function setup(edit?: (p: ClosePlan) => ClosePlan) {
  const cwd = mkdtempSync(join(tmpdir(), 'approve-'));
  writeFileSync(join(cwd, PROJECT_CONFIG_FILE), JSON.stringify({ simulatedTraffic: true }));
  const fs = fakeFlagsmith();
  const r = await proposeClose('checkout_button', {}, { client: fs.client, cwd, now: NOW });
  if (!r.ok) throw new Error('expected a plan');
  if (edit) savePlan(edit(r.plan), cwd);
  return { cwd, fs, id: r.plan.id };
}

async function approve(
  s: { cwd: string; fs: ReturnType<typeof fakeFlagsmith>; id: string },
  o: { now?: Date; answer?: string | null; tty?: boolean } = {},
) {
  const out: string[] = [];
  const asked: string[] = [];
  const code = await runApprove(
    s.id,
    { cleanup: false },
    {
      client: s.fs.client,
      cwd: s.cwd,
      now: o.now ?? new Date(NOW.getTime() + 5 * 60_000),
      out: (x) => out.push(x),
      err: (x) => out.push(x),
      llm: null,
      llmUnavailable: 'no LLM in tests',
      ...(o.tty !== false && {
        ask: async (q: string) => {
          asked.push(q);
          return o.answer === undefined ? 'buy_now' : o.answer;
        },
      }),
      makeEvaluator: () => evaluator,
      knownIdentities: () => [],
      secrets: [ADMIN_KEY, ENV_KEY],
    },
  );
  return { code, text: out.join('\n'), asked };
}

describe('approve <planId>', () => {
  it('a pending proposal: memo, gate, ship, verify; plan stamped approved', async () => {
    const s = await setup();
    const r = await approve(s);
    expect(r.code).toBe(0);
    expect(r.asked).toHaveLength(1);
    expect(r.text).toMatch(/Approved by /);
    expect(r.text).toMatch(/identities now get buy_now/);
    expect(r.text).toMatch(/The experiment is completed and the flag checkout_button now serves /);
    expect(r.text).not.toMatch(/checkout_button is completed and checkout_button/);
    // No GitHub in this test → the code steps are "later", under approve's own name (not close's).
    expect(r.text).toMatch(/What sunset approve does/);
    expect(r.text).toMatch(/not run now: `npx sunset clean checkout_button`/);
    expect(r.text).not.toMatch(/sunset close does/);
    expect(s.fs.writes().map((w) => w.method)).toEqual(['PATCH', 'POST', 'PATCH']);
    const plan = loadPlan(s.id, s.cwd);
    expect(plan.approval).toMatchObject({ at: expect.any(String), by: expect.any(String) });
    const log = readAuditLog(s.cwd);
    expect(log[0]).toMatchObject({ action: 'approve', planId: s.id });
    expect(log[0]!.ts).toBe(plan.approval!.at);
  });

  it('ship ok but the code half fails → exit 1 with a `clean` retry hint (the ship is kept)', async () => {
    const s = await setup();
    const out: string[] = [];
    const code = await runApprove(
      s.id,
      { cleanup: true, repo: s.cwd }, // not a git repo → the cleanup's precondition check throws
      {
        client: s.fs.client,
        cwd: s.cwd,
        now: new Date(NOW.getTime() + 5 * 60_000),
        out: (x) => out.push(x),
        err: (x) => out.push(x),
        llm: null,
        llmUnavailable: 'no LLM in tests',
        ask: async () => 'buy_now',
        makeEvaluator: () => evaluator,
        knownIdentities: () => [],
        secrets: [ADMIN_KEY, ENV_KEY],
        github: () => null,
      },
    );
    const text = out.join('\n');
    expect(code).toBe(1);
    expect(text).toMatch(/identities now get buy_now/);
    expect(text).toMatch(
      /The Flagsmith part is done\. Fix that, then run: npx sunset clean checkout_button/,
    );
    expect(s.fs.writes().map((w) => w.method)).toEqual(['PATCH', 'POST', 'PATCH']);
  });

  it('already approved → refused, nothing written the second time', async () => {
    const s = await setup();
    await approve(s);
    const writes = s.fs.writes().length;
    const r = await approve(s);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/is approved: approved by .*Nothing was changed/);
    expect(s.fs.writes()).toHaveLength(writes);
  });

  it('expired → refused before anything is fetched or asked', async () => {
    const s = await setup();
    const calls = s.fs.calls.length;
    const r = await approve(s, { now: new Date(NOW.getTime() + 31 * 60_000) });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/is expired: expired at 2026-11-26T09:30:00\.000Z/);
    expect(r.text).toMatch(/Nothing was changed/);
    expect(r.asked).toEqual([]);
    expect(s.fs.calls).toHaveLength(calls);
    expect(readAuditLog(s.cwd)).toEqual([]);
  });

  it('verdict kind changed since the proposal → refused (re-run assess)', async () => {
    const s = await setup((p) => ({
      ...p,
      verdict: { ...p.verdict, kind: 'KEEP_CONTROL', snapshotHash: 'x'.repeat(64) },
    }));
    const r = await approve(s);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(
      /Data changed since the proposal: the verdict was KEEP CONTROL Variant_1, now it is SHIP Variant_1\. Re-run assess\. Nothing was changed\./,
    );
    expect(r.asked).toEqual([]);
    expect(s.fs.writes()).toEqual([]);
    expect(readAuditLog(s.cwd)).toEqual([]);
  });

  it('only numbers moved → diff shown, plan rebuilt on fresh data, then the usual gate', async () => {
    const s = await setup((p) => ({
      ...p,
      verdict: {
        ...p.verdict,
        snapshotHash: 'f'.repeat(64),
        checks: p.verdict.checks.map((c) =>
          c.id === 'sample-size' ? { ...c, measured: 'min 400 identities, 30 conversions' } : c,
        ),
      },
    }));
    const r = await approve(s);
    expect(r.text).toMatch(
      /Numbers moved since the proposal \(verdict unchanged: SHIP Variant_1\)/,
    );
    expect(r.text).toMatch(/Sample size: min 400 identities, 30 conversions \(pass\) → min 483/);
    expect(r.code).toBe(0);
    const plan = loadPlan(s.id, s.cwd);
    expect(plan.verdict.snapshotHash).not.toBe('f'.repeat(64));
    expect(plan.expiresAt).toBe('2026-11-26T09:30:00.000Z');
    expect(readAuditLog(s.cwd)[0]!.detail).toMatchObject({ proposedSnapshotHash: 'f'.repeat(64) });
  });

  it('wrong word or no terminal → nothing written', async () => {
    const s = await setup();
    expect((await approve(s, { answer: 'one_click' })).code).toBe(1);
    const r = await approve(s, { tty: false });
    expect(r.text).toMatch(/needs an interactive terminal/);
    expect(s.fs.writes()).toEqual([]);
    expect(readAuditLog(s.cwd).map((e) => e.action)).toEqual(['decline']);
  });

  it.each(['sunset-zz', '../plans/x', 'sunset-beef'])(
    'bad or unknown id %s → error',
    async (id) => {
      const s = await setup();
      const r = await approve({ ...s, id });
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/not a plan id|no plan/);
    },
  );
});

describe('plans', () => {
  it('lists plans with their status', async () => {
    const s = await setup();
    const out: string[] = [];
    runPlans({}, { cwd: s.cwd, now: NOW, out: (x) => out.push(x) });
    expect(out.join('\n')).toMatch(new RegExp(`${s.id}\\s+pending\\s+checkout_button → buy_now`));
    const json: string[] = [];
    runPlans(
      { json: true },
      { cwd: s.cwd, now: new Date(NOW.getTime() + 3600_000), out: (x) => json.push(x) },
    );
    expect(JSON.parse(json[0]!)[0]).toMatchObject({ id: s.id, status: 'expired' });
  });
});
