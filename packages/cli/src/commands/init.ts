import pc from 'picocolors';
import { PROJECT_CONFIG_FILE, writeDefaultProjectConfig } from '@sunset/core';

/** Writes `<slug>.config.json` with the default verdict thresholds. */
export function initCommand(opts: { force?: boolean }): void {
  const { path, written } = writeDefaultProjectConfig(process.cwd(), { force: opts.force });
  if (written) console.log(`${pc.green('✓')} wrote ${path}`);
  else {
    console.log(
      `${pc.yellow('–')} ${PROJECT_CONFIG_FILE} already exists (use --force to overwrite)`,
    );
    process.exitCode = 1;
  }
}
