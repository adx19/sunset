import { createInterface } from 'node:readline';
import pc from 'picocolors';
import { BRAND, cliRun, flagScopes, type ClosePlan, type Memo, type PlanStep } from '@sunset/core';
import { WIDTH, wrap } from './render/assess.js';

type Colors = ReturnType<typeof pc.createColors>;

/** Asks one question; resolves null on Ctrl+C / end of input. Tests inject a fake. */
export type Ask = (question: string) => Promise<string | null>;

/** readline on stdin; writes the prompt to `output` (stderr with --json so stdout stays JSON). */
export function terminalAsk(output: NodeJS.WritableStream = process.stdout): Ask {
  return (question) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output, terminal: true });
      let done = false;
      const finish = (v: string | null) => {
        if (done) return;
        done = true;
        rl.close();
        resolve(v);
      };
      rl.on('SIGINT', () => {
        output.write('\n');
        finish(null);
      });
      rl.on('close', () => finish(null));
      rl.question(question, (a) => finish(a));
    });
}

/** Compact memo lines, coloured (core returns them plain). */
export function renderCompactMemo(memo: Memo, c: Colors): string[] {
  return memo.compact.flatMap((l, i) => {
    const lines = wrap(l, WIDTH, l.startsWith('  - ') ? '    ' : '  ');
    if (i === 0) return lines.map((x) => c.bold(x));
    if (l === 'Caveats') return [c.yellow(l)];
    if (l.startsWith('  - ')) return lines.map((x) => c.yellow(x));
    return lines;
  });
}

/** Before → after per scope (environment default, then each segment override): one row per variant. */
export function renderBeforeAfter(plan: ClosePlan, c: Colors): string[] {
  const variants = [plan.winner, ...plan.losers];
  const before = flagScopes(plan.before, variants, plan.experimentSegmentId);
  const after = flagScopes(plan.after, variants, plan.experimentSegmentId);
  const nameW = Math.max(24, ...variants.map((v) => v.display.length + 4));
  const pct = (n: number | undefined) => `${n ?? 0}%`.padStart(6);
  const out = [
    c.bold(`Flag ${plan.flag.name}: who gets what`),
    `${''.padEnd(nameW)}${'before'.padStart(8)}${'after'.padStart(10)}`,
  ];
  for (const b of before) {
    const a = after.find((x) => x.id === b.id) ?? b;
    const en = b.enabled === a.enabled ? '' : `  (enabled ${b.enabled} → ${a.enabled})`;
    out.push(`  ${b.label}${en}`);
    for (const row of b.split) {
      const na = a.split.find((x) => x.key === row.key)?.weight;
      const changed = na !== row.weight;
      const line = `    ${row.display.padEnd(nameW - 4)}${pct(row.weight)}  →${pct(na)}`;
      out.push(
        changed ? (row.key === plan.winner.key ? c.green(line) : c.yellow(line)) : c.dim(line),
      );
    }
  }
  return out;
}

/** One-line JSON with spaces after `{`, `[` and `,` so it wraps at 120 columns. */
export const oneLineJson = (b: unknown): string =>
  JSON.stringify(b, null, 1).replace(/\n\s*/g, ' ');
const shortBody = (b: unknown) => (b === undefined ? '' : ` ${oneLineJson(b)}`);

/**
 * Numbered steps of `command` (close/approve). With the cleanup on, every step runs in this command;
 * with `--no-cleanup` (or no GitHub) the code steps are listed as "later".
 */
export function renderSteps(
  plan: ClosePlan,
  c: Colors,
  opts: { command: 'close' | 'approve'; cleanup: boolean },
): string[] {
  const now = plan.steps.filter((s) => opts.cleanup || s.phase <= 3);
  const later = plan.steps.filter((s) => !opts.cleanup && s.phase > 3);
  const step = (s: PlanStep, dim: boolean) => {
    const lines = [
      ...wrap(`${s.n}. ${s.description}`, WIDTH - 2, '     ').map((x) => `  ${x}`),
      ...(s.request
        ? wrap(
            `${s.request.method} ${s.request.path}${shortBody(s.request.body)}`,
            WIDTH - 5,
            '  ',
          ).map((x) => `     ${c.cyan(x)}`)
        : []),
      ...wrap(`→ ${s.expectedEffect}`, WIDTH - 5, '  ').map((x) => `     ${c.dim(x)}`),
    ];
    return dim ? lines.map((l) => c.dim(l)) : lines;
  };
  return [
    c.bold(`What ${BRAND.cli} ${opts.command} does`),
    ...now.flatMap((s) => step(s, false)),
    ...(later.length
      ? [
          c.dim(
            `Later (code cleanup + pull request; not run now: \`${cliRun(`clean ${plan.flag.name}`)}\`)`,
          ),
          ...later.flatMap((s) => step(s, true)),
        ]
      : []),
  ];
}

export interface GateResult {
  approved: boolean;
  /** What the user typed (null = Ctrl+C / no input). */
  typed: string | null;
}

/**
 * Gate #1: the user types the winner's slug (e.g. `buy_now`). Anything else, or Ctrl+C, declines.
 * There is deliberately no `--yes` for writes.
 */
export async function approvalGate(plan: ClosePlan, ask: Ask, c: Colors): Promise<GateResult> {
  const expected = plan.winner.slug;
  const typed = await ask(
    `${c.bold(`Type ${c.green(expected)} to ship ${plan.winner.display} to everyone`)} ${c.dim('(anything else cancels)')}: `,
  );
  return { approved: typed !== null && typed.trim() === expected, typed };
}
