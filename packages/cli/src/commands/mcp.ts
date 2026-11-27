import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { BRAND, cliRun, MCP_CLIENTS, mcpInstall, type McpClient } from '@sunset/core';

/** packages/cli/dist/commands/mcp.js → the repo root. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** Prints how to register the MCP server; changes nothing. */
export function mcpInstallCommand(opts: { client: string }): void {
  if (!(MCP_CLIENTS as readonly string[]).includes(opts.client)) {
    console.error(`${pc.red('✗')} unknown client "${opts.client}" (use ${MCP_CLIENTS.join(', ')})`);
    process.exitCode = 1;
    return;
  }
  const client = opts.client as McpClient;
  const out = mcpInstall({ repoRoot: REPO_ROOT, client });
  if (!existsSync(out.serverPath))
    console.log(
      `${pc.yellow('!')} ${out.serverPath} not found: run ${pc.bold('npm run build')} first\n`,
    );

  if (out.command) {
    console.log(
      `Register ${BRAND.name} in Claude Code (run in the project folder you'll use it from):\n`,
    );
    console.log(`  ${pc.bold(out.command)}\n`);
    console.log(pc.dim('Add --scope user to make it available in every folder.\n'));
    console.log(
      `Or put this in ${out.configFile} (Cursor: same in .cursor/mcp.json; VS Code: --client vscode):\n`,
    );
  } else {
    console.log(`Add this to ${out.configFile} in your project:\n`);
  }
  console.log(out.snippet + '\n');
  console.log(
    pc.dim(
      `The server reads ${resolve(REPO_ROOT, '.env')} itself (env vars set by the client win), so no keys go here.\n` +
        `Its tools only read and propose. To ship, a human runs \`${cliRun('approve <planId>')}\` in ${REPO_ROOT}.`,
    ),
  );
}
