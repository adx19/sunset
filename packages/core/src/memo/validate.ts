import { z } from 'zod';
import type { VerdictKind } from '../verdict/verdict.js';
import type { MemoEvidence } from './evidence.js';

/** The only part of the memo an LLM writes. */
export const memoProseSchema = z.object({
  tldr: z.string().trim().min(1).max(1200),
  hypothesisVsOutcome: z.string().trim().min(1).max(1200),
  risks: z.string().trim().min(1).max(1500),
  recommendation: z.string().trim().min(1).max(800),
});
export type MemoProse = z.infer<typeof memoProseSchema>;
const FIELDS = ['tldr', 'hypothesisVsOutcome', 'risks', 'recommendation'] as const;

// ---------- numbers ----------
/**
 * Numbers in free text: `12.8%`, `+73.1`, `1,501`, `1.2e-11`. Digits glued to letters or `_`
 * (`Variant_1`, `gpt-oss-120b`, `2nd`) are part of a name, not a number.
 */
export function extractNumbers(text: string): { raw: string; value: number }[] {
  const out: { raw: string; value: number }[] = [];
  const re = /[-+−]?\d[\d,]*(?:\.\d+)?(?:e[-+]?\d+)?/gi;
  for (const m of text.matchAll(re)) {
    const before = text[m.index - 1] ?? '';
    const after = text[m.index + m[0].length] ?? '';
    if (/[A-Za-z_]/.test(before) || /[A-Za-z_]/.test(after)) continue;
    const clean = m[0]
      .replace(/,(?=\d{3}\b)/g, '')
      .replace(/,$/, '')
      .replace('−', '-');
    const value = Number(clean);
    if (Number.isFinite(value)) out.push({ raw: m[0].replace(/,$/, ''), value });
  }
  return out;
}

const decimals = (raw: string) => {
  const m = /\.(\d+)/.exec(raw.replace(/e.*$/i, ''));
  return m ? m[1]!.length : 0;
};

/**
 * `n` is backed by the evidence when some evidence number is within ±0.1, or equals it rounded to
 * n's precision (139 for 139.2, 7 for 7.1). Signs are ignored: "a lift of 73.1%" quotes "+73.1%".
 */
export function isBacked(n: { raw: string; value: number }, allowed: number[]): boolean {
  const x = Math.abs(n.value);
  const d = decimals(n.raw);
  return allowed.some((a) => {
    const y = Math.abs(a);
    return Math.abs(x - y) <= 0.1 + 1e-9 || Math.abs(x - Number(y.toFixed(d))) < 1e-9;
  });
}

// ---------- verdict wording ----------
const PHRASE: Record<VerdictKind, RegExp> = {
  SHIP: /\bship(?:s|ping|ped)?\b/gi,
  KEEP_CONTROL: /\bkeep(?:s|ing)?\s+(?:the\s+)?control\b/gi,
  KEEP_RUNNING:
    /\b(?:keep(?:s|ing)?|continue|continuing)\s+(?:it\s+|the\s+(?:experiment|test)\s+)?running\b/gi,
  INVESTIGATE: /\binvestigat(?:e|es|ing|ion)\b/gi,
};
const NEGATION =
  /\b(?:not|no|never|cannot|can't|don't|do not|shouldn't|should not|won't|isn't|before|until|without|rather than|instead of|against)\b[^.!?]{0,30}$/i;

/** Words that call the hypothesis proven (checked only when the evidence has caveats). */
const CLAIM = /\b(?:supported|confirmed|proven|proved|validated|met|achieved)\b/gi;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches of `re` in `text`, split into affirmed and negated ("do not ship"). */
function uses(text: string, re: RegExp): { affirmed: number; negated: number } {
  let affirmed = 0;
  let negated = 0;
  for (const m of text.matchAll(new RegExp(re.source, 'gi')))
    if (NEGATION.test(text.slice(Math.max(0, m.index - 40), m.index))) negated++;
    else affirmed++;
  return { affirmed, negated };
}

export interface ValidationResult {
  ok: boolean;
  problems: string[];
}

/**
 * Accepts the LLM's prose only if (1) every number in it exists in the evidence (±0.1 / rounding)
 * and (2) the verdict wording matches `verdict.kind`: the recommendation affirms it, and neither the
 * TL;DR nor the recommendation negates it or affirms another verdict. "Risks" may mention anything.
 * (3) With caveats, the TL;DR and "hypothesis vs outcome" may not call the hypothesis confirmed.
 */
export function validateProse(
  prose: MemoProse,
  ev: MemoEvidence,
  evidenceText: string,
): ValidationResult {
  const problems: string[] = [];
  const allowed = extractNumbers(evidenceText).map((n) => n.value);
  for (const f of FIELDS)
    for (const n of extractNumbers(prose[f]))
      if (!isBacked(n, allowed)) problems.push(`${f}: number ${n.raw} is not in the evidence`);

  const kind = ev.verdict.kind;
  const own = uses(prose.recommendation, PHRASE[kind]);
  if (!own.affirmed)
    problems.push(`recommendation does not say "${ev.verdict.phrase}" (verdict ${kind})`);
  for (const f of ['tldr', 'recommendation'] as const) {
    const text = prose[f];
    if (uses(text, PHRASE[kind]).negated) problems.push(`${f}: negates the verdict ${kind}`);
    for (const other of Object.keys(PHRASE) as VerdictKind[])
      if (other !== kind && uses(text, PHRASE[other]).affirmed)
        problems.push(`${f}: says ${other} but the verdict is ${kind}`);
  }
  // Overclaiming: with any caveat on the table, the hypothesis can't be called proven.
  if (ev.caveats.length)
    for (const f of ['tldr', 'hypothesisVsOutcome'] as const)
      if (uses(prose[f], CLAIM).affirmed)
        problems.push(
          `${f}: claims the hypothesis was confirmed despite ${ev.caveats.length} caveat(s)`,
        );
  if (kind === 'SHIP') {
    const slug = ev.verdict.phrase.replace(/^ship /, '');
    if (!new RegExp(escape(slug), 'i').test(prose.recommendation))
      problems.push(`recommendation does not name the winner ${slug}`);
    for (const loser of ev.verdict.losers) {
      const loserSlug = loser.replace(/ \(.*\)$/, '');
      const re = new RegExp(`\\bship\\w*\\s+(?:the\\s+)?${escape(loserSlug)}`, 'i');
      for (const f of ['tldr', 'recommendation'] as const)
        if (uses(prose[f], re).affirmed) problems.push(`${f}: ships ${loserSlug}, a loser`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Parses the reply (JSON, maybe in a ``` fence). Throws on anything else. */
export function parseProse(reply: string): MemoProse {
  const body = reply
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('reply is not JSON');
  return memoProseSchema.parse(JSON.parse(body.slice(start, end + 1)));
}
