import { ts, type SourceFile } from 'ts-morph';
import type { CommentToReview } from './types.js';

/**
 * Comments are never rewritten (their meaning can't be checked), but a comment that still names a
 * removed variant is probably stale. This finds them so a human can review them in the PR.
 */

interface Term {
  /** Shown in the report. */
  label: string;
  re: RegExp;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole words only: `control` matches "the control variant", not "controlled". */
const word = (s: string, flags: string) =>
  new RegExp(`(?<![A-Za-z0-9_])${escape(s)}(?![A-Za-z0-9_])`, flags);

export interface CommentTermsInput {
  winner: { key: string; value: string; name?: string };
  losers: { key: string; value: string; name?: string }[];
  /** Basenames (no extension) of the files the codemod deleted, e.g. `OneClickCheckout`. */
  deletedNames: string[];
}

const ROLE = 'variant|group|arm|branch|cohort|bucket|version|experience';
/**
 * A plain word (`control`, `Checkout`) is too common to flag on its own: only quoted, or next to a
 * role word ("the control group", "variant Checkout").
 */
const plainWord = (s: string): RegExp => {
  const w = escape(s);
  return new RegExp(
    `(['"\`])${w}\\1|(?<![A-Za-z0-9_])${w}\\s+(?:${ROLE})\\b|\\b(?:${ROLE})\\s+${w}(?![A-Za-z0-9_])`,
    'i',
  );
};
const isPlainWord = (s: string) => /^[A-Za-z]+$/.test(s);

/** `one_click` → `one_click`, `one click`, `one-click`, `OneClick`. */
function slugForms(slug: string): Term[] {
  const parts = slug.split(/[_\-\s]+/).filter(Boolean);
  if (parts.length < 2)
    return [{ label: slug, re: isPlainWord(slug) ? plainWord(slug) : word(slug, 'i') }];
  const pascal = parts.map((p) => p[0]!.toUpperCase() + p.slice(1)).join('');
  return [
    { label: slug, re: word(slug, 'i') },
    { label: parts.join(' '), re: word(parts.join(' '), 'i') },
    { label: parts.join('-'), re: word(parts.join('-'), 'i') },
    { label: pascal, re: word(pascal, '') },
  ];
}

export function commentTerms(input: CommentTermsInput): Term[] {
  const kept = [input.winner.key, input.winner.value, input.winner.name ?? '']
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  const terms: Term[] = [];
  for (const l of input.losers) {
    terms.push({ label: l.key, re: isPlainWord(l.key) ? plainWord(l.key) : word(l.key, '') });
    const words = l.value.trim().split(/\s+/);
    if (words.length > 1) {
      terms.push({ label: l.value, re: word(l.value, 'i') });
      // a distinctive head token ("1-click" of "1-click buy") is how people refer to a variant
      if (/[\d-]/.test(words[0]!)) terms.push({ label: words[0]!, re: word(words[0]!, 'i') });
    } else if (l.value) {
      terms.push({
        label: l.value,
        re: isPlainWord(l.value) ? plainWord(l.value) : word(l.value, ''),
      });
    }
    if (l.name && l.name !== l.key) terms.push(...slugForms(l.name));
  }
  for (const n of input.deletedNames) terms.push({ label: n, re: word(n, '') });

  // never flag a term that is part of what was kept (e.g. "buy" when "Buy now" won)
  const seen = new Set<string>();
  return terms.filter((t) => {
    const k = t.label.toLowerCase();
    if (seen.has(k) || kept.some((w) => w.includes(k))) return false;
    seen.add(k);
    return true;
  });
}

/** Every comment in the file (leading trivia of every node/token; JSX text is skipped). */
export function fileComments(sf: SourceFile): { pos: number; text: string }[] {
  const text = sf.getFullText();
  const compiled = sf.compilerNode;
  const seen = new Set<number>();
  const out: { pos: number; text: string }[] = [];
  const visit = (n: ts.Node) => {
    if (n.kind === ts.SyntaxKind.JsxText) return;
    const ranges = [
      ...(ts.getLeadingCommentRanges(text, n.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, n.end) ?? []),
    ];
    for (const r of ranges) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      out.push({ pos: r.pos, text: text.slice(r.pos, r.end) });
    }
    for (const c of n.getChildren(compiled)) visit(c);
  };
  visit(compiled);
  return out.sort((a, b) => a.pos - b.pos);
}

/** Comments (in `files`, after the codemod) that mention a removed variant. One entry per line. */
export function commentsToReview(
  files: SourceFile[],
  terms: Term[],
  rel: (sf: SourceFile) => string,
): CommentToReview[] {
  if (!terms.length) return [];
  const out: CommentToReview[] = [];
  for (const sf of files) {
    for (const c of fileComments(sf)) {
      const startLine = sf.getLineAndColumnAtPos(c.pos).line;
      c.text.split('\n').forEach((lineText, i) => {
        const mentions = terms.filter((t) => t.re.test(lineText)).map((t) => t.label);
        if (!mentions.length) return;
        const clean = lineText
          .trim()
          .replace(/^(\/\/+|\/\*+|\*+\/?)\s*/, '')
          .replace(/\s*\*\/$/, '');
        out.push({
          file: rel(sf),
          line: startLine + i,
          text: clean.length > 120 ? `${clean.slice(0, 117)}…` : clean,
          mentions,
        });
      });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
