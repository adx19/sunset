import { describe, expect, it } from 'vitest';
import {
  chiSquaredGoodnessOfFit,
  chiSquaredSurvival,
  logGamma,
  regularizedGammaQ,
} from '../src/index.js';

describe('gamma', () => {
  it('logGamma matches factorials and Γ(1/2) = √π', () => {
    expect(logGamma(5)).toBeCloseTo(Math.log(24), 10);
    expect(logGamma(11)).toBeCloseTo(Math.log(3628800), 9);
    expect(logGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 10);
  });

  it('Q(1, x) = e^-x on both branches; edges', () => {
    for (const x of [0.1, 1.5, 2, 10])
      expect(regularizedGammaQ(1, x)).toBeCloseTo(Math.exp(-x), 12);
    expect(regularizedGammaQ(3, 0)).toBe(1);
    expect(regularizedGammaQ(3, Infinity)).toBe(0);
    expect(() => regularizedGammaQ(0, 1)).toThrow(RangeError);
  });
});

describe('chi-squared survival (table values)', () => {
  it.each([
    [3.841459, 1, 0.05],
    [6.634897, 1, 0.01],
    [10.827566, 1, 0.001],
    [5.991465, 2, 0.05],
    [13.815511, 2, 0.001],
    [7.814728, 3, 0.05],
    [9.487729, 4, 0.05],
    [1, 3, 0.8012519],
  ])('P(χ²(%d df) ≥ %f)', (x, df, p) => {
    expect(chiSquaredSurvival(x, df)).toBeCloseTo(p, 6);
  });

  it('tiny p-values keep relative precision (df = 1 → erfc)', () => {
    // P(χ²₁ ≥ 46.04) = erfc(√23.02) ≈ 1.15e-11
    const p = chiSquaredSurvival(46.04, 1);
    expect(p).toBeGreaterThan(1.1e-11);
    expect(p).toBeLessThan(1.2e-11);
  });
});

describe('chiSquaredGoodnessOfFit', () => {
  it('perfect split → statistic 0, p 1', () => {
    expect(chiSquaredGoodnessOfFit([500, 500], [50, 50])).toEqual({
      statistic: 0,
      df: 1,
      pValue: 1,
    });
  });

  it('srm fixture: 757 vs 515 on 50/50 → p ≪ 0.001', () => {
    const r = chiSquaredGoodnessOfFit([757, 515], [50, 50])!;
    expect(r.statistic).toBeCloseTo(46.04, 2);
    expect(r.pValue).toBeLessThan(1e-10);
  });

  it('uneven plan 34/33/33 and the clean fixture pass', () => {
    const r = chiSquaredGoodnessOfFit([526, 483, 492], [34, 33, 33])!;
    expect(r.df).toBe(2);
    expect(r.pValue).toBeGreaterThan(0.1);
  });

  it('not testable → null; zero planned share with traffic → p 0', () => {
    expect(chiSquaredGoodnessOfFit([3, 2], [50, 50])).toBeNull();
    expect(chiSquaredGoodnessOfFit([0, 0], [50, 50])).toBeNull();
    expect(chiSquaredGoodnessOfFit([10], [100])).toBeNull();
    expect(chiSquaredGoodnessOfFit([100, 5], [100, 0])!.pValue).toBe(0);
    expect(() => chiSquaredGoodnessOfFit([1, 2], [1])).toThrow(RangeError);
  });
});
