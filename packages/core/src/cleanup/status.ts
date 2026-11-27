import { resolve } from 'node:path';
import { BRAND } from '../brand.js';
import { cliRun } from '../cli-run.js';
import type { GitHubApi } from '../git/github.js';
import { loadProjectConfig } from '../verdict/config.js';
import type { CleanupRecord } from './source.js';

/** `--repo`, else `targetRepo` in the project config, else `../<slug>-demo` (relative to cwd). */
export function targetRepo(cwd: string, flag?: string): string {
  if (flag) return resolve(cwd, flag);
  const { config } = loadProjectConfig(cwd);
  return resolve(cwd, config.targetRepo ?? `../${BRAND.slug}-demo`);
}

/** One line: where the code cleanup of a closed experiment stands (PR state asked live if possible). */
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
        return `PR #${record.pr.number} merged; next: ${cliRun(`finalize ${record.flag.name}`)}`;
      return `PR #${record.pr.number} ${pr.state === 'open' ? 'open' : 'closed without merge'}: ${pr.url}`;
    } catch {
      // offline / no access: fall back to what we recorded
    }
  }
  return `PR #${record.pr.number} opened: ${record.pr.url}`;
}
