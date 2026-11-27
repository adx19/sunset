import { posix, win32 } from 'node:path';
import { BRAND } from '../brand.js';

export const MCP_CLIENTS = ['claude-code', 'cursor', 'vscode'] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

export interface McpInstallInput {
  /** Absolute path of the repo root (where packages/mcp/dist/index.js lives). */
  repoRoot: string;
  client: McpClient;
  /** Defaults to process.platform; decides path flavour and shell quoting. */
  platform?: NodeJS.Platform;
}

export interface McpInstall {
  serverPath: string;
  /** Shell command to register the server (Claude Code only). */
  command: string | null;
  /** Config file the snippet belongs in, relative to the project that uses it. */
  configFile: string;
  /** JSON snippet for that file. */
  snippet: string;
}

/** Quotes for PowerShell/cmd (double quotes) or POSIX shells (single quotes) only when needed. */
export function shellQuote(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w@%+=:,./\\-]+$/.test(arg)) return arg;
  if (platform === 'win32') return `"${arg.replace(/"/g, '""')}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * What to paste to register the propose-only MCP server. Only prints: never edits a client config.
 * The server loads .env from the repo root itself, so no secrets go into the client config.
 */
export function mcpInstall(input: McpInstallInput): McpInstall {
  const platform = input.platform ?? process.platform;
  const path = platform === 'win32' ? win32 : posix;
  const serverPath = path.join(path.resolve(input.repoRoot), 'packages', 'mcp', 'dist', 'index.js');
  const entry = { command: 'node', args: [serverPath] };
  const name = BRAND.slug;

  if (input.client === 'vscode') {
    return {
      serverPath,
      command: null,
      configFile: '.vscode/mcp.json',
      snippet: JSON.stringify({ servers: { [name]: { type: 'stdio', ...entry } } }, null, 2),
    };
  }
  return {
    serverPath,
    command:
      input.client === 'claude-code'
        ? `claude mcp add ${name} -- node ${shellQuote(serverPath, platform)}`
        : null,
    configFile: input.client === 'cursor' ? '.cursor/mcp.json' : '.mcp.json',
    snippet: JSON.stringify({ mcpServers: { [name]: entry } }, null, 2),
  };
}
