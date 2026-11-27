import type pc from 'picocolors';
import type { CodemodReport } from '@sunset/core';

export { cleanupStatus } from '@sunset/core';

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
