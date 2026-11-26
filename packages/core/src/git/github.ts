import { execFileSync } from 'node:child_process';
import { Octokit } from '@octokit/rest';
import { BRAND } from '../brand.js';
import type { GitHubRepoRef } from './repo.js';

/** The GitHub calls the cleanup and finalize make (an interface, so tests can fake it). */
export interface GitHubApi {
  defaultBranch(repo: GitHubRepoRef): Promise<string>;
  ensureLabels(
    repo: GitHubRepoRef,
    labels: { name: string; color: string; description: string }[],
  ): Promise<string[]>;
  openPullRequest(
    repo: GitHubRepoRef,
    pr: { title: string; body: string; head: string; base: string; labels: string[] },
  ): Promise<{ number: number; url: string }>;
  getPullRequest(
    repo: GitHubRepoRef,
    number: number,
  ): Promise<{
    state: 'open' | 'closed';
    merged: boolean;
    mergedAt: string | null;
    url: string;
    base: string;
  }>;
}

/** GITHUB_TOKEN, else `gh auth token`, else null. */
export function githubToken(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.GITHUB_TOKEN?.trim()) return env.GITHUB_TOKEN.trim();
  try {
    const t = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return t || null;
  } catch {
    return null;
  }
}

export function octokitGitHub(token: string): GitHubApi {
  // quiet: an expected 404 (label lookup) would otherwise be logged; errors still throw
  const quiet = () => {};
  const ok = new Octokit({
    auth: token,
    userAgent: `${BRAND.slug}-cli`,
    log: { debug: quiet, info: quiet, warn: quiet, error: quiet },
  });
  return {
    async defaultBranch(r) {
      const { data } = await ok.repos.get({ owner: r.owner, repo: r.name });
      return data.default_branch;
    },
    async ensureLabels(r, labels) {
      const created: string[] = [];
      for (const l of labels) {
        try {
          await ok.issues.getLabel({ owner: r.owner, repo: r.name, name: l.name });
        } catch (e) {
          if ((e as { status?: number }).status !== 404) throw e;
          await ok.issues.createLabel({ owner: r.owner, repo: r.name, ...l });
          created.push(l.name);
        }
      }
      return created;
    },
    async openPullRequest(r, pr) {
      const { data } = await ok.pulls.create({
        owner: r.owner,
        repo: r.name,
        title: pr.title,
        body: pr.body,
        head: pr.head,
        base: pr.base,
      });
      if (pr.labels.length)
        await ok.issues.addLabels({
          owner: r.owner,
          repo: r.name,
          issue_number: data.number,
          labels: pr.labels,
        });
      return { number: data.number, url: data.html_url };
    },
    async getPullRequest(r, number) {
      const { data } = await ok.pulls.get({ owner: r.owner, repo: r.name, pull_number: number });
      return {
        state: data.state === 'open' ? 'open' : 'closed',
        merged: Boolean(data.merged),
        mergedAt: data.merged_at,
        url: data.html_url,
        base: data.base.ref,
      };
    },
  };
}
