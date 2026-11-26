/**
 * Small, dependency-free statistics for the verdict engine. Pure functions only.
 * Gamma routines follow Numerical Recipes (Lanczos log-gamma; series / continued fraction).
 */

const LANCZOS = [
  76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155,
  0.1208650973866179e-2, -0.5395239384953e-5,
];

/** ln Γ(x) for x > 0. */
export function logGamma(x: number): number {
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const c of LANCZOS) ser += c / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

const EPS = 1e-14;
const MAX_ITER = 500;
const TINY = 1e-300;

/** Lower regularised incomplete gamma P(a, x) by series (good for x < a + 1). */
function gammaPSeries(a: number, x: number): number {
  let ap = a;
  let del = 1 / a;
  let sum = del;
  for (let i = 0; i < MAX_ITER; i++) {
    del *= x / ++ap;
    sum += del;
    if (Math.abs(del) < Math.abs(sum) * EPS) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
}

/** Upper regularised incomplete gamma Q(a, x) by Lentz continued fraction (good for x ≥ a + 1). */
function gammaQFraction(a: number, x: number): number {
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= MAX_ITER; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
}

/** Upper regularised incomplete gamma Q(a, x) = Γ(a, x) / Γ(a). */
export function regularizedGammaQ(a: number, x: number): number {
  if (!(a > 0) || x < 0 || Number.isNaN(x)) throw new RangeError(`gammaQ(${a}, ${x})`);
  if (x === 0) return 1;
  if (x === Infinity) return 0;
  return x < a + 1 ? 1 - gammaPSeries(a, x) : gammaQFraction(a, x);
}

/** P(X ≥ x) for X ~ χ²(df). */
export function chiSquaredSurvival(x: number, df: number): number {
  return regularizedGammaQ(df / 2, x / 2);
}

export interface ChiSquaredResult {
  statistic: number;
  df: number;
  pValue: number;
}

/**
 * Goodness-of-fit: observed counts vs expected *shares* (any positive scale, e.g. percent).
 * A category with expected share 0 but observed > 0 is an outright mismatch (p = 0).
 * Returns null when the test isn't meaningful: < 2 categories, no observations, or any expected
 * count below `minExpected` (classic χ² validity rule).
 */
export function chiSquaredGoodnessOfFit(
  observed: number[],
  expectedShares: number[],
  minExpected = 5,
): ChiSquaredResult | null {
  if (observed.length !== expectedShares.length) throw new RangeError('length mismatch');
  const df = observed.length - 1;
  const total = observed.reduce((a, b) => a + b, 0);
  const shareSum = expectedShares.reduce((a, b) => a + b, 0);
  if (df < 1 || total <= 0 || shareSum <= 0) return null;
  let statistic = 0;
  for (let i = 0; i < observed.length; i++) {
    const e = (total * expectedShares[i]!) / shareSum;
    const o = observed[i]!;
    if (e === 0) {
      if (o > 0) return { statistic: Infinity, df, pValue: 0 };
      continue;
    }
    if (e < minExpected) return null;
    statistic += (o - e) ** 2 / e;
  }
  return { statistic, df, pValue: chiSquaredSurvival(statistic, df) };
}
