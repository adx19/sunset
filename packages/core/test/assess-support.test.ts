import { describe, expect, it } from 'vitest';
import {
  EXIT_CODES,
  EXIT_ERROR,
  FlagsmithApiError,
  exitCodeFor,
  matchExperiments,
  refreshResultsAndWait,
  verdictKindSchema,
  type FlagsmithClient,
} from '../src/index.js';

const exps = [
  { id: 2, name: 'checkout_button', feature: { name: 'checkout_button' } },
  { id: 3, name: 'Banner test', feature: { name: 'banner_copy' } },
  { id: 4, name: 'Banner v2', feature: { name: 'banner_copy_v2' } },
];

describe('matchExperiments', () => {
  it('id wins outright', () => expect(matchExperiments(exps, '3').map((e) => e.id)).toEqual([3]));
  it('exact name, case-insensitive', () =>
    expect(matchExperiments(exps, 'banner TEST').map((e) => e.id)).toEqual([3]));
  it('exact flag name beats substring', () =>
    expect(matchExperiments(exps, 'banner_copy').map((e) => e.id)).toEqual([3]));
  it('substring → several (ambiguous)', () =>
    expect(matchExperiments(exps, 'banner').map((e) => e.id)).toEqual([3, 4]));
  it('no match / blank', () => {
    expect(matchExperiments(exps, 'nope')).toEqual([]);
    expect(matchExperiments(exps, '  ')).toEqual([]);
  });
});

describe('exit codes', () => {
  it('0 SHIP/KEEP_CONTROL · 2 KEEP_RUNNING · 3 INVESTIGATE · 1 error', () => {
    expect(verdictKindSchema.options.map((k) => [k, exitCodeFor(k)])).toEqual([
      ['SHIP', 0],
      ['KEEP_CONTROL', 0],
      ['KEEP_RUNNING', 2],
      ['INVESTIGATE', 3],
    ]);
    expect(EXIT_ERROR).toBe(1);
    expect(Object.values(EXIT_CODES)).not.toContain(EXIT_ERROR);
  });
});

/** Fake clock: `sleep` advances it, so the 90 s timeout runs instantly. */
function fake(asOfs: (string | null)[], refresh: () => Promise<unknown> = async () => null) {
  let t = 0;
  let reads = 0;
  const calls: string[] = [];
  const client = {
    getResults: async () => {
      const a = asOfs[Math.min(reads++, asOfs.length - 1)]!;
      return { results: a === null ? null : { as_of: a } };
    },
    refreshResults: async () => (calls.push('results'), refresh()),
    refreshExposures: async () => (calls.push('exposures'), null),
  } as unknown as FlagsmithClient;
  const opts = { sleep: async (ms: number) => void (t += ms), now: () => t, pollMs: 3000 };
  return { client, opts, calls };
}

describe('refreshResultsAndWait', () => {
  it('updated when as_of changes', async () => {
    const f = fake(['a', 'a', 'b']);
    expect(await refreshResultsAndWait(f.client, 2, f.opts)).toEqual({
      status: 'updated',
      previousAsOf: 'a',
      asOf: 'b',
    });
    expect(f.calls).toEqual(['results', 'exposures']);
  });
  it('first computation (null → value) counts as updated', async () => {
    const f = fake([null, 'a']);
    expect((await refreshResultsAndWait(f.client, 2, f.opts)).status).toBe('updated');
  });
  it('429 → rate-limited with Retry-After, keeps the cached as_of, no polling', async () => {
    const f = fake(['a'], async () => {
      throw new FlagsmithApiError('POST', 'x', 429, 'too soon', 240);
    });
    expect(await refreshResultsAndWait(f.client, 2, f.opts)).toEqual({
      status: 'rate-limited',
      previousAsOf: 'a',
      asOf: 'a',
      retryAfter: 240,
    });
    expect(f.calls).toEqual(['results']);
  });
  it('timeout after 90 s without a new as_of', async () => {
    const f = fake(['a']);
    expect(await refreshResultsAndWait(f.client, 2, f.opts)).toMatchObject({
      status: 'timeout',
      asOf: 'a',
    });
  });
  it('other errors propagate', async () => {
    const f = fake(['a'], async () => {
      throw new FlagsmithApiError('POST', 'x', 500, 'boom');
    });
    await expect(refreshResultsAndWait(f.client, 2, f.opts)).rejects.toThrow('500');
  });
});
