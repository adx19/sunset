#!/usr/bin/env node
import { Command } from 'commander';
import { BRAND, loadDotEnv } from '@sunset/core';
import { doctorCommand } from './commands/doctor.js';
import { approveCommand, plansCommand } from './commands/approve.js';
import { assessCommand } from './commands/assess.js';
import { cleanCommand, finalizeCommand } from './commands/clean.js';
import { closeCommand } from './commands/close.js';
import { initCommand } from './commands/init.js';
import { listCommand } from './commands/list.js';
import { mcpInstallCommand } from './commands/mcp.js';

loadDotEnv();

const program = new Command()
  .name(BRAND.cli)
  .description(`${BRAND.name}: ${BRAND.tagline}`)
  .showHelpAfterError();

program
  .command('doctor')
  .description('Check env vars, Flagsmith API, keys, experiments access, warehouse and Node')
  .option('--json', 'machine-readable output')
  .action(doctorCommand);

program
  .command('list')
  .description('List experiments with status, primary metric and the leading variant')
  .option('--json', 'machine-readable output')
  .action(listCommand);

program
  .command('assess')
  .description(
    'Deterministic verdict for one experiment (exit 0 SHIP/KEEP_CONTROL, 2 KEEP_RUNNING, 3 INVESTIGATE, 1 error)',
  )
  .argument('<experiment>', 'experiment id, name or flag name')
  .option('--refresh', 'ask Flagsmith to recompute results first (rate-limited; waits up to 90 s)')
  .option('--json', 'verdict + snapshot as JSON (assessmentSchema)')
  .action(assessCommand);

program
  .command('close')
  .description(
    'Assess → memo → plan → you type the winner → ship it in Flagsmith → verify with the SDK (exit 0 shipped, 2/3 verdict not closable, 1 error/declined)',
  )
  .argument('<experiment>', 'experiment id, name or flag name')
  .option('--dry-run', 'stop after the plan and before → after; nothing is changed')
  .option('--offline', 'memo prose from a local Ollama instead of Groq')
  .option('--refresh', 'ask Flagsmith to recompute results first (rate-limited; waits up to 90 s)')
  .option('--json', 'verdict, memo, plan and result as JSON on stdout (prompts go to stderr)')
  .option(
    '--repo <path>',
    'app repo to clean up (default: targetRepo in the config, else the demo)',
  )
  .option('--no-cleanup', 'stop after the Flagsmith part: no codemod, no pull request')
  .action(closeCommand);

program
  .command('approve')
  .description(
    'Execute a proposed plan (e.g. from the MCP server): re-check the verdict → you type the winner → ship → verify → cleanup PR (exit 0 shipped, 1 refused/declined/error)',
  )
  .argument('<planId>', `plan id, e.g. ${BRAND.slug}-7f3a`)
  .option('--offline', 'memo prose from a local Ollama instead of Groq')
  .option('--json', 'plan, drift and result as JSON on stdout (prompts go to stderr)')
  .option(
    '--repo <path>',
    'app repo to clean up (default: targetRepo in the config, else the demo)',
  )
  .option('--no-cleanup', 'stop after the Flagsmith part: no codemod, no pull request')
  .action(approveCommand);

program
  .command('plans')
  .description('List saved close plans with their status (pending, approved, expired, stale)')
  .option('--json', 'machine-readable output')
  .action(plansCommand);

program
  .command('clean')
  .description(
    'Code only, from the approved plan: codemod → typecheck/tests/build → pull request (exit 0 PR opened, 1 gate failed/error)',
  )
  .argument('<experiment>', 'experiment id, name or flag name')
  .option('--plan <id>', 'approved plan to use (default: the latest approved plan)')
  .option(
    '--repo <path>',
    'app repo to clean up (default: targetRepo in the config, else the demo)',
  )
  .option('--dry-run', 'run the codemod in memory and print the report; nothing is changed')
  .action(cleanCommand);

program
  .command('finalize')
  .description(
    'After the cleanup PR is merged: check no code reads the flag, then archive it (exit 0 archived, 2 PR not merged, 1 error)',
  )
  .argument('<experiment>', 'experiment id, name or flag name')
  .option('--plan <id>', 'approved plan to use (default: the latest approved plan)')
  .action(finalizeCommand);

program
  .command('mcp')
  .description('MCP server for AI agents (propose-only)')
  .command('install')
  .description('Print how to register the MCP server in an AI client (changes nothing)')
  .option('--client <name>', 'claude-code, cursor or vscode', 'claude-code')
  .action(mcpInstallCommand);

program
  .command('init')
  .description('Write the config file with default verdict thresholds')
  .option('--force', 'overwrite an existing file')
  .action(initCommand);

await program.parseAsync();
