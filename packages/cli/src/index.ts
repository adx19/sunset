#!/usr/bin/env node
import { Command } from 'commander';
import { BRAND, loadDotEnv } from '@sunset/core';
import { doctorCommand } from './commands/doctor.js';
import { assessCommand } from './commands/assess.js';
import { closeCommand } from './commands/close.js';
import { initCommand } from './commands/init.js';
import { listCommand } from './commands/list.js';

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
  .action(closeCommand);

program
  .command('init')
  .description('Write the config file with default verdict thresholds')
  .option('--force', 'overwrite an existing file')
  .action(initCommand);

await program.parseAsync();
