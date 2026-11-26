import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commandLabel, formatStep, runVerifyGate, type GateStep } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'gate-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const node = (code: string) => `node -e "${code}"`;

describe('verify gate', () => {
  it('labels npm commands', () => {
    expect(commandLabel('npm run typecheck')).toBe('typecheck');
    expect(commandLabel('npm test -- --run')).toBe('test');
    expect(commandLabel('npm run build')).toBe('build');
    expect(commandLabel('make check')).toBe('make check');
  });

  it('passes when every command exits 0', async () => {
    const seen: string[] = [];
    const r = await runVerifyGate(dir, {
      commands: [node('process.exit(0)'), node("console.log('ok')")],
      timeoutSec: 30,
      onStep: (s) => seen.push(s.status),
    });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(['passed', 'passed']);
    expect(r.steps.every((s) => s.tail.length === 0)).toBe(true);
  });

  it('stops at the first failure, keeps its output tail and skips the rest', async () => {
    const r = await runVerifyGate(dir, {
      commands: [
        node('process.exit(0)'),
        node("console.log('line 1'); console.error('expected 2 to be 3'); process.exit(1)"),
        node('process.exit(0)'),
      ],
      timeoutSec: 30,
    });
    expect(r.ok).toBe(false);
    expect(r.steps.map((s) => s.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(r.steps[1]!.exitCode).toBe(1);
    expect(r.steps[1]!.tail).toEqual(['line 1', 'expected 2 to be 3']);
  });

  it('kills a command that runs past the timeout', async () => {
    const r = await runVerifyGate(dir, {
      commands: [node('setTimeout(() => {}, 60000)')],
      timeoutSec: 1,
    });
    expect(r.ok).toBe(false);
    expect(r.steps[0]!.status).toBe('timeout');
    expect(r.durationMs).toBeLessThan(15_000);
  }, 20_000);

  it('formats compact lines', () => {
    const s = (status: GateStep['status'], durationMs: number): GateStep => ({
      command: 'npm run typecheck',
      label: 'typecheck',
      status,
      durationMs,
      exitCode: status === 'failed' ? 2 : 0,
      tail: [],
    });
    expect(formatStep(s('passed', 3100))).toBe('typecheck ✓ 3.1s');
    expect(formatStep(s('failed', 2000))).toBe('typecheck ✗ 2.0s (exit 2)');
    expect(formatStep(s('skipped', 0))).toBe('typecheck – skipped');
  });
});
