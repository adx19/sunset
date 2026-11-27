import pc from 'picocolors';
import {
  cliRun,
  ConfigError,
  FlagsmithClient,
  listExperimentRows,
  loadConfig,
  type ExperimentRow,
} from '@sunset/core';

const STATUS_COLOR: Record<string, (s: string) => string> = {
  running: pc.green,
  paused: pc.yellow,
  completed: pc.dim,
  created: pc.cyan,
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function cells(r: ExperimentRow): string[] {
  const top = r.top ? `${r.top.display} ${pct(r.top.chanceToWin)}` : '—';
  return [
    r.name,
    r.flag,
    r.status,
    r.primaryMetric ?? '—',
    r.enrolled === null ? '—' : String(r.enrolled),
    top,
    `${r.ageDays}d`,
  ];
}

/** Plain-text table; colour is applied after padding so widths stay right. */
export function formatTable(rows: ExperimentRow[]): string {
  const head = ['NAME', 'FLAG', 'STATUS', 'PRIMARY', 'ENROLLED', 'TOP VARIANT (WIN %)', 'AGE'];
  const body = rows.map(cells);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (c: string[], color = (s: string, _i: number) => s) =>
    c
      .map((v, i) => color(i === 4 || i === 6 ? v.padStart(widths[i]!) : v.padEnd(widths[i]!), i))
      .join('  ');
  const out = [line(head, (s) => pc.bold(s))];
  for (const [i, b] of body.entries()) {
    const status = rows[i]!.status;
    out.push(line(b, (s, col) => (col === 2 ? (STATUS_COLOR[status] ?? String)(s) : s)));
  }
  return out.join('\n');
}

export async function listCommand(opts: { json?: boolean }): Promise<void> {
  try {
    const client = FlagsmithClient.fromConfig(loadConfig());
    const rows = await listExperimentRows(client);
    if (opts.json) {
      process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
      return;
    }
    if (!rows.length) {
      console.log(pc.dim('No experiments in this environment.'));
      return;
    }
    console.log(formatTable(rows));
    const pending = rows.filter((r) => !r.top).length;
    if (pending)
      console.log(pc.dim(`\n${pending} without computed results (refresh in Flagsmith).`));
    for (const r of rows)
      if (r.resultsError) console.error(pc.yellow(`! ${r.name}: ${r.resultsError}`));
  } catch (e) {
    const msg =
      e instanceof ConfigError ? `${e.message}\nRun: ${cliRun('doctor')}` : (e as Error).message;
    if (opts.json) process.stdout.write(JSON.stringify({ error: msg }) + '\n');
    else console.error(pc.red(msg));
    process.exitCode = 1;
  }
}
