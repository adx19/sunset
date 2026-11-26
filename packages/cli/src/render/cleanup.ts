import type pc from 'picocolors';
import { BRAND, type CleanupRecord, type CodemodReport, type GitHubApi } from '@sunset/core';

type Colors = ReturnType<typeof pc.createColors>;

export function renderReport(r: CodemodReport, c: Colors): string[] {
  const out = [
    `Flag reads: ${r.sitesHandled}/${r.sitesFound} resolved · ${r.filesChanged.length} files changed · ${r.filesDeleted.length} deleted · −${r.linesRemoved}/+${r.linesAdded} lines`,
  ];
  for (const f of r.filesChanged) out.push(c.dim(`  M ${f}`));
  for (const f of r.filesDeleted) out.push(c.dim(`  D ${f}`));
  for (const k of r.keptAnalytics)
    out.push(c.dim(`  kept analytics: ${k.file}:${k.line} ${k.snippet}`));
  if (r.unhandled.length) {
    out.push(c.yellow(`Not handled (${r.unhandled.length}), left unchanged:`));
    for (const u of r.unhandled)
      out.push(c.yellow(`  ${u.file}:${u.line} ${u.snippet} (${u.reason})`));
  }
  if (r.commentsToReview.length) {
    out.push(`Comments to review (${r.commentsToReview.length}), not edited:`);
    for (const x of r.commentsToReview)
      out.push(c.dim(`  ${x.file}:${x.line} ${x.text} [${x.mentions.join(', ')}]`));
  }
  return out;
}

/** One line for `assess` on a completed experiment: where the cleanup stands. */
export async function cleanupStatus(
  record: CleanupRecord | null,
  github: GitHubApi | null,
): Promise<string> {
  if (!record) return 'code cleanup not started';
  if (record.status === 'gate-failed')
    return `verify gate failed on branch ${record.branch} (no PR)`;
  if (record.status === 'archived')
    return `PR #${record.pr?.number} merged; flag archived ${record.archivedAt?.slice(0, 10)}`;
  if (!record.pr) return `branch ${record.branch}`;
  if (github) {
    try {
      const pr = await github.getPullRequest(
        { owner: record.repo.owner, name: record.repo.name },
        record.pr.number,
      );
      if (pr.merged)
        return `PR #${record.pr.number} merged; next: ${BRAND.cli} finalize ${record.flag.name}`;
      return `PR #${record.pr.number} ${pr.state === 'open' ? 'open' : 'closed without merge'}: ${pr.url}`;
    } catch {
      // offline / no access: fall back to what we recorded
    }
  }
  return `PR #${record.pr.number} opened: ${record.pr.url}`;
}
