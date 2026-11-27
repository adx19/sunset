import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BRAND } from '@sunset/core';
import {
  DESCRIPTIONS,
  INPUT,
  SERVER_INSTRUCTIONS,
  TOOL,
  handlers,
  type ToolDeps,
} from './tools.js';

/** Read-only hints: none of the tools changes Flagsmith or code (propose saves a local plan file). */
const READS = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

/** The propose-only server: four tools, no write tool (see the comment at the top of tools.ts). */
export function createServer(deps: ToolDeps, version = '0.1.0'): McpServer {
  const server = new McpServer(
    { name: BRAND.slug, version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const h = handlers(deps);
  server.registerTool(
    TOOL.list,
    {
      title: 'List experiments',
      description: DESCRIPTIONS.list,
      inputSchema: INPUT.list,
      annotations: READS,
    },
    (args) => h.list(args),
  );
  server.registerTool(
    TOOL.assess,
    {
      title: 'Assess an experiment',
      description: DESCRIPTIONS.assess,
      inputSchema: INPUT.assess,
      annotations: READS,
    },
    (args) => h.assess(args),
  );
  server.registerTool(
    TOOL.propose,
    {
      title: 'Propose closing an experiment (a human approves)',
      description: DESCRIPTIONS.propose,
      inputSchema: INPUT.propose,
      // Saves a local plan file, so not strictly read-only; never changes Flagsmith or code.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args) => h.propose(args),
  );
  server.registerTool(
    TOOL.getPlan,
    {
      title: 'Get a close plan and its status',
      description: DESCRIPTIONS.getPlan,
      inputSchema: INPUT.getPlan,
      annotations: READS,
    },
    (args) => h.getPlan(args),
  );
  return server;
}
