import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { BRAND } from '../brand.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import { flagStateSchema, type FlagState } from '../flagsmith/schemas.js';
import type { ExperimentSnapshot } from '../snapshot/snapshot.js';
import { verdictSchema, type Verdict } from '../verdict/verdict.js';
import { PlanError, closeSteps, flagBody, planStepSchema, type PlanPaths } from './steps.js';

/** A plan expires 30 min after it's made: the gate refuses a stale one. */
export const PLAN_TTL_MS = 30 * 60 * 1000;
export const PLAN_DIR = join(`.${BRAND.slug}`, 'plans');

const value = z.union([z.string(), z.number(), z.boolean()]).nullable();
const planVariant = z.object({
  key: z.string(),
  value,
  /** Multivariate option id; null for control. */
  optionId: z.number().nullable(),
  /** `buy_now (Variant_1)` style. */
  display: z.string(),
  slug: z.string(),
});

/** What `close` will do (Phase 3) and what MCP proposes / `approve` re-checks (Phase 5). */
export const closePlanSchema = z.object({
  id: z.string(),
  experimentId: z.number(),
  experimentName: z.string(),
  flag: z.object({ id: z.number(), name: z.string() }),
  /** Includes `snapshotHash` (full sha256): approval is refused if it changed. */
  verdict: verdictSchema,
  winner: planVariant,
  losers: z.array(planVariant),
  steps: z.array(planStepSchema),
  /** Flag state now (GET `__future__/…/features/{id}/`). */
  before: flagStateSchema,
  /** Predicted flag state once the Flagsmith steps ran. */
  after: flagStateSchema,
  /** The experiment's segment override in `before` (matched by its weights); null if not found. */
  experimentSegmentId: z.number().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  /** Set by `approve` once a human typed the winner (also in the audit log). */
  approval: z.object({ by: z.string(), at: z.string() }).nullable().default(null),
});
export type ClosePlan = z.infer<typeof closePlanSchema>;
export type PlanVariant = z.infer<typeof planVariant>;

/** `sunset-7f3a` (brand slug + 4 hex). */
export const newPlanId = (): string => `${BRAND.slug}-${randomBytes(2).toString('hex')}`;

/**
 * The segment override that carries the experiment's split: its weights equal the planned
 * allocations of every treatment. Exactly one match, else null (then it's left alone in `after`).
 */
export function experimentOverride(state: FlagState, s: ExperimentSnapshot): number | null {
  const treatments = s.variants.filter((v) => !v.isControl && v.optionId !== null);
  if (!treatments.length || treatments.some((t) => t.allocation === null)) return null;
  const matches = state.segment_overrides.filter((o) =>
    treatments.every((t) => o.variants.find((x) => x.id === t.optionId)?.weight === t.allocation),
  );
  return matches.length === 1 ? matches[0]!.segment.id : null;
}

/** Applies the plan's writes to `before`: environment default → winner; experiment override → winner. */
export function predictAfter(
  before: FlagState,
  s: ExperimentSnapshot,
  winnerKey: string,
  segmentId: number | null,
): FlagState {
  const winner = s.variants.find((v) => v.key === winnerKey)!;
  const variants = flagBody(s, winner).environment_default.variants;
  return {
    ...before,
    environment_default: { ...before.environment_default, enabled: true, variants },
    segment_overrides: before.segment_overrides.map((o) =>
      o.segment.id === segmentId ? { ...o, enabled: true, variants } : o,
    ),
  };
}

export interface BuildPlanInput {
  snapshot: ExperimentSnapshot;
  verdict: Verdict;
  before: FlagState;
  paths: PlanPaths;
  now?: Date;
  id?: string;
}

/** Pure. Only SHIP / KEEP_CONTROL get a plan; anything else → PlanError (close is memo only). */
export function buildClosePlan(input: BuildPlanInput): ClosePlan {
  const { snapshot: s, verdict: v, before } = input;
  if (v.kind !== 'SHIP' && v.kind !== 'KEEP_CONTROL')
    throw new PlanError(`no close plan for ${v.kind}: only SHIP or KEEP_CONTROL can be closed`);
  const steps = closeSteps(s, v, input.paths);
  const ref = (key: string): PlanVariant => {
    const x = s.variants.find((y) => y.key === key);
    if (!x) throw new PlanError(`variant ${key} is not in the snapshot`);
    return { key: x.key, value: x.value, optionId: x.optionId, display: x.display, slug: x.slug };
  };
  const winner = ref(v.winner!.key);
  const segmentId = experimentOverride(before, s);
  const now = input.now ?? new Date();
  return closePlanSchema.parse({
    id: input.id ?? newPlanId(),
    experimentId: s.experiment.id,
    experimentName: s.experiment.name,
    flag: { id: s.experiment.featureId, name: s.experiment.featureName },
    verdict: v,
    winner,
    losers: v.losers.map((l) => ref(l.key)),
    steps,
    before,
    after: predictAfter(before, s, winner.key, segmentId),
    experimentSegmentId: segmentId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PLAN_TTL_MS).toISOString(),
  });
}

/** Absolute paths of the write endpoints for this client's environment. */
export function planPaths(
  client: FlagsmithClient,
  experimentId: number,
  featureId: number,
): PlanPaths {
  const exp = `${client.env}/experiments/${experimentId}`;
  return {
    rollout: client.pathname(`${exp}/rollout/`),
    complete: client.pathname(`${exp}/complete/`),
    flag: client.pathname(client.futurePath(featureId)),
  };
}

/** Reads the current flag state (read-only) and builds the plan. */
export async function createClosePlan(
  client: FlagsmithClient,
  snapshot: ExperimentSnapshot,
  verdict: Verdict,
  opts: { now?: Date; id?: string } = {},
): Promise<ClosePlan> {
  const before = await client.getFlagState(snapshot.experiment.featureId);
  return buildClosePlan({
    snapshot,
    verdict,
    before,
    paths: planPaths(client, snapshot.experiment.id, snapshot.experiment.featureId),
    ...opts,
  });
}

/** `.<slug>/plans/<id>.json`. Returns the path. */
export function savePlan(plan: ClosePlan, cwd: string = process.cwd()): string {
  const dir = resolve(cwd, PLAN_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${plan.id}.json`);
  writeFileSync(path, `${JSON.stringify(plan, null, 2)}\n`);
  return path;
}

/** Plan ids are `<slug>-<4 hex>`: anything else never reaches the file system. */
export const PLAN_ID_RE = new RegExp(`^${BRAND.slug}-[0-9a-f]{4}$`);

/** The saved plan, or a PlanError (bad id / not found / unreadable). */
export function loadPlan(id: string, cwd: string = process.cwd()): ClosePlan {
  if (!PLAN_ID_RE.test(id))
    throw new PlanError(`"${id}" is not a plan id (expected ${BRAND.slug}-xxxx, 4 hex digits)`);
  const path = resolve(cwd, PLAN_DIR, `${id}.json`);
  if (!existsSync(path)) throw new PlanError(`no plan ${id} in ${PLAN_DIR}`);
  const parsed = closePlanSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new PlanError(`plan ${id} is not a valid plan file`);
  return parsed.data;
}

/** Every readable plan in `.<slug>/plans/`, oldest first. */
export function readPlans(cwd: string = process.cwd()): ClosePlan[] {
  const dir = resolve(cwd, PLAN_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      try {
        const parsed = closePlanSchema.safeParse(JSON.parse(readFileSync(join(dir, f), 'utf8')));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const isExpired = (plan: ClosePlan, now: Date = new Date()): boolean =>
  now.getTime() > Date.parse(plan.expiresAt);
