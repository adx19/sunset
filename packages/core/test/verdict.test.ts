import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assess,
  assessmentSchema,
  CHECKS,
  controlWins,
  DEFAULT_PROJECT_CONFIG as C,
  duration,
  experimentSchema,
  exposuresResponseSchema,
  guardrails,
  isConsistent,
  lowerIsBetter,
  mapSnapshot,
  metricListSchema,
  parseProjectConfig,
  precision,
  primaryWinner,
  quarantine,
  resultsAvailable,
  resultsResponseSchema,
  sampleSize,
  snapshotHash,
  srm,
  SRM_LABEL,
  type ExperimentSnapshot,
  type RawExperimentData,
  type VerdictCheckId,
} from '../src/index.js';
import { GUARDRAIL, inf, makeSnapshot, PRIMARY } from './make-snapshot.js';

const dir = join(import.meta.dirname, 'fixtures');
const load = (s: string, f: string): unknown =>
  JSON.parse(readFileSync(join(dir, s, `${f}.json`), 'utf8'));
const raw = (s: string): RawExperimentData => ({
  experiment: experimentSchema.parse(load(s, 'experiment')),
  results: resultsResponseSchema.parse(load(s, 'results')),
  exposures: exposuresResponseSchema.parse(load(s, 'exposures')),
  metrics: metricListSchema.parse(load(s, 'metrics')).results,
});
const now = new Date('2026-11-26T08:00:00Z');
const check = (s: ExperimentSnapshot, id: VerdictCheckId) =>
  assess(s, C).checks.find((k) => k.id === id)!;

describe('recorded fixtures', () => {
  it('clean → SHIP buy_now (Variant_1), refund guardrail unverified, imprecise, short runtime', () => {
    const v = assess(mapSnapshot(raw('clean'), { now }), C);
    expect(v.kind).toBe('SHIP');
    expect(v.rule).toBe(3);
    expect(v.winner).toEqual({ key: 'Variant_1', value: 'Buy now - free shipping' });
    expect(v.losers.map((l) => l.key)).toEqual(['control', 'Variant_2']);
    expect(v.primaryMetric).toEqual({ name: 'purchase', rule: 'first-goal' });
    expect(v.headline).toBe(
      'buy_now beats control on purchase: +73.1% lift, 98.5% chance to win, ' +
        'guardrail refund_request unverified (not enough data), ' +
        'estimate is imprecise (95% CI [+7.1%, +139.2%]), short runtime (0 of 7 days)',
    );
    const st = Object.fromEntries(v.checks.map((k) => [k.id, k.status]));
    expect(st).toEqual({
      'results-available': 'pass',
      srm: 'pass',
      quarantine: 'pass',
      'sample-size': 'pass',
      'primary-winner': 'pass',
      precision: 'warn',
      'control-wins': 'fail',
      guardrails: 'warn',
      duration: 'warn',
    });
  });

  it('srm → INVESTIGATE with SunSet-computed SRM labelled', () => {
    const v = assess(mapSnapshot(raw('srm'), { now }), C);
    expect(v.kind).toBe('INVESTIGATE');
    expect(v.rule).toBe(1);
    const k = v.checks.find((c) => c.id === 'srm')!;
    expect(k.status).toBe('fail');
    expect(k.measured).toContain(SRM_LABEL);
    expect(k.reason).toBe(
      'sample ratio mismatch: control 757 vs long_returns 515 on a 50/50 split',
    );
    expect(v.headline).toMatch(/^Investigate: sample ratio mismatch/);
    expect(v.winner).toBeUndefined();
  });

  it('assess output matches the exported schema', () => {
    const snapshot = mapSnapshot(raw('clean'), { now });
    const a = { verdict: assess(snapshot, C), snapshot };
    expect(assessmentSchema.parse(a)).toEqual(a);
  });
});

describe('checks: every outcome', () => {
  it('results-available: pass / fail (no results, no primary, primary missing)', () => {
    expect(resultsAvailable(makeSnapshot(), C).status).toBe('pass');
    expect(resultsAvailable(makeSnapshot({ results: null }), C).status).toBe('fail');
    const noPrimary = makeSnapshot({ primaryRule: 'none' });
    noPrimary.metrics[0]!.role = 'secondary';
    expect(resultsAvailable(noPrimary, C).reason).toMatch(/set primaryMetric/);
    const s = makeSnapshot();
    delete s.results!.perMetric[PRIMARY];
    expect(resultsAvailable(s, C).status).toBe('fail');
  });

  it('srm: pass / fail / skip (no results, no rollout, too few) / Flagsmith value shown', () => {
    expect(srm(makeSnapshot(), C).status).toBe('pass');
    const lopsided = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { control: { n: 1200 }, b: { n: 800 } } } } },
    });
    expect(srm(lopsided, C).status).toBe('fail');
    expect(srm(makeSnapshot({ results: null }), C).status).toBe('skip');
    const noRollout = makeSnapshot();
    noRollout.variants.forEach((v) => (v.allocation = null));
    expect(srm(noRollout, C).reason).toMatch(/split unknown/);
    const few = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { control: { n: 4 }, b: { n: 3 } } } } },
    });
    expect(srm(few, C)).toMatchObject({
      status: 'skip',
      reason: 'too few identities for a χ² test',
    });
    // Flagsmith ever returns one → both shown, smaller p decides.
    const both = srm(makeSnapshot({ results: { srmPValue: 0.0001 } }), C);
    expect(both.status).toBe('fail');
    expect(both.measured).toMatch(/p = 1\.000 \(computed by SunSet\); p = 1\.0e-4 \(Flagsmith\)/);
  });

  it('quarantine: pass / fail / skip', () => {
    expect(quarantine(makeSnapshot(), C).status).toBe('pass');
    const q = quarantine(makeSnapshot({ exposures: { quarantined: 30 } }), C);
    expect(q).toMatchObject({ status: 'fail', measured: '30 of 2030 (1.5%)' });
    expect(quarantine(makeSnapshot({ exposures: null }), C).status).toBe('skip');
  });

  it('sample-size: pass / fail (identities, conversions) / skip; non-occurrence ignores conversions', () => {
    expect(sampleSize(makeSnapshot(), C).status).toBe('pass');
    const fewIds = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { b: { n: 40 } } } } },
    });
    expect(sampleSize(fewIds, C).reason).toBe('collecting data: b has 40 identities (min 50)');
    const fewConv = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { b: { sum: 4 } } } } },
    });
    expect(sampleSize(fewConv, C).reason).toBe('collecting data: b has 4 conversions (min 5)');
    expect(sampleSize(makeSnapshot({ results: null }), C).status).toBe('skip');
    const mean = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { b: { sum: 4 } } } } },
    });
    mean.metrics[0]!.aggregation = 'mean';
    expect(sampleSize(mean, C).status).toBe('pass');
  });

  it('primary-winner: pass / fail (below ship, CI includes 0, no inference) / skip', () => {
    expect(primaryWinner(makeSnapshot(), C).status).toBe('pass');
    const low = makeSnapshot(
      inf(PRIMARY, 'b', { lift: 0.2, ciLow: -0.1, ciHigh: 0.5, chanceToWin: 0.9 }),
    );
    expect(primaryWinner(low, C).reason).toMatch(/^inconclusive: best is b at 90\.0%/);
    const ci0 = makeSnapshot(
      inf(PRIMARY, 'b', { lift: 0.2, ciLow: -0.01, ciHigh: 0.5, chanceToWin: 0.96 }),
    );
    expect(primaryWinner(ci0, C).reason).toMatch(/includes no change/);
    expect(primaryWinner(makeSnapshot(inf(PRIMARY, 'b', null)), C).reason).toBe(
      'no treatment has inference yet',
    );
    expect(primaryWinner(makeSnapshot({ results: null }), C).status).toBe('skip');
  });

  it('precision: pass / warn / skip', () => {
    expect(precision(makeSnapshot(), C).status).toBe('pass');
    const wide = makeSnapshot(
      inf(PRIMARY, 'b', { lift: 0.7, ciLow: 0.05, ciHigh: 1.4, chanceToWin: 0.99 }),
    );
    expect(precision(wide, C)).toMatchObject({ status: 'warn', reason: 'estimate is imprecise' });
    expect(precision(makeSnapshot(inf(PRIMARY, 'b', null)), C).status).toBe('skip');
  });

  it('control-wins: pass / fail / skip', () => {
    const loses = inf(PRIMARY, 'b', { lift: -0.3, ciLow: -0.5, ciHigh: -0.1, chanceToWin: 0.01 });
    expect(controlWins(makeSnapshot(loses), C).status).toBe('pass');
    expect(controlWins(makeSnapshot(), C).status).toBe('fail');
    expect(controlWins(makeSnapshot(inf(PRIMARY, 'b', null)), C).reason).toBe(
      'b has no inference yet',
    );
    expect(controlWins(makeSnapshot({ results: null }), C).status).toBe('skip');
  });

  it('guardrails: pass / warn (likely worse, no data) / fail (breach, required data) / skip', () => {
    expect(guardrails(makeSnapshot(), C).status).toBe('pass');
    const warn = makeSnapshot(
      inf(GUARDRAIL, 'b', { lift: 0.3, ciLow: -0.1, ciHigh: 0.7, chanceToWin: 0.15 }),
    );
    expect(guardrails(warn, C)).toMatchObject({
      status: 'warn',
      reason: 'b: refund_request 85.0% likely worse',
    });
    const noData = makeSnapshot(inf(GUARDRAIL, 'b', null));
    expect(guardrails(noData, C)).toMatchObject({
      status: 'warn',
      reason: 'b: refund_request not enough data to evaluate',
    });
    expect(guardrails(noData, parseProjectConfig({ requireGuardrailData: true })).status).toBe(
      'fail',
    );
    const breach = makeSnapshot(
      inf(GUARDRAIL, 'b', { lift: 0.6, ciLow: 0.2, ciHigh: 1, chanceToWin: 0.02 }),
    );
    expect(guardrails(breach, C).status).toBe('fail');
    const none = makeSnapshot();
    none.metrics.pop();
    expect(guardrails(none, C).reason).toBe('no guardrail metrics linked');
    expect(guardrails(makeSnapshot(inf(PRIMARY, 'b', null)), C).reason).toBe(
      'no candidate treatment yet',
    );
  });

  it('duration: pass / warn (short, maxDays); never fail', () => {
    expect(duration(makeSnapshot(), C).status).toBe('pass');
    expect(duration(makeSnapshot({ experiment: { ageDays: 2 } }), C).reason).toBe(
      'short runtime (2 of 7 days)',
    );
    expect(duration(makeSnapshot({ experiment: { ageDays: 28 } }), C).status).toBe('warn');
  });

  it('every check returns a status for every scenario (no throw)', () => {
    for (const s of [makeSnapshot(), makeSnapshot({ results: null, exposures: null })])
      for (const f of CHECKS) expect(['pass', 'warn', 'fail', 'skip']).toContain(f(s, C).status);
  });
});

describe('precedence: every row', () => {
  const winnerLoses = inf(PRIMARY, 'b', {
    lift: -0.3,
    ciLow: -0.5,
    ciHigh: -0.1,
    chanceToWin: 0.01,
  });
  const inconclusive = inf(PRIMARY, 'b', { lift: 0.1, ciLow: -0.2, ciHigh: 0.4, chanceToWin: 0.7 });

  it('1 INVESTIGATE: srm fail', () => {
    const s = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { control: { n: 1200 }, b: { n: 800 } } } } },
    });
    expect(assess(s, C)).toMatchObject({ kind: 'INVESTIGATE', rule: 1 });
  });
  it('1 INVESTIGATE: quarantine fail (even with a winner)', () => {
    expect(assess(makeSnapshot({ exposures: { quarantined: 100 } }), C).kind).toBe('INVESTIGATE');
  });
  it('1 INVESTIGATE: the winner breaks a guardrail (guardrail blocks a ship)', () => {
    const v = assess(
      makeSnapshot(inf(GUARDRAIL, 'b', { lift: 0.6, ciLow: 0.2, ciHigh: 1, chanceToWin: 0.02 })),
      C,
    );
    expect(v).toMatchObject({ kind: 'INVESTIGATE', rule: 1 });
    expect(v.headline).toBe(
      'Investigate: b wins on purchase but breaks a guardrail (refund_request 98.0% likely worse)',
    );
  });
  it('1 INVESTIGATE: requireGuardrailData turns missing guardrail data into a block', () => {
    const s = makeSnapshot(inf(GUARDRAIL, 'b', null));
    expect(assess(s, C).kind).toBe('SHIP');
    expect(assess(s, parseProjectConfig({ requireGuardrailData: true })).kind).toBe('INVESTIGATE');
  });
  it('2 KEEP_RUNNING: no results', () => {
    const v = assess(makeSnapshot({ results: null }), C);
    expect(v).toMatchObject({
      kind: 'KEEP_RUNNING',
      rule: 2,
      headline: 'Keep running: results not computed yet',
    });
  });
  it('2 KEEP_RUNNING: sample size fails even with a winner', () => {
    const s = makeSnapshot({
      results: { perMetric: { [PRIMARY]: { variants: { control: { sum: 4 } } } } },
    });
    expect(assess(s, C)).toMatchObject({ kind: 'KEEP_RUNNING', rule: 2 });
  });
  it('2 KEEP_RUNNING: inconclusive and younger than maxDays', () => {
    const v = assess(makeSnapshot(inconclusive), C);
    expect(v).toMatchObject({ kind: 'KEEP_RUNNING', rule: 2 });
    expect(v.headline).toBe(
      'Keep running: inconclusive: best is b at 70.0% chance to win (need 95.0%)',
    );
  });
  it('3 SHIP: winner, guardrails OK', () => {
    const v = assess(makeSnapshot(), C);
    expect(v).toMatchObject({
      kind: 'SHIP',
      rule: 3,
      winner: { key: 'b', value: 'b' },
      losers: [{ key: 'control', value: 'a' }],
    });
    expect(v.headline).toBe(
      'b beats control on purchase: +30.0% lift, 99.0% chance to win, guardrails OK',
    );
  });
  it('4 KEEP_CONTROL: control wins (before maxDays)', () => {
    const v = assess(makeSnapshot(winnerLoses), C);
    expect(v).toMatchObject({
      kind: 'KEEP_CONTROL',
      rule: 4,
      winner: { key: 'control' },
      losers: [{ key: 'b' }],
    });
    expect(v.headline).toBe('Keep control: no treatment beats control on purchase (b 1.0%)');
  });
  it('4 KEEP_CONTROL: age ≥ maxDays and still inconclusive', () => {
    const v = assess(makeSnapshot(inconclusive, { experiment: { ageDays: 28 } }), C);
    expect(v).toMatchObject({ kind: 'KEEP_CONTROL', rule: 4 });
    expect(v.headline).toBe('Keep control: still inconclusive after 28 days (simplest code wins)');
  });
  // Row 5 (KEEP_RUNNING fallback) is defensive: rows 2 and 4 together cover every
  // non-winner case, and a winner resolves at row 1 or 3. Documented in verdict.ts.
});

describe('edge cases', () => {
  it('null Flagsmith SRM and no rollout → srm skipped, verdict still decided', () => {
    const s = makeSnapshot();
    s.variants.forEach((v) => (v.allocation = null));
    const v = assess(s, C);
    expect(v.checks.find((k) => k.id === 'srm')!.status).toBe('skip');
    expect(v.kind).toBe('SHIP');
  });

  it('zero control conversions → KEEP_RUNNING (sample size), never SHIP', () => {
    const s = makeSnapshot(
      { results: { perMetric: { [PRIMARY]: { variants: { control: { sum: 0, mean: 0 } } } } } },
      inf(PRIMARY, 'b', { lift: 0, ciLow: 0, ciHigh: 0, chanceToWin: 1 }),
    );
    expect(assess(s, C)).toMatchObject({ kind: 'KEEP_RUNNING', rule: 2 });
  });

  it('2 treatments: best chance to win is the candidate (no multiple-comparison correction)', () => {
    const s = makeSnapshot({
      variants: [
        ...makeSnapshot().variants,
        {
          key: 'c',
          value: 'c',
          optionId: 92,
          isControl: false,
          allocation: 0,
          slug: 'c',
          display: 'c',
        },
      ],
    });
    s.variants[0]!.allocation = 34;
    s.variants[1]!.allocation = 33;
    s.variants[2]!.allocation = 33;
    s.results!.perMetric[PRIMARY]!.variants.c = { n: 1000, sum: 140, mean: 0.14 };
    s.results!.perMetric[PRIMARY]!.inference.c = {
      lift: 0.4,
      ciLow: 0.15,
      ciHigh: 0.65,
      chanceToWin: 0.995,
    };
    s.results!.perMetric[GUARDRAIL]!.inference.c = {
      lift: 0,
      ciLow: -0.4,
      ciHigh: 0.4,
      chanceToWin: 0.5,
    };
    const v = assess(s, C);
    expect(v.kind).toBe('SHIP');
    expect(v.winner!.key).toBe('c');
    expect(v.losers.map((l) => l.key)).toEqual(['control', 'b']);
    // Control wins only when *every* treatment is ≤ 5 %.
    s.results!.perMetric[PRIMARY]!.inference.c = {
      lift: -0.3,
      ciLow: -0.5,
      ciHigh: -0.1,
      chanceToWin: 0.01,
    };
    s.results!.perMetric[PRIMARY]!.inference.b = {
      lift: 0.1,
      ciLow: -0.2,
      ciHigh: 0.4,
      chanceToWin: 0.7,
    };
    expect(assess(s, C).kind).toBe('KEEP_RUNNING');
  });

  it('determinism: same input → same verdict and hash; fetchedAt ignored; data changes it', () => {
    const a = assess(makeSnapshot(), C);
    const b = assess(makeSnapshot({ fetchedAt: '2030-01-01T00:00:00.000Z' }), C);
    expect(b).toEqual(a);
    expect(a.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    // Key order doesn't matter.
    const s = makeSnapshot();
    const reordered = Object.fromEntries(Object.entries(s).reverse()) as ExperimentSnapshot;
    expect(Object.keys(reordered)[0]).toBe('fetchedAt');
    expect(snapshotHash(reordered)).toBe(snapshotHash(s));
    expect(snapshotHash(makeSnapshot({ exposures: { quarantined: 1 } }))).not.toBe(a.snapshotHash);
  });
});

/**
 * Lower-is-better: pins the sign convention documented in src/verdict/direction.ts.
 * Primary metric `checkout_error` (direction down, expected decrease). If Flagsmith's convention
 * ever differs (chanceToWin not flipped), the "assumption broken" cases show we stall, not ship.
 */
describe('lower-is-better (sign convention, direction.ts)', () => {
  const errors = (i: { lift: number; ciLow: number; ciHigh: number; chanceToWin: number }) => {
    const s = makeSnapshot(inf(PRIMARY, 'b', i));
    Object.assign(s.metrics[0]!, {
      name: 'checkout_error',
      event: 'checkout_error',
      direction: 'down',
      expectedDirection: 'decrease',
    });
    return s;
  };
  const fewerErrors = { lift: -0.3, ciLow: -0.45, ciHigh: -0.12 };
  const moreErrors = { lift: 0.3, ciLow: 0.12, ciHigh: 0.45 };

  it('lowerIsBetter: direction first, expected direction as fallback', () => {
    expect(lowerIsBetter({ direction: 'down', expectedDirection: 'decrease' })).toBe(true);
    expect(lowerIsBetter({ direction: 'up', expectedDirection: 'increase' })).toBe(false);
    expect(lowerIsBetter({ direction: 'informational', expectedDirection: 'not_increase' })).toBe(
      true,
    );
    expect(lowerIsBetter({ direction: 'informational', expectedDirection: 'increase' })).toBe(
      false,
    );
  });

  it('errors fell (negative lift, flipped chanceToWin 0.98) → SHIP b', () => {
    const v = assess(errors({ ...fewerErrors, chanceToWin: 0.98 }), C);
    expect(v).toMatchObject({ kind: 'SHIP', winner: { key: 'b' } });
    expect(v.headline).toBe(
      'b beats control on checkout_error: -30.0% lift, 98.0% chance to win, guardrails OK',
    );
  });

  it('errors rose (positive lift, chanceToWin 0.02) → KEEP_CONTROL, never SHIP', () => {
    expect(assess(errors({ ...moreErrors, chanceToWin: 0.02 }), C).kind).toBe('KEEP_CONTROL');
  });

  it('assumption broken (unflipped chanceToWin) → inconsistent → KEEP_RUNNING, never SHIP/KEEP_CONTROL', () => {
    for (const i of [
      { ...fewerErrors, chanceToWin: 0.02 }, // real improvement, reported as P(higher)
      { ...moreErrors, chanceToWin: 0.98 }, // real harm, reported as P(higher)
    ]) {
      const s = errors(i);
      expect(isConsistent(s.metrics[0]!, s.results!.perMetric[PRIMARY]!.inference.b!)).toBe(false);
      const v = assess(s, C);
      expect(v.kind).toBe('KEEP_RUNNING');
      expect(v.checks.find((k) => k.id === 'primary-winner')!.reason).toMatch(
        /disagree on direction/,
      );
      expect(v.checks.find((k) => k.id === 'control-wins')!.status).toBe('fail');
    }
  });

  it('lower-is-better guardrail: refunds up (P(better) 0.02) blocks; refunds down passes', () => {
    const up = makeSnapshot(
      inf(GUARDRAIL, 'b', { lift: 0.5, ciLow: 0.2, ciHigh: 0.8, chanceToWin: 0.02 }),
    );
    expect(check(up, 'guardrails').status).toBe('fail');
    expect(assess(up, C).kind).toBe('INVESTIGATE');
    const down = makeSnapshot(
      inf(GUARDRAIL, 'b', { lift: -0.5, ciLow: -0.8, ciHigh: -0.2, chanceToWin: 0.98 }),
    );
    expect(check(down, 'guardrails').status).toBe('pass');
    // Unflipped report of the same harm → inconsistent → fails (conservative).
    const odd = makeSnapshot(
      inf(GUARDRAIL, 'b', { lift: 0.5, ciLow: 0.2, ciHigh: 0.8, chanceToWin: 0.98 }),
    );
    expect(check(odd, 'guardrails').status).toBe('fail');
  });
});
