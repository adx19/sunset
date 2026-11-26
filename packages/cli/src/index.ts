#!/usr/bin/env node
import { Command } from 'commander';
import { BRAND, loadDotEnv } from '@sunset/core';
import { doctorCommand } from './commands/doctor.js';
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

await program.parseAsync();
