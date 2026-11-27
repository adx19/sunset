import { BRAND } from '../brand.js';
import { cliRun } from '../cli-run.js';
import type { AuditEntry } from '../audit/audit.js';
import type { ApprovedPlan } from '../cleanup/source.js';
import type { CodemodReport } from '../codemod/types.js';
import type { ClosePlan } from '../plan/plan.js';
import { formatStep, type GateResult } from '../verify/gate.js';

/** Pull request title, commit message, labels and body. Pure, so the body is testable as a file. */

export const PR_LABELS = [
  { name: BRAND.slug, color: 'f59e0b', description: `Opened by ${BRAND.name}` },
  {
    name: 'experiment-cleanup',
    color: '6366f1',
    description: 'Removes the losing variants of a finished experiment',
  },
];

export function cleanupBranch(plan: ClosePlan): string {
  return `${BRAND.slug}/${plan.flag.name}-ship-${plan.winner.slug}`;
}

export function prTitle(plan: ClosePlan): string {
  return `${BRAND.emoji} Ship ${plan.winner.slug}: ${plan.flag.name} experiment #${plan.experimentId}`;
}

export function commitMessage(plan: ClosePlan): string {
  return `refactor: removed losing variants of ${plan.flag.name} (experiment #${plan.experimentId}, shipped ${plan.winner.slug})`;
}

export interface PrBodyInput {
  approved: ApprovedPlan;
  /** The approved decision memo (markdown), if the file still exists. */
  memo: string | null;
  report: CodemodReport;
  gate: GateResult;
}

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;
const fileLine = (f: string, l: number) => code(`${f}:${l}`);
const time = (iso: string) => iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z');

/** `## Evidence` … up to the next `## ` heading of the memo (tables rendered by code, not the LLM). */
export function memoSection(memo: string, heading: string): string | null {
  const lines = memo.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .trim()
    .replace(/^### /gm, '#### ');
}

function auditRow(e: AuditEntry): string {
  const what = e.request
    ? `${e.request.method} ${code(e.request.path)}`
    : e.action === 'approve'
      ? `typed ${code(String(e.detail?.typed ?? ''))}`
      : e.action === 'verify'
        ? `${String(e.detail?.passed ?? '?')}/${String(e.detail?.total ?? '?')} identities`
        : e.action === 'freeze-evidence'
          ? `snapshot ${code(String(e.detail?.snapshotHash ?? '').slice(0, 12))}`
          : '';
  return `| ${time(e.ts)} | ${esc(e.actor)} | ${e.action} | ${esc(what)} | ${e.responseStatus ?? ''} |`;
}

export function prBody(input: PrBodyInput): string {
  const { approved: a, report: r, gate } = input;
  const p = a.plan;
  const v = p.verdict;
  const verdictText = `${v.kind.replace('_', ' ')}${v.kind === 'SHIP' || v.kind === 'KEEP_CONTROL' ? ` ${p.winner.display}` : ''}`;
  const out: string[] = [];

  out.push(
    `**Verdict: ${verdictText}** · flag ${code(p.flag.name)} · experiment #${p.experimentId} (${esc(p.experimentName)}) · plan ${code(p.id)}`,
    '',
    `> ${v.headline}`,
    '',
    `This PR removes the code of ${p.losers.map((l) => `**${l.display}**`).join(' and ')} and keeps **${p.winner.display}** (${code(String(p.winner.value))}), which every user already gets from Flagsmith.`,
    '',
  );

  // Evidence (from the memo when available; the numbers come from code, not the LLM)
  out.push('## Evidence', '');
  const evidence = input.memo ? memoSection(input.memo, 'Evidence') : null;
  if (evidence) out.push(evidence, '');
  else {
    out.push('| Check | Status | Measured | Need |', '|---|---|---|---|');
    for (const c of v.checks)
      out.push(`| ${esc(c.title)} | ${c.status} | ${esc(c.measured)} | ${esc(c.threshold)} |`);
    out.push('');
  }
  const caveats = input.memo ? memoSection(input.memo, 'Risks & caveats') : null;
  if (caveats)
    out.push('<details><summary>Risks & caveats</summary>', '', caveats, '', '</details>', '');

  // Flagsmith
  out.push('## Flagsmith changes', '');
  const writes = a.audit.filter((e) => e.request);
  if (writes.length) {
    for (const e of writes)
      out.push(
        `- ${e.action}: ${e.request!.method} ${code(e.request!.path)} → ${e.responseStatus ?? 'no response'}`,
      );
  } else out.push('- no Flagsmith writes recorded for this plan');
  if (a.verify)
    out.push(
      `- ${a.verify.passed === a.verify.total ? '✅' : '❌'} **${a.verify.passed}/${a.verify.total} verified**: identities evaluated with the server key get ${code(String(p.winner.value))} (${a.verify.random} random + ${a.verify.known} simulated)`,
    );
  out.push('');

  // Cleanup
  out.push(
    '## Code cleanup',
    '',
    `- Flag reads: **${r.sitesHandled}/${r.sitesFound} resolved** to the winner`,
    `- Files changed: ${r.filesChanged.map(code).join(', ') || 'none'}`,
    `- Files deleted: ${r.filesDeleted.map(code).join(', ') || 'none'}`,
    `- Lines: **−${r.linesRemoved} / +${r.linesAdded}**`,
    `- Rules applied: ${[...new Set(r.applied.map((x) => x.rule))].sort().join(', ') || 'none'}`,
  );
  out.push(
    r.keptAnalytics.length
      ? `- Kept analytics (conversion events, not experiment code): ${r.keptAnalytics.map((k) => `${code(k.snippet)} at ${fileLine(k.file, k.line)}`).join('; ')}`
      : '- Kept analytics: none',
  );
  out.push('');
  if (r.unhandled.length) {
    out.push(
      `### ⚠ Not handled (${r.unhandled.length}): left unchanged, needs a human`,
      '',
      '| Where | Code | Why |',
      '|---|---|---|',
      ...r.unhandled.map(
        (u) => `| ${fileLine(u.file, u.line)} | ${code(esc(u.snippet))} | ${esc(u.reason)} |`,
      ),
      '',
    );
  } else out.push('Unhandled flag reads: **none**.', '');
  if (r.commentsToReview.length) {
    out.push(
      `### Comments to review (${r.commentsToReview.length})`,
      '',
      'Comments are never rewritten. These still mention a removed variant and may be stale:',
      '',
      ...r.commentsToReview.map(
        (c) =>
          `- ${fileLine(c.file, c.line)}: “${esc(c.text)}” (mentions ${c.mentions.map(code).join(', ')})`,
      ),
      '',
    );
  } else out.push('Comments mentioning removed variants: **none**.', '');

  // Verify gate
  out.push(
    '## Verify gate',
    '',
    ...gate.steps.map((s) => `- ${code(s.command)}: ${formatStep(s)}`),
    '',
  );

  // Audit
  out.push(
    '## Audit trail',
    '',
    `<details><summary>${a.audit.length} entries for plan ${code(p.id)} (approved by ${esc(a.approvedBy)} at ${time(a.approvedAt)})</summary>`,
    '',
    '| Time (UTC) | Actor | Action | Detail | HTTP |',
    '|---|---|---|---|---|',
    ...a.audit.map(auditRow),
    '',
    '</details>',
    '',
  );

  out.push(
    '## After merge',
    '',
    `Run ${code(cliRun(`finalize ${p.flag.name}`))}: it checks that no code reads the flag any more, then archives ${code(p.flag.name)} in Flagsmith.`,
    '',
  );

  if (input.memo)
    out.push(
      '<details><summary>Full decision memo</summary>',
      '',
      input.memo
        .trim()
        .replace(/^### /gm, '##### ')
        .replace(/^## /gm, '#### ')
        .replace(/^# /gm, '### '),
      '',
      '</details>',
      '',
    );

  out.push(
    '---',
    `_${BRAND.emoji} Opened by ${BRAND.name}: ${BRAND.tagline} Merging this PR is human gate #2._`,
    '',
  );
  return out.join('\n');
}
