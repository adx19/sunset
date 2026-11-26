import { createColors } from 'picocolors';
import {
  BRAND,
  PROJECT_CONFIG_FILE,
  SRM_LABEL,
  bestCandidate,
  controlOf,
  guardrailFindings,
  lowerIsBetter,
  metricData,
  pct,
  primaryMetricOf,
  signedPct,
  type ExperimentSnapshot,
  type ProjectConfig,
  type SnapshotMetric,
  type SnapshotVariant,
  type Verdict,
  type VerdictCheckStatus,
  type VerdictKind,
} from '@sunset/core';

/** Everything `assess` prints fits this many columns. */
export const WIDTH = 120;

export interface RenderInput {
  snapshot: ExperimentSnapshot;
  verdict: Verdict;
  config: ProjectConfig;
  /** Lines about refresh / cache shown under the header. */
  notes?: string[];
  snapshotPath?: string | null;
}

type Colors = ReturnType<typeof createColors>;
type Align = 'l' | 'r';

/** Pads first, colours after, so ANSI codes never break column widths. */
function table(
  head: string[],
  rows: string[][],
  align: Align[],
  c: Colors,
  paint: (cell: string, row: number, col: number) => string = (s) => s,
): string[] {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const pad = (s: string, i: number) => (align[i] === 'r' ? s.padStart(w[i]!) : s.padEnd(w[i]!));
  const line = (cells: string[], f: (s: string, i: number) => string) =>
    '  ' +
    cells
      .map((s, i) => f(pad(s, i), i))
      .join('  ')
      .trimEnd();
  return [line(head, (s) => c.bold(s)), ...rows.map((r, ri) => line(r, (s, i) => paint(s, ri, i)))];
}

/** Greedy word wrap; continuation lines get `indent`. */
export function wrap(text: string, width: number, indent = ''): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word;
    const limit = out.length ? width - indent.length : width;
    if (next.length > limit && cur) {
      out.push(cur);
      cur = word;
    } else cur = next;
  }
  if (cur) out.push(cur);
  return out.map((l, i) => (i ? indent + l : l));
}

const STATUS_ICON: Record<VerdictCheckStatus, string> = {
  pass: '✓',
  warn: '⚠',
  fail: '✗',
  skip: '–',
};

const kindColor = (k: VerdictKind, c: Colors) =>
  ({ SHIP: c.green, KEEP_CONTROL: c.cyan, KEEP_RUNNING: c.yellow, INVESTIGATE: c.red })[k];

const statusColor = (s: VerdictCheckStatus, c: Colors) =>
  ({ pass: c.green, warn: c.yellow, fail: c.red, skip: c.dim })[s];

const isRate = (m: SnapshotMetric) => m.aggregation === 'occurrence';
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const fmtValue = (v: SnapshotVariant['value']) => (typeof v === 'string' ? `"${v}"` : String(v));
const fmtMean = (x: number) => x.toFixed(1);
const goal = (m: SnapshotMetric) => (lowerIsBetter(m) ? 'lower is better' : 'higher is better');

function header(s: ExperimentSnapshot, c: Colors, notes: string[]): string[] {
  const e = s.experiment;
  const started = e.startedAt ? `, started ${e.startedAt.slice(0, 16).replace('T', ' ')} UTC` : '';
  const out = [
    `${c.bold(e.name)}  ${c.dim('·')}  flag ${c.cyan(e.featureName)}  ${c.dim('·')}  ${e.status}  ${c.dim('·')}  ${days(e.ageDays)}${started}`,
  ];
  if (e.hypothesis) out.push(...wrap(e.hypothesis, WIDTH - 2).map((l) => c.dim(`  ${l}`)));
  for (const n of notes) out.push(...wrap(n, WIDTH - 2, '  ').map((l) => c.yellow(`! ${l}`)));
  return out;
}

function scorecard(s: ExperimentSnapshot, v: Verdict, c: Colors): string[] {
  const m = primaryMetricOf(s);
  if (!m || !v.primaryMetric)
    return [
      c.bold('Primary metric'),
      c.dim('  none: link a metric with an increase/decrease goal'),
    ];
  const rule =
    v.primaryMetric.rule === 'config'
      ? `set in ${PROJECT_CONFIG_FILE}`
      : 'first linked metric with an increase/decrease goal (Flagsmith has no primary marker)';
  const out = [
    `${c.bold('Primary metric')}  ${m.name} (${m.aggregation}, ${goal(m)})`,
    c.dim(`  chosen by: ${rule}`),
  ];
  const d = metricData(s, m);
  if (!d) return [...out, c.dim('  no results yet')];
  const rate = isRate(m);
  const best = bestCandidate(s)?.variant.key;
  const rows = s.variants.map((x) => {
    const st = d.variants[x.key];
    const inf = d.inference[x.key];
    const exp = s.exposures?.perVariant[x.key];
    return [
      x.display + (x.isControl && x.display !== 'control' ? ' (control)' : ''),
      String(st?.n ?? exp ?? 0),
      st ? (rate ? String(st.sum) : fmtMean(st.sum)) : '–',
      st ? (rate ? pct(st.mean) : fmtMean(st.mean)) : '–',
      x.isControl ? '' : inf ? signedPct(inf.lift) : '–',
      x.isControl ? '' : inf ? `[${signedPct(inf.ciLow)}, ${signedPct(inf.ciHigh)}]` : '–',
      x.isControl ? '' : inf ? pct(inf.chanceToWin) : 'not enough data',
    ];
  });
  out.push(
    ...table(
      [
        'VARIANT',
        'IDENTITIES',
        rate ? 'CONVERSIONS' : 'SUM',
        rate ? 'RATE' : 'MEAN',
        'LIFT',
        '95% CI',
        'CHANCE TO WIN',
      ],
      rows,
      ['l', 'r', 'r', 'r', 'r', 'r', 'r'],
      c,
      (cell, ri, col) => (col === 0 && s.variants[ri]!.key === best ? c.bold(cell) : cell),
    ),
  );
  return out;
}

function guardrailSection(s: ExperimentSnapshot, cfg: ProjectConfig, c: Colors): string[] {
  const gms = s.metrics.filter((m) => m.role === 'guardrail');
  if (!gms.length) return [c.bold('Guardrails'), c.dim('  none linked')];
  const findings = guardrailFindings(s, cfg);
  const cand = bestCandidate(s)?.variant;
  const control = controlOf(s);
  const out = [`${c.bold('Guardrails')}${cand ? c.dim(`  judged for ${cand.display}`) : ''}`];
  if (!findings || !cand || !control) return [...out, c.dim('  no candidate to judge yet')];
  const rows = findings.map((f) => {
    const d = metricData(s, f.metric);
    const cell = (k: string) => {
      const st = d?.variants[k];
      if (!st) return '–';
      return isRate(f.metric) ? `${pct(st.mean)} (${st.sum})` : fmtMean(st.mean);
    };
    return [
      f.metric.name,
      goal(f.metric),
      cell(control.key),
      cell(cand.key),
      f.pWorse === null ? '–' : pct(f.pWorse),
      `${STATUS_ICON[f.status]} ${f.reason}`,
    ];
  });
  out.push(
    ...table(
      ['GUARDRAIL', 'GOAL', 'CONTROL', cand.slug.toUpperCase(), 'P(WORSE)', 'STATUS'],
      rows,
      ['l', 'l', 'r', 'r', 'r', 'l'],
      c,
      (cell, ri, col) => (col === 5 ? statusColor(findings[ri]!.status, c)(cell) : cell),
    ),
  );
  return out;
}

function checksSection(v: Verdict, c: Colors): string[] {
  const titleW = Math.max(...v.checks.map((k) => k.title.length));
  const indent = ' '.repeat(4 + titleW + 2);
  const out = [c.bold('Checks')];
  for (const k of v.checks) {
    const col = statusColor(k.status, c);
    const measured = k.measured.replace(` (${SRM_LABEL})`, '');
    const first = wrap(measured, WIDTH - indent.length, indent);
    out.push(`  ${col(STATUS_ICON[k.status])} ${k.title.padEnd(titleW)}  ${first.join('\n')}`);
    const detail = `${k.reason} · need ${k.threshold}`;
    out.push(...wrap(detail, WIDTH - indent.length).map((l) => c.dim(indent + l)));
    if (k.id === 'srm' && k.status !== 'skip') out.push(c.dim(`${indent}SRM (${SRM_LABEL})`));
  }
  return out;
}

function verdictBox(s: ExperimentSnapshot, v: Verdict, c: Colors): string[] {
  const winner = v.winner && s.variants.find((x) => x.key === v.winner!.key);
  const title = v.kind === 'SHIP' && winner ? `SHIP  ${winner.display}` : v.kind.replace('_', ' ');
  const inner = WIDTH - 4;
  const lines = [title, ...wrap(v.headline, inner)];
  const w = Math.min(inner, Math.max(...lines.map((l) => l.length)));
  const paint = kindColor(v.kind, c);
  return [
    paint(`╭${'─'.repeat(w + 2)}╮`),
    ...lines.map(
      (l, i) => `${paint('│')} ${i === 0 ? c.bold(paint(l.padEnd(w))) : l.padEnd(w)} ${paint('│')}`,
    ),
    paint(`╰${'─'.repeat(w + 2)}╯`),
  ];
}

/** Text preview of `close` (Phase 3). Nothing is changed. */
export function closePreview(s: ExperimentSnapshot, v: Verdict): string[] {
  const flag = s.experiment.featureName;
  const name = (k: string) => s.variants.find((x) => x.key === k)?.display ?? k;
  const losers = v.losers.map((l) => name(l.key)).join(', ');
  switch (v.kind) {
    case 'SHIP':
    case 'KEEP_CONTROL': {
      const w = v.winner!;
      return [
        `1. ask you to approve (nothing changes before that)`,
        `2. Flagsmith: send 100% of the experiment to ${name(w.key)}, complete the experiment, set ${flag}'s default value to ${fmtValue(w.value)}`,
        `3. code: keep the ${name(w.key)} branch, delete the ${losers} code (ts-morph), then run typecheck + tests on the cleanup branch`,
        `4. open a pull request with the decision memo; ${flag} is archived after you merge it`,
      ];
    }
    case 'KEEP_RUNNING':
      return [
        `nothing: close refuses until the verdict is SHIP or KEEP CONTROL. Re-run assess later.`,
      ];
    case 'INVESTIGATE':
      return [
        `nothing: close refuses while the data looks wrong. Fix the failed check above first.`,
      ];
  }
}

export function renderAssessment(input: RenderInput, opts: { color?: boolean } = {}): string {
  const c = createColors(opts.color ?? false);
  const { snapshot: s, verdict: v, config, notes = [] } = input;
  const out: string[] = [
    ...header(s, c, notes),
    '',
    ...scorecard(s, v, c),
    '',
    ...guardrailSection(s, config, c),
    '',
    ...checksSection(v, c),
    '',
    ...verdictBox(s, v, c),
    '',
    c.bold(`What \`${BRAND.cli} close\` would do`) + c.dim('  (preview only; nothing was changed)'),
    ...closePreview(s, v).flatMap((l) => wrap(l, WIDTH - 2, '     ').map((x) => `  ${x}`)),
  ];
  const foot = [`snapshot ${v.snapshotHash.slice(0, 12)}`];
  if (input.snapshotPath) foot.push(`saved to ${input.snapshotPath}`);
  out.push('', c.dim(foot.join(' · ')));
  return out.join('\n');
}
