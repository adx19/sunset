import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { BRAND } from '../brand.js';
import { readAuditLog, type AuditEntry } from '../audit/audit.js';
import type { CodemodInput } from '../codemod/types.js';
import { PLAN_DIR, closePlanSchema, type ClosePlan } from '../plan/plan.js';

/**
 * Where the cleanup gets its winner: the approved close plan, never a new assessment (after a
 * close the experiment's allocations are 100/0/0, so re-assessing gives a false INVESTIGATE).
 */

export class CleanupError extends Error {
  override name = 'CleanupError';
}

export interface ApprovedPlan {
  plan: ClosePlan;
  approvedAt: string;
  approvedBy: string;
  /** Last successful Flagsmith write (update-flag), else null (approved but not shipped). */
  shippedAt: string | null;
  /** `verify` audit detail (counts), if verification ran. */
  verify: { total: number; passed: number; random: number; known: number } | null;
  /** Memo file named in the approval (relative to cwd), if it still exists. */
  memoPath: string | null;
  /** Every audit entry of this plan, in order. */
  audit: AuditEntry[];
}

function readPlans(cwd: string): ClosePlan[] {
  const dir = resolve(cwd, PLAN_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      const parsed = closePlanSchema.safeParse(JSON.parse(readFileSync(join(dir, f), 'utf8')));
      return parsed.success ? [parsed.data] : [];
    });
}

function approved(plan: ClosePlan, entries: AuditEntry[], cwd: string): ApprovedPlan | null {
  const mine = entries.filter((e) => e.planId === plan.id);
  const approve = mine.filter((e) => e.action === 'approve').at(-1);
  if (!approve) return null;
  const shipped = mine.filter((e) => e.action === 'update-flag' && e.responseStatus === 200).at(-1);
  const v = mine.filter((e) => e.action === 'verify').at(-1)?.detail as
    { total?: number; passed?: number; random?: number; known?: number } | undefined;
  const memo = typeof approve.detail?.memo === 'string' ? approve.detail.memo : null;
  const memoPath = memo && existsSync(resolve(cwd, memo)) ? memo : null;
  return {
    plan,
    approvedAt: approve.ts,
    approvedBy: approve.actor,
    shippedAt: shipped?.ts ?? null,
    verify:
      v && typeof v.total === 'number'
        ? { total: v.total, passed: v.passed ?? 0, random: v.random ?? 0, known: v.known ?? 0 }
        : null,
    memoPath,
    audit: mine,
  };
}

/**
 * The latest approved plan for the experiment (or `planId`). Approved = it has an `approve` entry in
 * the audit log. null when there is none; an explicit `planId` that isn't approved is an error.
 */
export function findApprovedPlan(
  experimentId: number,
  opts: { cwd?: string; planId?: string } = {},
): ApprovedPlan | null {
  const cwd = opts.cwd ?? process.cwd();
  const entries = readAuditLog(cwd);
  const plans = readPlans(cwd).filter((p) => p.experimentId === experimentId);
  if (opts.planId) {
    const plan = readPlans(cwd).find((p) => p.id === opts.planId);
    if (!plan) throw new CleanupError(`no plan ${opts.planId} in ${PLAN_DIR}`);
    if (plan.experimentId !== experimentId)
      throw new CleanupError(
        `plan ${plan.id} is for experiment #${plan.experimentId}, not #${experimentId}`,
      );
    const a = approved(plan, entries, cwd);
    if (!a)
      throw new CleanupError(
        `plan ${plan.id} was never approved (no approve entry in the audit log)`,
      );
    return a;
  }
  const all = plans
    .map((p) => approved(p, entries, cwd))
    .filter((a): a is ApprovedPlan => a !== null)
    .sort((a, b) => a.approvedAt.localeCompare(b.approvedAt));
  return all.at(-1) ?? null;
}

/** Codemod input from the plan: values compared in code, keys used by variant maps, slugs for comments. */
export function codemodInputFromPlan(plan: ClosePlan, repoPath: string): CodemodInput {
  const variants = [plan.winner, ...plan.losers];
  for (const v of variants)
    if (typeof v.value !== 'string')
      throw new CleanupError(
        `variant ${v.key} of ${plan.flag.name} has a ${v.value === null ? 'null' : typeof v.value} value; the codemod only resolves string values`,
      );
  return {
    repoPath,
    flagKey: plan.flag.name,
    winnerValue: plan.winner.value as string,
    loserValues: plan.losers.map((l) => l.value as string),
    keyToValue: Object.fromEntries(variants.map((v) => [v.key, v.value as string])),
    keyToName: Object.fromEntries(variants.map((v) => [v.key, v.slug])),
  };
}

// ── cleanup record: what the cleanup did, so assess / finalize can report on it ──

export const CLEANUP_DIR = join(`.${BRAND.slug}`, 'cleanups');

export const cleanupRecordSchema = z.object({
  planId: z.string(),
  experimentId: z.number(),
  flag: z.object({ id: z.number(), name: z.string() }),
  winner: z.string(),
  repo: z.object({ path: z.string(), owner: z.string(), name: z.string() }),
  branch: z.string(),
  base: z.string(),
  commit: z.string().nullable(),
  status: z.enum(['pr-open', 'gate-failed', 'merged', 'archived']),
  pr: z.object({ number: z.number(), url: z.string() }).nullable(),
  createdAt: z.string(),
  machineMs: z.number(),
  mergedAt: z.string().nullable().default(null),
  archivedAt: z.string().nullable().default(null),
});
export type CleanupRecord = z.infer<typeof cleanupRecordSchema>;

export function saveCleanupRecord(r: CleanupRecord, cwd: string = process.cwd()): string {
  const dir = resolve(cwd, CLEANUP_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${r.planId}.json`);
  writeFileSync(path, `${JSON.stringify(r, null, 2)}\n`);
  return path;
}

export function loadCleanupRecord(
  planId: string,
  cwd: string = process.cwd(),
): CleanupRecord | null {
  const path = resolve(cwd, CLEANUP_DIR, `${planId}.json`);
  if (!existsSync(path)) return null;
  return cleanupRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}
