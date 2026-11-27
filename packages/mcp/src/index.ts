#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { FlagsmithClient, githubToken, loadConfig, loadDotEnv, octokitGitHub } from '@sunset/core';
import { createServer } from './server.js';

export { createServer } from './server.js';
export { DESCRIPTIONS, SERVER_INSTRUCTIONS, TOOL } from './tools.js';

/** packages/mcp/dist/index.js → the repo root (where .env, the config and the plans live). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

async function main(): Promise<void> {
  // The client may start us from any folder: plans, audit and config always live in the repo root,
  // so `approve` in that folder finds what the agent proposed. Env from the client wins over .env.
  process.chdir(REPO_ROOT);
  loadDotEnv(REPO_ROOT);
  let client: FlagsmithClient | null = null;
  const server = createServer({
    cwd: REPO_ROOT,
    client: () => (client ??= FlagsmithClient.fromConfig(loadConfig())),
    github: () => {
      const t = process.env.GITHUB_TOKEN ?? githubToken();
      return t ? octokitGitHub(t) : null;
    },
  });
  await server.connect(new StdioServerTransport());
}

/** True when this file is the process entry, also via an npm bin symlink or a Windows .cmd shim. */
export function isEntry(argv1: string | undefined, self: string): boolean {
  if (!argv1) return false;
  const real = (p: string): string => {
    try {
      return realpathSync(resolve(p));
    } catch {
      return resolve(p);
    }
  };
  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  return norm(real(argv1)) === norm(real(self));
}

if (isEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((e: unknown) => {
    // stdout is the protocol channel: diagnostics go to stderr.
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  });
}
