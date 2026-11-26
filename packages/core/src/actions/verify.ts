import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Flagsmith } from '@flagsmith/nodejs';
import { BRAND } from '../brand.js';
import type { VariantValue } from '../flagsmith/schemas.js';
import { VERIFY_KNOWN_MAX, VERIFY_RANDOM } from '../plan/steps.js';

/** Evaluates one flag for one identity, like an app would (server-side SDK key). Tests inject fakes. */
export interface FlagEvaluator {
  /** `transient`: evaluate without storing the identity (used for the random ones). */
  value(identity: string, transient: boolean): Promise<VariantValue | undefined>;
  close(): Promise<void>;
}

/** Remote evaluation through the Flagsmith Node SDK with the server key. */
export function sdkEvaluator(o: {
  serverKey: string;
  apiUrl: string;
  feature: string;
}): FlagEvaluator {
  const sdk = new Flagsmith({ environmentKey: o.serverKey, apiUrl: o.apiUrl });
  return {
    async value(identity, transient) {
      const flags = await sdk.getIdentityFlags(identity, undefined, transient);
      return flags.getFeatureValue(o.feature) as VariantValue | undefined;
    },
    close: () => sdk.close(),
  };
}

export interface VerifyIdentity {
  id: string;
  /** random = new transient identity; known = one the traffic simulator enrolled. */
  kind: 'random' | 'known';
}

export interface VerifyResult {
  expected: VariantValue;
  total: number;
  passed: number;
  random: number;
  known: number;
  mismatches: { identity: string; kind: VerifyIdentity['kind']; got: VariantValue | undefined }[];
  errors: { identity: string; kind: VerifyIdentity['kind']; error: string }[];
  ok: boolean;
}

/** Identity ids from the simulator's `.identities.json` (`{identities: string[]}`); [] if absent. */
export function readKnownIdentities(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as { identities?: unknown };
    return Array.isArray(data.identities)
      ? data.identities.filter((x): x is string => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}

/** 50 fresh random ids + up to 50 known ones (random sample without replacement). */
export function pickVerifyIdentities(
  known: string[],
  opts: { random?: () => number; tag?: string } = {},
): VerifyIdentity[] {
  const rand = opts.random ?? Math.random;
  const tag = opts.tag ?? randomBytes(3).toString('hex');
  const pool = [...known];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  const randomIds = Array.from({ length: VERIFY_RANDOM }, (_, i) => ({
    id: `${BRAND.slug}-verify-${tag}-${String(i).padStart(2, '0')}-${Math.floor(rand() * 1e9).toString(36)}`,
    kind: 'random' as const,
  }));
  return [
    ...randomIds,
    ...pool.slice(0, VERIFY_KNOWN_MAX).map((id) => ({ id, kind: 'known' as const })),
  ];
}

const same = (a: VariantValue | undefined, b: VariantValue) =>
  a !== undefined && a !== null && b !== null && String(a) === String(b);

/** Evaluates every identity (10 at a time). ok only if all of them get `expected`. */
export async function verifyFlag(
  evaluator: FlagEvaluator,
  identities: VerifyIdentity[],
  expected: VariantValue,
): Promise<VerifyResult> {
  const r: VerifyResult = {
    expected,
    total: identities.length,
    passed: 0,
    random: identities.filter((x) => x.kind === 'random').length,
    known: identities.filter((x) => x.kind === 'known').length,
    mismatches: [],
    errors: [],
    ok: false,
  };
  let next = 0;
  const worker = async () => {
    while (next < identities.length) {
      const it = identities[next++]!;
      try {
        const got = await evaluator.value(it.id, it.kind === 'random');
        if (same(got, expected)) r.passed++;
        else r.mismatches.push({ identity: it.id, kind: it.kind, got });
      } catch (e) {
        r.errors.push({ identity: it.id, kind: it.kind, error: (e as Error).message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(10, identities.length) }, worker));
  r.ok = r.total > 0 && r.passed === r.total;
  return r;
}
