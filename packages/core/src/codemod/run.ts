import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { Project } from 'ts-morph';
import { applyCodemod } from './codemod.js';
import { CodemodError, type CodemodInput, type CodemodResult } from './types.js';

const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.html',
  '.json',
  '.vue',
  '.svelte',
]);

/** Loads the repo's TS project (following tsconfig `references`). */
export function loadRepoProject(repoPath: string, tsconfig = 'tsconfig.json'): Project {
  const configPath = resolve(repoPath, tsconfig);
  if (!existsSync(configPath)) throw new CodemodError(`no ${tsconfig} in ${repoPath}`);
  const project = new Project({ tsConfigFilePath: configPath });
  const config = JSON.parse(stripJsonComments(readFileSync(configPath, 'utf8'))) as {
    references?: { path: string }[];
  };
  for (const ref of config.references ?? []) {
    let p = resolve(repoPath, ref.path);
    if (!p.endsWith('.json')) p = join(p, 'tsconfig.json');
    if (existsSync(p)) project.addSourceFilesFromTsConfig(p);
  }
  return project;
}

function stripJsonComments(s: string): string {
  return s
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str?: string) => str ?? '')
    .replace(/,(\s*[}\]])/g, '$1');
}

/** Tracked repo files that are not part of the TS project (html, json, scripts outside tsconfig…). */
function extraTexts(repoPath: string, project: Project): { path: string; text: string }[] {
  let listed: string[];
  try {
    listed = execFileSync('git', ['ls-files'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
  const inProject = new Set(project.getSourceFiles().map((sf) => sf.getFilePath().toLowerCase()));
  const out: { path: string; text: string }[] = [];
  for (const f of listed) {
    if (!TEXT_EXTS.has(extname(f))) continue;
    const abs = resolve(repoPath, f);
    if (inProject.has(abs.replace(/\\/g, '/').toLowerCase()) || !existsSync(abs)) continue;
    out.push({ path: f, text: readFileSync(abs, 'utf8') });
  }
  return out;
}

export interface RunCodemodOptions {
  /** Write the changes to disk (default false: dry run). */
  write?: boolean;
}

/** Codemod on a repo on disk. Dry run unless `write`. */
export async function runCodemod(
  input: CodemodInput,
  opts: RunCodemodOptions = {},
): Promise<CodemodResult> {
  const repoPath = resolve(input.repoPath);
  const project = loadRepoProject(repoPath);
  const result = await applyCodemod(project, input, {
    repoPath,
    extraTexts: extraTexts(repoPath, project),
    useRepoPrettierConfig: true,
  });
  if (opts.write) {
    for (const c of result.changes) {
      const abs = resolve(repoPath, c.path);
      if (c.after === null) unlinkSync(abs);
      else writeFileSync(abs, c.after);
    }
  }
  return result;
}
