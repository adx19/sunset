import { describe, expect, it } from 'vitest';
import { BRAND, mcpInstall, shellQuote } from '../src/index.js';

describe('mcp install', () => {
  it('prints a Windows path with backslashes, quoted when it has spaces', () => {
    const out = mcpInstall({
      repoRoot: 'C:\\Users\\Jane Doe\\code\\sunset',
      client: 'claude-code',
      platform: 'win32',
    });
    expect(out.serverPath).toBe('C:\\Users\\Jane Doe\\code\\sunset\\packages\\mcp\\dist\\index.js');
    expect(out.command).toBe(
      `claude mcp add ${BRAND.slug} -- node "C:\\Users\\Jane Doe\\code\\sunset\\packages\\mcp\\dist\\index.js"`,
    );
    // JSON escapes the backslashes; parsing gives the real path back.
    expect(JSON.parse(out.snippet)).toEqual({
      mcpServers: { [BRAND.slug]: { command: 'node', args: [out.serverPath] } },
    });
    expect(out.configFile).toBe('.mcp.json');
  });

  it('leaves a plain Windows path unquoted and normalises forward slashes', () => {
    const out = mcpInstall({
      repoRoot: 'C:/repo/sunset',
      client: 'claude-code',
      platform: 'win32',
    });
    expect(out.command).toBe(
      `claude mcp add ${BRAND.slug} -- node C:\\repo\\sunset\\packages\\mcp\\dist\\index.js`,
    );
  });

  it('uses POSIX paths and single quotes elsewhere', () => {
    const out = mcpInstall({
      repoRoot: "/home/o'neil/sun set",
      client: 'claude-code',
      platform: 'linux',
    });
    expect(out.command).toBe(
      `claude mcp add ${BRAND.slug} -- node '/home/o'\\''neil/sun set/packages/mcp/dist/index.js'`,
    );
  });

  it('gives Cursor and VS Code their own file and shape, no command', () => {
    const cursor = mcpInstall({ repoRoot: '/r', client: 'cursor', platform: 'linux' });
    expect(cursor).toMatchObject({ command: null, configFile: '.cursor/mcp.json' });
    const vscode = mcpInstall({ repoRoot: '/r', client: 'vscode', platform: 'linux' });
    expect(vscode.configFile).toBe('.vscode/mcp.json');
    expect(JSON.parse(vscode.snippet)).toEqual({
      servers: {
        [BRAND.slug]: { type: 'stdio', command: 'node', args: ['/r/packages/mcp/dist/index.js'] },
      },
    });
  });

  it('never puts secrets in the client config', () => {
    const out = mcpInstall({ repoRoot: '/r', client: 'claude-code', platform: 'linux' });
    expect(out.snippet).not.toMatch(/env|KEY|TOKEN/);
  });

  it('quotes double quotes for Windows shells', () => {
    expect(shellQuote('a "b"', 'win32')).toBe('"a ""b"""');
  });
});
