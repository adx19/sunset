import { simpleGit, type SimpleGit } from 'simple-git';

/** Local git state the cleanup needs before it touches anything. */

export class GitPreconditionError extends Error {
  override name = 'GitPreconditionError';
}

export interface GitHubRepoRef {
  owner: string;
  name: string;
}

/** `https://github.com/o/r(.git)`, `git@github.com:o/r.git`, `ssh://git@github.com/o/r` → {o, r}. */
export function parseGitHubUrl(url: string): GitHubRepoRef | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return m ? { owner: m[1]!, name: m[2]! } : null;
}

export interface RepoState {
  git: SimpleGit;
  branch: string;
  head: string;
  origin: GitHubRepoRef;
  originUrl: string;
}

/**
 * Clean tree, a GitHub `origin`, on `defaultBranch` (when given) and level with origin's copy of it.
 * Throws GitPreconditionError naming what to fix; changes nothing (except `git fetch`).
 */
export async function checkRepo(
  repoPath: string,
  opts: { defaultBranch?: string; fetch?: boolean } = {},
): Promise<RepoState> {
  const git = simpleGit(repoPath);
  if (!(await git.checkIsRepo().catch(() => false)))
    throw new GitPreconditionError(`${repoPath} is not a git repository`);
  const status = await git.status();
  if (!status.isClean())
    throw new GitPreconditionError(
      `${repoPath} has uncommitted changes (${status.files
        .slice(0, 5)
        .map((f) => f.path)
        .join(', ')}${status.files.length > 5 ? ', …' : ''}); commit or stash them first`,
    );
  // the configured URL, not `remote -v` (which applies url.*.insteadOf rewrites)
  const originUrl = (await git.getConfig('remote.origin.url')).value ?? undefined;
  if (!originUrl)
    throw new GitPreconditionError(
      `${repoPath} has no origin remote; add the GitHub repo: git remote add origin https://github.com/<owner>/<repo>.git`,
    );
  const origin = parseGitHubUrl(originUrl);
  if (!origin) throw new GitPreconditionError(`origin (${originUrl}) is not a GitHub repository`);
  const branch = status.current ?? '';
  if (opts.defaultBranch && branch !== opts.defaultBranch)
    throw new GitPreconditionError(
      `${repoPath} is on ${branch || 'a detached HEAD'}; check out ${opts.defaultBranch} first`,
    );
  if (opts.defaultBranch && opts.fetch !== false) {
    await git.fetch('origin', opts.defaultBranch).catch(() => {
      throw new GitPreconditionError(
        `could not fetch ${opts.defaultBranch} from origin (no network or no access?); if it was never pushed: git push -u origin ${opts.defaultBranch}`,
      );
    });
    const [local, remote] = await Promise.all([
      git.revparse(['HEAD']),
      git.revparse([`origin/${opts.defaultBranch}`]),
    ]);
    if (local !== remote)
      throw new GitPreconditionError(
        `${opts.defaultBranch} differs from origin/${opts.defaultBranch}; push or pull first so the PR shows only the cleanup`,
      );
  }
  return { git, branch, head: await git.revparse(['HEAD']), origin, originUrl };
}

/** True if the branch exists locally or on origin. */
export async function branchExists(git: SimpleGit, branch: string): Promise<boolean> {
  const local = await git.branchLocal();
  if (local.all.includes(branch)) return true;
  const remote = await git.listRemote(['--heads', 'origin', branch]).catch(() => '');
  return remote.trim() !== '';
}
