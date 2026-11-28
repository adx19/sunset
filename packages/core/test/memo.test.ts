import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BRAND,
  DEFAULT_PROJECT_CONFIG,
  GROQ_BASE_URL,
  GROQ_DEFAULT_MODEL,
  LlmUnavailableError,
  OLLAMA_DEFAULT_MODEL,
  assess,
  buildEvidence,
  experimentSchema,
  exposuresResponseSchema,
  extractNumbers,
  isBacked,
  mapSnapshot,
  metricListSchema,
  notApplicableNote,
  resolveLlmSettings,
  resultsResponseSchema,
  saveMemo,
  templateProse,
  validateProse,
  writeMemo,
  type ExperimentSnapshot,
  type LlmClient,
  type MemoProse,
  type ProjectConfig,
} from '../src/index.js';
import { PRIMARY, inf, makeSnapshot } from './make-snapshot.js';

const fx = (f: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/clean', `${f}.json`), 'utf8'));
const NOW = new Date('2026-11-26T09:00:00.000Z');
const C: ProjectConfig = { ...DEFAULT_PROJECT_CONFIG, simulatedTraffic: true };

/** checkout_button as recorded: SHIP buy_now, CI +7.1% … +139.2%, 0 days, refund_request unverified. */
const clean: ExperimentSnapshot = mapSnapshot(
  {
    experiment: experimentSchema.parse(fx('experiment')),
    results: resultsResponseSchema.parse(fx('results')),
    exposures: exposuresResponseSchema.parse(fx('exposures')),
    metrics: metricListSchema.parse(fx('metrics')).results,
  },
  { now: NOW },
);
const verdict = assess(clean, C);

/** Honest prose in the style Groq returned live. */
const GOOD: MemoProse = {
  tldr: 'The decision is to ship buy_now. It shows a +73.1% lift in purchase rate with a 98.5% chance to win, though the estimate is imprecise.',
  hypothesisVsOutcome:
    'The lower end of the 95% CI is +7.1%, below the 15% the hypothesis asked for; the test ran 0 of 7 days and refunds are unverified, so the claim is not shown yet.',
  risks:
    'The true lift could be anywhere from +7% to +139%. The refund_request guardrail has too little data. The runtime is short and the traffic is simulated.',
  recommendation: 'Ship buy_now to everyone.',
};

const fake = (reply: string | Error, label = 'fake-model via test'): LlmClient => ({
  label,
  complete: async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  },
});
const memoWith = (llm: LlmClient | null, s = clean, cfg = C) =>
  writeMemo({ snapshot: s, verdict: assess(s, cfg), config: cfg, llm, now: NOW });
const prose = (p: Partial<MemoProse>) => JSON.stringify({ ...GOOD, ...p });

describe('numbers', () => {
  it('extracts numbers, not digits inside names', () => {
    const t =
      'buy_now (Variant_1) +73.1% [+7.1%, +139.2%], 1,501 users, p = 1.2e-11, gpt-oss-120b, 2nd';
    expect(extractNumbers(t).map((n) => n.value)).toEqual([73.1, 7.1, 139.2, 1501, 1.2e-11]);
  });
  it('backed within ±0.1 or by rounding to the shown precision; sign ignored', () => {
    const ev = [73.1, 7.1, 139.2, 98.5];
    const ok = (raw: string) => isBacked(extractNumbers(raw)[0]!, ev);
    expect(ok('73.1%')).toBe(true);
    expect(ok('73%')).toBe(true);
    expect(ok('139%')).toBe(true);
    expect(ok('+7%')).toBe(true);
    expect(ok('98.4%')).toBe(true);
    expect(ok('-73.1%')).toBe(true);
    expect(ok('74%')).toBe(false);
    expect(ok('85.0%')).toBe(false);
    expect(ok('140%')).toBe(false);
  });
});

describe('validator', () => {
  const ev = buildEvidence(clean, verdict, C);
  const text = JSON.stringify(ev);
  const check = (p: Partial<MemoProse>) => validateProse({ ...GOOD, ...p }, ev, text);

  it('accepts honest prose, including rounded CI bounds and the warn phrases', () => {
    expect(check({})).toEqual({ ok: true, problems: [] });
  });
  it('rejects a hallucinated number', () => {
    const r = check({ tldr: 'Ship buy_now: purchases rose +85.0% with 91.0% certainty.' });
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([
      'tldr: number +85.0 is not in the evidence',
      'tldr: number 91.0 is not in the evidence',
    ]);
  });
  it('rejects a contradicted verdict', () => {
    expect(
      check({ recommendation: 'Keep running the experiment for another week.' }).problems,
    ).toEqual([
      'recommendation does not say "ship buy_now" (verdict SHIP)',
      'recommendation: says KEEP_RUNNING but the verdict is SHIP',
      'recommendation does not name the winner buy_now',
    ]);
    expect(check({ recommendation: 'Do not ship buy_now yet.' }).problems).toContain(
      'recommendation: negates the verdict SHIP',
    );
    expect(check({ tldr: 'We should keep control.' }).problems).toEqual([
      'tldr: says KEEP_CONTROL but the verdict is SHIP',
    ]);
    expect(check({ recommendation: 'Ship buy_now, or ship one_click instead.' }).problems).toEqual([
      'recommendation: ships one_click, a loser',
    ]);
  });
  it('risks may mention other actions', () => {
    expect(check({ risks: 'Some would keep running it: the CI is +7.1% to +139.2%.' }).ok).toBe(
      true,
    );
  });
  it('rejects overclaiming while checks warn', () => {
    expect(
      check({ hypothesisVsOutcome: 'The hypothesis was supported: the 7 day time frame was met.' })
        .problems,
    ).toEqual(['hypothesisVsOutcome: claims the hypothesis was confirmed despite 4 caveat(s)']);
    expect(check({ hypothesisVsOutcome: 'The 15% claim is not supported yet.' }).ok).toBe(true);
  });
  it('the template always passes, for every verdict', () => {
    const winnerLoses = inf(PRIMARY, 'b', {
      lift: -0.3,
      ciLow: -0.5,
      ciHigh: -0.1,
      chanceToWin: 0.01,
    });
    const cases = [
      clean,
      makeSnapshot(),
      makeSnapshot(winnerLoses),
      makeSnapshot({ results: null }),
      makeSnapshot({
        results: {
          perMetric: { [PRIMARY]: { variants: { control: { n: 1200 }, b: { n: 800 } } } },
        },
      }),
    ];
    const kinds = cases.map((s) => {
      const v = assess(s, C);
      const e = buildEvidence(s, v, C);
      expect(validateProse(templateProse(e), e, JSON.stringify(e)).problems).toEqual([]);
      return v.kind;
    });
    expect(kinds).toEqual(['SHIP', 'SHIP', 'KEEP_CONTROL', 'KEEP_RUNNING', 'INVESTIGATE']);
  });
});

describe('evidence', () => {
  const ev = buildEvidence(clean, verdict, C);
  it('states every weak point (wide CI, short runtime, unverified guardrail, simulated traffic)', () => {
    expect(ev.caveats).toEqual([
      "Wide 95% CI: buy_now's true lift could be anywhere from +7.1% to +139.2% (estimate is imprecise)",
      'Guardrail refund_request is unverified: not enough data to evaluate',
      'Short runtime (0 of 7 days): results may still move',
      'The traffic is simulated (demo data), not real users',
    ]);
    expect(buildEvidence(clean, verdict, DEFAULT_PROJECT_CONFIG).caveats).toHaveLength(3);
  });
  it('labels, phrase and display names', () => {
    expect(ev.verdict).toMatchObject({
      kind: 'SHIP',
      label: 'SHIP buy_now (Variant_1)',
      phrase: 'ship buy_now',
      winner: 'buy_now (Variant_1)',
      losers: ['control', 'one_click (Variant_2)'],
      snapshot: verdict.snapshotHash.slice(0, 12),
    });
    expect(ev.scorecard[1]).toMatchObject({
      variant: 'buy_now (Variant_1)',
      lift: '+73.1%',
      ci95: '+7.1% to +139.2%',
    });
  });
  it('non-deciding checks read "not applicable"', () => {
    expect(ev.checks.find((k) => k.check === 'Control wins')).toEqual({
      check: 'Control wins',
      status: 'n/a',
      measured: '–',
      need: 'every treatment ≤ 5.0%',
      note: 'not applicable (a treatment wins)',
    });
    const s = makeSnapshot(
      inf(PRIMARY, 'b', { lift: -0.3, ciLow: -0.5, ciHigh: -0.1, chanceToWin: 0.01 }),
    );
    const v = assess(s, C);
    expect(v.kind).toBe('KEEP_CONTROL');
    const pw = v.checks.find((k) => k.id === 'primary-winner')!;
    expect(notApplicableNote(pw, v)).toBe('not applicable (control wins)');
    expect(
      notApplicableNote(
        v.checks.find((k) => k.id === 'control-wins')!,
        v,
      ),
    ).toBeNull();
  });
});

describe('writeMemo', () => {
  it('uses valid LLM prose and measures latency', async () => {
    let t = 1000;
    const m = await writeMemo({
      snapshot: clean,
      verdict,
      config: C,
      llm: fake(prose({})),
      now: NOW,
      clock: () => (t += 250),
    });
    expect(m.source).toEqual({
      kind: 'llm',
      model: 'fake-model via test',
      latencyMs: 250,
      fallbackReason: null,
      problems: [],
    });
    expect(m.prose).toEqual(GOOD);
  });

  it('hallucinating LLM → template, logged in the memo', async () => {
    const m = await memoWith(fake(prose({ tldr: 'Ship buy_now: +85.0% more purchases.' })));
    expect(m.source.kind).toBe('template');
    expect(m.source.fallbackReason).toBe(
      'LLM prose failed validation: tldr: number +85.0 is not in the evidence',
    );
    expect(m.markdown).toContain('<!-- LLM prose rejected by the validator: tldr: number +85.0');
    expect(m.markdown.split('<!--')[0]).not.toContain('85.0');
  });

  it('contradicting LLM → template', async () => {
    const m = await memoWith(
      fake(prose({ recommendation: 'Keep control; buy_now is not ready.' })),
    );
    expect(m.source.kind).toBe('template');
    expect(m.prose.recommendation).toBe(
      'Ship buy_now (Variant_1) to everyone, then remove the code for control, one_click (Variant_2).',
    );
  });

  it('LLM down, garbage reply or not configured → template with the reason; never throws', async () => {
    expect((await memoWith(fake(new Error('Request timed out.')))).source.fallbackReason).toBe(
      'LLM unavailable: Request timed out.',
    );
    expect((await memoWith(fake('Sure! Here is your memo.'))).source.fallbackReason).toBe(
      'LLM unavailable: reply is not JSON',
    );
    const none = await writeMemo({
      snapshot: clean,
      verdict,
      config: C,
      llm: null,
      unavailable: 'GROQ_API_KEY is not set',
      now: NOW,
    });
    expect(none.source).toMatchObject({
      kind: 'template',
      fallbackReason: 'GROQ_API_KEY is not set',
      latencyMs: null,
    });
  });

  it('accepts a fenced JSON reply', async () => {
    expect((await memoWith(fake('```json\n' + prose({}) + '\n```'))).source.kind).toBe('llm');
  });

  it('markdown: code-rendered tables, quoted hypothesis, caveats, next steps; compact version', async () => {
    const m = await memoWith(fake(prose({})));
    const md = m.markdown;
    for (const s of [
      '# Decision memo: checkout_button',
      `**Verdict: SHIP buy_now (Variant_1)** · flag \`checkout_button\` · snapshot \`${verdict.snapshotHash.slice(0, 12)}\` · 2026-11-26 09:00 UTC`,
      '> **Demo data:** the traffic in this experiment is simulated.',
      '| buy_now (Variant_1) | 483 | 62 | 12.8% | +73.1% | +7.1% to +139.2% | 98.5% |',
      '| refund_request | lower is better |',
      '| Control wins | – n/a | – | every treatment ≤ 5.0% | not applicable (a treatment wins) |',
      '> A clearer "Buy now - free shipping" button increases purchase rate by at least 15%',
      '- Short runtime (0 of 7 days): results may still move',
      '1. ask you to approve (nothing changes before that)',
      'every number in it was checked against the evidence',
    ])
      expect(md).toContain(s);
    expect(m.compact[0]).toBe(
      'Decision memo · SHIP buy_now (Variant_1) · prose by fake-model via test',
    );
    expect(m.compact).toContain('  - The traffic is simulated (demo data), not real users');
  });

  it('saved to .<slug>/memos/<id>-<ts>.md', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'memo-'));
    const m = await memoWith(null);
    const path = saveMemo(m, 2, NOW, cwd);
    expect(path).toBe(join(cwd, `.${BRAND.slug}`, 'memos', '2-2026-11-26T09-00-00-000Z.md'));
    expect(readFileSync(path, 'utf8')).toBe(m.markdown);
  });
});

describe('LLM settings', () => {
  it('Groq by default, needs a key', () => {
    expect(resolveLlmSettings({ GROQ_API_KEY: 'k' })).toEqual({
      provider: 'groq',
      baseURL: GROQ_BASE_URL,
      model: GROQ_DEFAULT_MODEL,
      apiKey: 'k',
      timeoutMs: 20_000,
    });
    expect(() => resolveLlmSettings({})).toThrow(LlmUnavailableError);
  });
  it('--offline → Ollama qwen2.5-coder:7b, no key; LLM_TIMEOUT_MS overrides', () => {
    expect(resolveLlmSettings({ LLM_TIMEOUT_MS: 120_000 }, { offline: true })).toMatchObject({
      provider: 'ollama',
      baseURL: 'http://localhost:11434/v1',
      model: OLLAMA_DEFAULT_MODEL,
      timeoutMs: 120_000,
    });
  });
  it('Ollama defaults to a 120 s timeout (CPU-bound), Groq keeps 20 s', () => {
    expect(resolveLlmSettings({}, { offline: true }).timeoutMs).toBe(120_000);
    expect(resolveLlmSettings({ GROQ_API_KEY: 'k', LLM_TIMEOUT_MS: 5_000 }).timeoutMs).toBe(5_000);
  });
  it('LLM_BASE_URL pointing at Ollama works without a key', () => {
    expect(resolveLlmSettings({ LLM_BASE_URL: 'http://localhost:11434/v1/' })).toMatchObject({
      provider: 'ollama',
      model: OLLAMA_DEFAULT_MODEL,
      timeoutMs: 120_000,
    });
  });
});
