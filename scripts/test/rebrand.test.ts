import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rebrand } from '../rebrand.js';

const repo = resolve(import.meta.dirname, '../..');
const COPY = ['brand.json', 'package.json', 'README.md', '.gitignore', 'packages'];

let dir: string;
function copyRepo(): string {
  dir = mkdtempSync(join(tmpdir(), 'rebrand-'));
  for (const item of COPY) {
    cpSync(join(repo, item), join(dir, item), {
      recursive: true,
      filter: (src) => !/node_modules|[\\/]dist([\\/]|$)/.test(src),
    });
  }
  return dir;
}
const read = (file: string): string => readFileSync(join(dir, file), 'utf8');

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('rebrand', () => {
  it('is a no-op on the committed repo', () => {
    expect(rebrand(copyRepo())).toEqual([]);
  });

  it('applies a new brand everywhere, then a second run changes nothing', () => {
    copyRepo();
    const brand = { name: 'Dusk', slug: 'dusk', cli: 'dusk', tagline: 'Humans ship.' };
    writeFileSync(join(dir, 'brand.json'), JSON.stringify(brand));

    const changed = rebrand(dir);
    expect(changed).toEqual(
      expect.arrayContaining([
        'package.json',
        'packages/core/package.json',
        'packages/cli/package.json',
        'packages/cli/src/index.ts',
        'packages/core/src/brand.ts',
        'README.md',
        '.gitignore',
      ]),
    );
    expect(JSON.parse(read('packages/cli/package.json'))).toMatchObject({
      name: '@dusk/cli',
      bin: { dusk: './dist/index.js' },
      dependencies: { '@dusk/core': '0.1.0' },
    });
    expect(JSON.parse(read('packages/mcp/package.json'))).toMatchObject({
      name: '@dusk/mcp',
      bin: { 'dusk-mcp': './dist/index.js' },
    });
    expect(read('packages/cli/src/index.ts')).toContain("from '@dusk/core'");
    expect(read('packages/core/src/brand.ts')).toContain("name: 'Dusk'");
    expect(read('README.md')).toContain('# Dusk\n\n> Humans ship.');
    expect(read('.gitignore')).toMatch(/^\.dusk\/$/m);

    expect(rebrand(dir)).toEqual([]);
  });

  it('rejects an invalid slug', () => {
    copyRepo();
    writeFileSync(
      join(dir, 'brand.json'),
      JSON.stringify({ name: 'X', slug: 'Bad Slug', cli: 'x', tagline: 't' }),
    );
    expect(() => rebrand(dir)).toThrow(/slug/);
  });
});
