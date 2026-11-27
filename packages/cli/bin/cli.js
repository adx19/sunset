#!/usr/bin/env node
// Committed launcher: npm links a bin only if its file exists at install time, and dist/ is built later.
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
if (!existsSync(entry)) {
  process.stderr.write('Not built yet: run `npm run build` in the repo root first.\n');
  process.exit(1);
}
process.argv[1] = entry; // the entry checks compare argv[1] with their own path
await import(pathToFileURL(entry).href);
