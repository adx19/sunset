/**
 * Output formatting only. Everything a Flagsmith user wrote (experiment / flag / variant / metric
 * names, hypotheses, values) goes inside fenced `data` or `json` blocks; text outside the blocks is
 * written by this server. The fence is always longer than any backtick run in the content, so the
 * content cannot close it.
 */

export const HYPOTHESIS_MAX = 300;
export const NAME_MAX = 120;

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Fenced block that its content cannot break out of. */
export function fenced(lang: 'data' | 'json', content: string): string {
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
}

export const dataBlock = (lines: string[]): string => fenced('data', lines.join('\n'));
export const jsonBlock = (value: unknown): string => fenced('json', JSON.stringify(value, null, 2));

/** Plain-text table for a data block (no Markdown pipes, so user text can't add columns). */
export function textTable(rows: Record<string, string>[]): string[] {
  if (!rows.length) return ['(none)'];
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => (r[c] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((x, i) => x.padEnd(w[i]!))
      .join('  ')
      .trimEnd();
  return [line(cols), ...rows.map((r) => line(cols.map((c) => r[c] ?? '')))];
}

/** One-line, length-capped user string (newlines would fake structure inside the block). */
export const oneLine = (s: string, max = NAME_MAX): string =>
  truncate(s.replace(/\s*[\r\n]+\s*/g, ' '), max);

export interface ToolText {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export const text = (parts: string[], isError = false): ToolText => ({
  content: [{ type: 'text', text: parts.filter((p) => p !== '').join('\n\n') }],
  ...(isError && { isError: true }),
});

/** Errors can quote user text (e.g. the experiment names in "no match"), so it goes in a block too. */
export const errorText = (message: string): ToolText =>
  text(['**Error.** Nothing was changed. Details:', dataBlock([message])], true);
