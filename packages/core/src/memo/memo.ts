import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BRAND } from '../brand.js';
import type { ChatMessage, LlmClient } from '../llm/client.js';
import type { ExperimentSnapshot } from '../snapshot/snapshot.js';
import type { ProjectConfig } from '../verdict/config.js';
import type { Verdict } from '../verdict/verdict.js';
import { buildEvidence, type MemoEvidence } from './evidence.js';
import { parseProse, validateProse, type MemoProse } from './validate.js';

export const MEMO_DIR = join(`.${BRAND.slug}`, 'memos');

// ---------- prompt ----------
const OTHER_WORDS = 'ship, keep control, keep running, investigate';

export function memoPrompt(ev: MemoEvidence, evidenceText: string): ChatMessage[] {
  const system = [
    'You write the prose parts of an A/B test decision memo for a product team.',
    'The decision was already made by deterministic rules. You explain it; you never change it.',
    'Rules:',
    '1. Only use numbers that appear in EVIDENCE, written as they appear there (e.g. "+73.1%"). No other numbers, no arithmetic, no numbers spelled out as words.',
    `2. Never contradict the verdict. The verdict is ${ev.verdict.label}. The recommendation must contain the words "${ev.verdict.phrase}". Outside the risks, do not use any other of these verdict words: ${OTHER_WORDS}.`,
    '3. Plain English for a product manager. No markdown, no headings, no lists.',
    '4. In "risks", state every item of EVIDENCE.caveats honestly (wide intervals, short runtime, unverified guardrails, simulated traffic). Do not add risks the evidence does not support.',
    '5. In "hypothesisVsOutcome", judge each claim of the hypothesis on its own: an effect size against the lower end of the 95% CI, a time frame against the runtime, a "without harming" claim against the guardrails. Call a claim supported only if the evidence shows it; otherwise say it is not shown yet.',
    'Reply with JSON only, exactly these keys:',
    '{"tldr": "2-3 sentences: the decision and the main reason",',
    ' "hypothesisVsOutcome": "1-3 sentences: did the outcome support the hypothesis? (the hypothesis is quoted above your text; do not repeat it)",',
    ' "risks": "2-4 sentences from the caveats and any failed or warning checks",',
    ' "recommendation": "1-2 sentences restating the verdict as an action"}',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: `EVIDENCE:\n${evidenceText}` },
  ];
}

// ---------- template (no LLM, always valid) ----------
export function templateProse(ev: MemoEvidence): MemoProse {
  const v = ev.verdict;
  const metric = ev.primaryMetric?.name ?? 'the primary metric';
  const risks = ev.caveats.length
    ? 'The checks raised the caveats listed below; weigh them before approving.'
    : 'No check raised a warning.';
  switch (v.kind) {
    case 'SHIP':
      return {
        tldr: `${v.headline}. The rules say ${v.phrase}.`,
        hypothesisVsOutcome: `The outcome points the same way as the hypothesis: ${v.winner} beat control on ${metric}. The size of the effect is only as certain as the 95% CI in the evidence table.`,
        risks,
        recommendation: `Ship ${v.winner} to everyone, then remove the code for ${v.losers.join(', ')}.`,
      };
    case 'KEEP_CONTROL':
      return {
        tldr: `${v.headline}. The rules say keep control.`,
        hypothesisVsOutcome: `The outcome does not support the hypothesis: no treatment beat control on ${metric}.`,
        risks,
        recommendation: `Keep control for everyone, then remove the code for ${v.losers.join(', ')}.`,
      };
    case 'KEEP_RUNNING':
      return {
        tldr: `${v.headline}. The rules say keep running.`,
        hypothesisVsOutcome: 'There is not enough evidence yet to judge the hypothesis.',
        risks,
        recommendation: 'Keep running the experiment and assess it again later.',
      };
    case 'INVESTIGATE':
      return {
        tldr: `${v.headline}. The rules say investigate.`,
        hypothesisVsOutcome:
          'The hypothesis cannot be judged until the data problem is understood.',
        risks,
        recommendation: 'Investigate the failed check before trusting any result.',
      };
  }
}

// ---------- markdown (code renders every number) ----------
function mdTable(rows: Record<string, string>[], head: Record<string, string>): string[] {
  if (!rows.length) return ['_none_'];
  const keys = Object.keys(head);
  const esc = (s: string) => s.replace(/\|/g, '\\|');
  return [
    `| ${keys.map((k) => head[k]).join(' | ')} |`,
    `|${keys.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${keys.map((k) => esc(r[k] ?? '')).join(' | ')} |`),
  ];
}

const ICON: Record<string, string> = { pass: '✓', warn: '⚠', fail: '✗', skip: '–', 'n/a': '–' };

export interface MemoSource {
  kind: 'llm' | 'template';
  /** "openai/gpt-oss-120b via groq" */
  model: string | null;
  latencyMs: number | null;
  /** Why the template was used (LLM down, invalid reply, validator). */
  fallbackReason: string | null;
  problems: string[];
}

export function renderMemo(ev: MemoEvidence, prose: MemoProse, src: MemoSource, now: Date): string {
  const rate = ev.scorecard[0] && 'rate' in ev.scorecard[0];
  const why = src.problems.length
    ? `${src.model}'s prose failed the evidence check; see the note at the end`
    : src.fallbackReason;
  const by =
    src.kind === 'llm'
      ? `Prose by ${src.model}; every number in it was checked against the evidence.`
      : `Prose from the built-in template${why ? ` (${why})` : ''}.`;
  const out = [
    `# Decision memo: ${ev.experiment.name}`,
    '',
    `**Verdict: ${ev.verdict.label}** · flag \`${ev.experiment.flag}\` · snapshot \`${ev.verdict.snapshot}\` · ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    `_Numbers, tables and the verdict come from ${BRAND.name}'s rules, not the LLM. ${by}_`,
  ];
  if (ev.trafficSimulated)
    out.push('', '> **Demo data:** the traffic in this experiment is simulated.');
  out.push('', '## TL;DR', '', prose.tldr, '', '## Evidence', '');
  if (ev.primaryMetric) {
    const p = ev.primaryMetric;
    out.push(
      `Primary metric: **${p.name}** (${p.aggregation}, ${p.goal}; chosen by ${p.chosenBy}).`,
      '',
    );
    out.push(
      ...mdTable(ev.scorecard, {
        variant: 'Variant',
        identities: 'Identities',
        ...(rate ? { conversions: 'Conversions', rate: 'Rate' } : { sum: 'Sum', mean: 'Mean' }),
        lift: 'Lift',
        ci95: '95% CI',
        chanceToWin: 'Chance to win',
      }),
    );
  } else out.push('No primary metric: link a metric with an increase/decrease goal.');
  out.push(
    '',
    `### Guardrails${ev.guardrails.judgedFor ? ` (judged for ${ev.guardrails.judgedFor})` : ''}`,
    '',
    ...mdTable(
      ev.guardrails.rows.map((r) => ({
        ...r,
        status: `${ICON[r.status ?? ''] ?? ''} ${r.note ?? ''}`,
      })),
      {
        guardrail: 'Guardrail',
        goal: 'Goal',
        control: 'Control',
        candidate: 'Candidate',
        pWorse: 'P(worse)',
        status: 'Status',
      },
    ),
    '',
    '### Checks',
    '',
    ...mdTable(
      ev.checks.map((k) => ({
        ...k,
        status: `${ICON[k.status] ?? ''} ${k.status}`,
      })),
      { check: 'Check', status: 'Status', measured: 'Measured', need: 'Need', note: 'Note' },
    ),
    '',
    '## Hypothesis vs outcome',
    '',
  );
  if (ev.experiment.hypothesis) out.push(`> ${ev.experiment.hypothesis}`, '');
  out.push(prose.hypothesisVsOutcome, '', '## Risks & caveats', '', prose.risks, '');
  if (ev.caveats.length) out.push('From the checks:', '', ...ev.caveats.map((c) => `- ${c}`), '');
  out.push('## Recommendation', '', prose.recommendation, '', '## What happens next', '');
  out.push(...ev.nextSteps.map((s) => (/^\d+\./.test(s) ? s : `- ${s}`)), '');
  if (src.problems.length)
    out.push(`<!-- LLM prose rejected by the validator: ${src.problems.join('; ')} -->`, '');
  return out.join('\n');
}

/** Short terminal version (uncoloured; the CLI paints it). */
export function compactMemo(ev: MemoEvidence, prose: MemoProse, src: MemoSource): string[] {
  const out = [
    `Decision memo · ${ev.verdict.label} · ${src.kind === 'llm' ? `prose by ${src.model}` : 'template prose'}`,
    `TL;DR  ${prose.tldr}`,
  ];
  if (ev.caveats.length) out.push('Caveats', ...ev.caveats.map((c) => `  - ${c}`));
  out.push(`Recommendation  ${prose.recommendation}`);
  return out;
}

// ---------- entry point ----------
export interface Memo {
  evidence: MemoEvidence;
  prose: MemoProse;
  source: MemoSource;
  markdown: string;
  compact: string[];
}

export interface WriteMemoInput {
  snapshot: ExperimentSnapshot;
  verdict: Verdict;
  config: ProjectConfig;
  /** null → template (e.g. no key configured); pass `unavailable` to say why. */
  llm: LlmClient | null;
  unavailable?: string;
  now?: Date;
  clock?: () => number;
}

/**
 * Builds the memo. The LLM only writes prose; on any failure (down, timeout, bad JSON, a number not
 * in the evidence, wording that contradicts the verdict) the template is used. Never throws for LLM
 * problems.
 */
export async function writeMemo(input: WriteMemoInput): Promise<Memo> {
  const { snapshot, verdict, config } = input;
  const now = input.now ?? new Date();
  const clock = input.clock ?? Date.now;
  const evidence = buildEvidence(snapshot, verdict, config);
  const evidenceText = JSON.stringify(evidence);
  let prose: MemoProse | null = null;
  const source: MemoSource = {
    kind: 'template',
    model: input.llm?.label ?? null,
    latencyMs: null,
    fallbackReason: input.llm ? null : (input.unavailable ?? 'no LLM configured'),
    problems: [],
  };
  if (input.llm) {
    const t0 = clock();
    try {
      const reply = await input.llm.complete(memoPrompt(evidence, evidenceText), { json: true });
      source.latencyMs = clock() - t0;
      const candidate = parseProse(reply);
      const check = validateProse(candidate, evidence, evidenceText);
      if (check.ok) {
        prose = candidate;
        source.kind = 'llm';
      } else {
        source.problems = check.problems;
        source.fallbackReason = `LLM prose failed validation: ${check.problems[0]}`;
      }
    } catch (e) {
      source.latencyMs ??= clock() - t0;
      source.fallbackReason = `LLM unavailable: ${(e as Error).message.split('\n')[0]}`;
    }
  }
  prose ??= templateProse(evidence);
  return {
    evidence,
    prose,
    source,
    markdown: renderMemo(evidence, prose, source, now),
    compact: compactMemo(evidence, prose, source),
  };
}

/** `.<slug>/memos/<experimentId>-<ts>.md`. Returns the path. */
export function saveMemo(
  memo: Memo,
  experimentId: number,
  now: Date = new Date(),
  cwd: string = process.cwd(),
): string {
  const dir = resolve(cwd, MEMO_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${experimentId}-${now.toISOString().replace(/[:.]/g, '-')}.md`);
  writeFileSync(path, memo.markdown);
  return path;
}
