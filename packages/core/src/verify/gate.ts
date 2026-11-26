import { spawn, spawnSync } from 'node:child_process';

/**
 * Verify gate: the repo's own checks (typecheck, tests, build) on the cleanup branch. A pull request
 * is opened only when every command passes. Commands run in order; the first failure stops the gate.
 */

export interface GateStep {
  command: string;
  /** `typecheck` for `npm run typecheck`, `test` for `npm test -- --run`. */
  label: string;
  status: 'passed' | 'failed' | 'timeout' | 'skipped';
  durationMs: number;
  exitCode: number | null;
  /** Last lines of stdout + stderr (failures only). */
  tail: string[];
}

export interface GateResult {
  ok: boolean;
  steps: GateStep[];
  durationMs: number;
}

export interface GateOptions {
  commands: string[];
  timeoutSec: number;
  /** Called when each step finishes. */
  onStep?: (step: GateStep) => void;
  tailLines?: number;
}

export function commandLabel(command: string): string {
  const run = /^(?:npm|pnpm|yarn)\s+run\s+([\w:.-]+)/.exec(command);
  if (run) return run[1]!;
  const short = /^(?:npm|pnpm|yarn)\s+(test|build|lint)\b/.exec(command);
  if (short) return short[1]!;
  return command;
}

/** "typecheck ✓ 3.1s" / "test ✗ 2.0s" / "build – skipped". */
export function formatStep(s: GateStep): string {
  const secs = `${(s.durationMs / 1000).toFixed(1)}s`;
  if (s.status === 'passed') return `${s.label} ✓ ${secs}`;
  if (s.status === 'failed') return `${s.label} ✗ ${secs} (exit ${s.exitCode ?? '?'})`;
  if (s.status === 'timeout') return `${s.label} ✗ timed out after ${secs}`;
  return `${s.label} – skipped`;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

function runOne(
  command: string,
  cwd: string,
  timeoutMs: number,
  tailLines: number,
): Promise<Omit<GateStep, 'label' | 'command'>> {
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const keep = (b: Buffer) => {
      output += b.toString('utf8');
      if (output.length > 200_000) output = output.slice(-100_000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const finish = (code: number | null, error?: Error) => {
      clearTimeout(timer);
      const status = timedOut ? 'timeout' : code === 0 && !error ? 'passed' : 'failed';
      const lines = (error ? `${output}\n${error.message}` : output)
        .replace(ANSI, '')
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean);
      done({
        status,
        durationMs: Date.now() - started,
        exitCode: code,
        tail: status === 'passed' ? [] : lines.slice(-tailLines),
      });
    };
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
  });
}

export async function runVerifyGate(repoPath: string, opts: GateOptions): Promise<GateResult> {
  const started = Date.now();
  const steps: GateStep[] = [];
  let failed = false;
  for (const command of opts.commands) {
    const label = commandLabel(command);
    const step: GateStep = failed
      ? { command, label, status: 'skipped', durationMs: 0, exitCode: null, tail: [] }
      : {
          command,
          label,
          ...(await runOne(command, repoPath, opts.timeoutSec * 1000, opts.tailLines ?? 30)),
        };
    if (step.status === 'failed' || step.status === 'timeout') failed = true;
    steps.push(step);
    opts.onStep?.(step);
  }
  return { ok: !failed, steps, durationMs: Date.now() - started };
}
