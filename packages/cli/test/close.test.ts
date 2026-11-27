import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROJECT_CONFIG_FILE,
  readAuditLog,
  type FlagEvaluator,
  type LlmClient,
  type VariantValue,
} from '@sunset/core';
import { runClose, type CloseOptions } from '../src/commands/close.js';
import { WIDTH } from '../src/render/assess.js';
import { ADMIN_KEY, ENV_KEY, fakeFlagsmith } from '../../core/test/fake-flagsmith.js';

const NOW = new Date('2026-11-26T09:00:00.000Z');
const WINNER = 'Buy now - free shipping';
const KNOWN = Array.from({ length: 60 }, (_, i) => `sim-clean-s42-${String(i).padStart(5, '0')}`);

const evaluator = (v: VariantValue = WINNER): FlagEvaluator => ({
  value: async () => v,
  close: async () => {},
});

interface RunOpts {
  answer?: string | null;
  tty?: boolean;
  fake?: Parameters<typeof fakeFlagsmith>[0];
  llm?: LlmClient | null;
  value?: VariantValue;
}

async function run(query: string, opts: CloseOptions = {}, r: RunOpts = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'close-'));
  writeFileSync(join(cwd, PROJECT_CONFIG_FILE), JSON.stringify({ simulatedTraffic: true }));
  const fs = fakeFlagsmith(r.fake);
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const code = await runClose(query, opts, {
    client: fs.client,
    cwd,
    now: NOW,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    llm: r.llm ?? null,
    llmUnavailable: 'GROQ_API_KEY is not set',
    ...(r.tty !== false && {
      ask: async (q: string) => {
        asked.push(q);
        return r.answer === undefined ? 'buy_now' : r.answer;
      },
    }),
    makeEvaluator: () => evaluator(r.value),
    knownIdentities: () => KNOWN,
    secrets: [ADMIN_KEY, ENV_KEY],
  });
  const text = out.join('\n');
  return { code, text, err: err.join('\n'), fs, cwd, asked };
}

describe('close --dry-run', () => {
  it('memo, before → after, numbered steps, plan saved; nothing written, nothing asked', async () => {
    const r = await run('checkout_button', { dryRun: true });
    expect(r.code).toBe(0);
    expect(r.fs.writes()).toEqual([]);
    expect(r.asked).toEqual([]);
    expect(r.text).toContain('SHIP buy_now (Variant_1)');
    expect(r.text).toContain('memo: template prose (GROQ_API_KEY is not set)');
    expect(r.text).toMatch(/simulated/i);
    expect(r.text).toMatch(/experiment cohort \(segment 2\)/);
    expect(r.text).toMatch(/buy_now \(Variant_1\)\s+33%\s+→\s+100%/);
    expect(r.text).toMatch(/everyone else \(environment default\)/);
    expect(r.text).toMatch(/2\. Send every identity/);
    expect(r.text).toContain(`PATCH /api/v1/environments/${ENV_KEY}/experiments/2/rollout/`);
    expect(r.text).toContain('Dry run: nothing was changed.');
    expect(readdirSync(join(r.cwd, '.sunset', 'plans'))).toHaveLength(1);
    expect(readdirSync(join(r.cwd, '.sunset', 'memos'))).toHaveLength(1);
    expect(existsSync(join(r.cwd, '.sunset', 'audit.jsonl'))).toBe(false);
    for (const l of r.text.split('\n')) expect(l.length).toBeLessThanOrEqual(WIDTH);
  });

  it('--json: stdout is one JSON document with verdict, memo and plan', async () => {
    const r = await run('checkout_button', { dryRun: true, json: true });
    const j = JSON.parse(r.text);
    expect(j).toMatchObject({
      dryRun: true,
      exitCode: 0,
      verdict: { kind: 'SHIP' },
      plan: { winner: { slug: 'buy_now' } },
    });
    expect(r.err).toContain('Dry run');
  });

  it('LLM prose is used when valid; a down LLM falls back with one dim line', async () => {
    const down: LlmClient = {
      label: 'x via groq',
      complete: async () => Promise.reject(new Error('timeout')),
    };
    const r = await run('checkout_button', { dryRun: true }, { llm: down });
    expect(r.text).toContain('memo: template prose (LLM unavailable: timeout)');
  });
});

describe('close: the gate', () => {
  it.each([
    ['wrong word', 'one_click', /"one_click" is not "buy_now"\. Nothing was changed\./],
    ['Ctrl+C', null, /Cancelled\. Nothing was changed\./],
  ])('%s → nothing written, decline audited', async (_n, answer, msg) => {
    const r = await run('checkout_button', {}, { answer });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(msg);
    expect(r.fs.writes()).toEqual([]);
    const log = readAuditLog(r.cwd);
    expect(log.map((e) => e.action)).toEqual(['decline']);
    expect(log[0]!.detail).toMatchObject({ typed: answer, expected: 'buy_now' });
  });

  it('no terminal → refused (no --yes for writes)', async () => {
    const r = await run('checkout_button', {}, { tty: false });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/needs an interactive terminal/);
    expect(r.fs.writes()).toEqual([]);
  });

  it('typing the winner ships and verifies: ✓ 100/100', async () => {
    const r = await run('checkout_button', {}, { answer: ' buy_now ' });
    expect(r.code).toBe(0);
    expect(r.asked[0]).toContain('Type buy_now');
    expect(r.fs.writes().map((w) => w.method)).toEqual(['PATCH', 'POST', 'PATCH']);
    expect(r.text).toContain('✓ 100/100 identities now get buy_now ("Buy now - free shipping")');
    const log = readAuditLog(r.cwd);
    expect(log.map((e) => e.action)).toEqual([
      'approve',
      'freeze-evidence',
      'rollout',
      'complete',
      'update-flag',
      'verify',
    ]);
    expect(log[0]!.detail).toMatchObject({ typed: ' buy_now ', expected: 'buy_now' });
  });

  it('verification failure is loud and exits 1', async () => {
    const r = await run('checkout_button', {}, { value: 'Checkout' });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/✗ sunset close FAILED at "verify"/);
    expect(r.text).toMatch(/sim-clean-s42-\d+ \(known\) got "Checkout"/);
    expect(r.text).toMatch(/Current state of checkout_button/);
  });
});

describe('close: verdicts that stop', () => {
  it('INVESTIGATE → memo only, exit 3, no plan', async () => {
    const r = await run('banner_copy');
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/close stops here: the verdict is INVESTIGATE\. Nothing was changed\./);
    expect(r.fs.writes()).toEqual([]);
    expect(existsSync(join(r.cwd, '.sunset', 'plans'))).toBe(false);
  });

  it('already completed → no rescue: live state + manual UI fix, exit 1, nothing written', async () => {
    const r = await run('checkout_button', {}, { fake: { status: 'completed' } });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/already completed/);
    expect(r.text).toMatch(/✗ segment override 2: control 34% · buy_now \(Variant_1\) 33%/);
    expect(r.text).toMatch(
      /Value tab \(environment default\): enabled, buy_now \(Variant_1\) 100%/,
    );
    expect(r.text).toMatch(/Segment Overrides tab, segment 2/);
    expect(r.asked).toEqual([]);
    expect(r.fs.writes()).toEqual([]);
  });

  it('completed elsewhere with no closable verdict → no memo, exit 1, nothing written', async () => {
    const r = await run('banner_copy', {}, { fake: { srmStatus: 'completed' } });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/Completed outside SunSet \(no approved plan here\): no verdict/);
    expect(r.text).not.toMatch(/Decision memo/);
    expect(existsSync(join(r.cwd, '.sunset', 'memos'))).toBe(false);
    expect(r.fs.writes()).toEqual([]);
  });
});
