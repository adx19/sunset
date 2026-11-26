import * as p from '@clack/prompts';
import pc from 'picocolors';
import { BRAND, runDoctor, type DoctorCheck } from '@sunset/core';

const ICON = { ok: pc.green('✓'), fail: pc.red('✗'), skip: pc.dim('–') } as const;

export function formatCheck(c: DoctorCheck): string {
  const detail = c.detail ? pc.dim(`  ${c.detail}`) : '';
  const hint = c.hint ? `\n    ${pc.yellow('fix:')} ${c.hint}` : '';
  return `${ICON[c.status]} ${c.label}${detail}${hint}`;
}

export async function doctorCommand(opts: { json?: boolean }): Promise<void> {
  if (opts.json) {
    const report = await runDoctor();
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  p.intro(`${BRAND.cli} doctor`);
  const s = process.stdout.isTTY ? p.spinner() : null;
  s?.start('Checking');
  const report = await runDoctor();
  s?.stop('Checks done');
  console.log(report.checks.map(formatCheck).join('\n'));
  p.outro(report.ok ? pc.green('All checks passed') : pc.red('Some checks failed'));
  process.exitCode = report.ok ? 0 : 1;
}
