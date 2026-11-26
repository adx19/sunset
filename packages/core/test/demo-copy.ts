import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND } from '../src/index.js';

/** The demo shop next to this repo, and the tag its integration tests start from. */
export const DEMO = fileURLToPath(new URL(`../../../../${BRAND.slug}-demo`, import.meta.url));
export const REF = 'baseline';

export function hasBaseline(): boolean {
  if (!existsSync(join(DEMO, 'node_modules'))) return false;
  try {
    execFileSync('git', ['rev-parse', '--verify', `${REF}^{commit}`], {
      cwd: DEMO,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

const temps: string[] = [];

/** The demo's tracked files at `ref`, in a temp dir, with node_modules linked (not copied). */
export function checkout(ref: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.slug}-demo-`));
  temps.push(dir);
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', ref], {
    cwd: DEMO,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  for (const f of files) {
    const out = join(dir, f);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(
      out,
      execFileSync('git', ['show', `${ref}:${f}`], { cwd: DEMO, maxBuffer: 64 << 20 }),
    );
  }
  symlinkSync(join(DEMO, 'node_modules'), join(dir, 'node_modules'), 'junction');
  return dir;
}

/** Removes every copy (the node_modules junction first, never the demo's own). */
export function removeCopies(): void {
  for (const dir of temps) {
    const link = join(dir, 'node_modules');
    if (existsSync(link)) unlinkSync(link); // the junction only, never the demo's node_modules
    rmSync(dir, { recursive: true, force: true });
  }
}
