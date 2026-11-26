import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { BRAND } from '../brand.js';

/** `<slug>.config.json` in the working directory (name follows brand.json). */
export const PROJECT_CONFIG_FILE = `${BRAND.slug}.config.json`;

const prob = z.number().min(0).max(1);
const count = z.number().int().nonnegative();

/**
 * Verdict thresholds. Every field has a default, so an empty file (or none) is valid.
 * Unknown keys are rejected so typos don't silently fall back to defaults.
 */
export const projectConfigSchema = z
  .object({
    /** Primary metric by name; unset → first linked metric expected to increase/decrease. */
    primaryMetric: z.string().min(1).optional(),
    /** Best treatment's chance to win on the primary metric needed to SHIP. */
    shipProbability: prob.default(0.95),
    /** Every treatment at or below this → control wins. */
    controlWinsProbability: prob.default(0.05),
    /** SRM chi-squared p-value below this → INVESTIGATE. */
    srmPValue: prob.default(0.001),
    /** Quarantined (multi-variant) identities / enrolled above this → INVESTIGATE. */
    maxQuarantinedShare: prob.default(0.01),
    minIdentitiesPerVariant: count.default(50),
    minConversionsPerVariant: count.default(5),
    /** P(guardrail got worse) at or above this → fail (blocks SHIP). */
    guardrailBreachProbability: prob.default(0.95),
    /** P(guardrail got worse) at or above this → warn. */
    guardrailWarnProbability: prob.default(0.8),
    /** Guardrail with no inference (too little data): false → warn, true → blocks SHIP. */
    requireGuardrailData: z.boolean().default(false),
    /** Winner's CI width (relative lift, 1.0 = 100 points) above this → warn "imprecise". */
    maxCiWidth: z.number().positive().default(1.0),
    /** Shorter runtime → warn only (simulated traffic arrives in minutes). */
    minDays: count.default(7),
    /** Still inconclusive at this age → KEEP_CONTROL. */
    maxDays: count.default(28),
    /** The traffic is simulated (demo): the memo says so. Never changes the verdict. */
    simulatedTraffic: z.boolean().default(false),
    /** The app repo the codemod cleans up (relative to this file's folder); unset → `../<slug>-demo`. */
    targetRepo: z.string().min(1).optional(),
    /** Verify gate: run in the cleanup branch, in order; any failure → no pull request. */
    verify: z
      .object({
        commands: z
          .array(z.string().min(1))
          .min(1)
          .default(['npm run typecheck', 'npm test -- --run', 'npm run build']),
        timeoutSec: z.number().int().positive().default(300),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .refine((c) => c.guardrailWarnProbability <= c.guardrailBreachProbability, {
    message: 'guardrailWarnProbability must be ≤ guardrailBreachProbability',
    path: ['guardrailWarnProbability'],
  })
  .refine((c) => c.minDays <= c.maxDays, {
    message: 'minDays must be ≤ maxDays',
    path: ['minDays'],
  })
  .refine((c) => c.controlWinsProbability < c.shipProbability, {
    message: 'controlWinsProbability must be < shipProbability',
    path: ['controlWinsProbability'],
  });

export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type ProjectConfigInput = z.input<typeof projectConfigSchema>;

export const DEFAULT_PROJECT_CONFIG: ProjectConfig = projectConfigSchema.parse({});

export class ProjectConfigError extends Error {
  constructor(
    readonly file: string,
    readonly issues: string[],
  ) {
    super(`Invalid ${file}:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ProjectConfigError';
  }
}

/** Validates a parsed config object (defaults filled in). Throws ProjectConfigError. */
export function parseProjectConfig(
  raw: unknown,
  file: string = PROJECT_CONFIG_FILE,
): ProjectConfig {
  const parsed = projectConfigSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new ProjectConfigError(
    file,
    parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  );
}

/** Reads `<cwd>/<slug>.config.json`; missing file → defaults. */
export function loadProjectConfig(cwd: string = process.cwd()): {
  config: ProjectConfig;
  path: string | null;
} {
  const path = resolve(cwd, PROJECT_CONFIG_FILE);
  if (!existsSync(path)) return { config: DEFAULT_PROJECT_CONFIG, path: null };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ProjectConfigError(PROJECT_CONFIG_FILE, [`not valid JSON (${(e as Error).message})`]);
  }
  return { config: parseProjectConfig(raw), path };
}

/** Writes the defaults (for `init`). Refuses to overwrite unless `force`. Returns the path. */
export function writeDefaultProjectConfig(
  cwd: string = process.cwd(),
  opts: { force?: boolean } = {},
): { path: string; written: boolean } {
  const path = resolve(cwd, PROJECT_CONFIG_FILE);
  if (existsSync(path) && !opts.force) return { path, written: false };
  writeFileSync(path, `${JSON.stringify(DEFAULT_PROJECT_CONFIG, null, 2)}\n`);
  return { path, written: true };
}
