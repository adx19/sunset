import { describe, expect, it, vi } from 'vitest';
import {
  FlagsmithApiError,
  FlagsmithClient,
  FlagsmithHtmlError,
  FlagsmithSchemaError,
  withTrailingSlash,
} from '../src/flagsmith/client.js';
import { variantMap } from '../src/flagsmith/schemas.js';

// Trimmed from a real v2.294.0 GET experiments/ response.
const experiment = {
  id: 2,
  feature: {
    id: 2,
    name: 'checkout_button',
    type: 'MULTIVARIATE',
    initial_value: 'Checkout',
    multivariate_options: [
      {
        id: 2,
        type: 'unicode',
        integer_value: null,
        string_value: 'Buy now — free shipping',
        boolean_value: null,
        default_percentage_allocation: 0,
        key: 'buy_now',
      },
      {
        id: 3,
        type: 'unicode',
        integer_value: null,
        string_value: '1-click buy',
        boolean_value: null,
        default_percentage_allocation: 0,
        key: 'one_click',
      },
    ],
  },
  name: 'checkout_button',
  hypothesis: 'h',
  status: 'running',
  metrics: [
    {
      id: 2,
      metric: 2,
      metric_name: 'purchase',
      aggregation: 'occurrence',
      direction: 'up',
      expected_direction: 'increase',
      created_at: 'x',
    },
  ],
  created_at: '2026-11-26T04:00:08Z',
  updated_at: '2026-11-26T04:00:09Z',
  started_at: '2026-11-26T04:00:09Z',
  ended_at: null,
  extra_field: 1,
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

function client(fetchImpl: (url: URL, init: RequestInit) => Promise<Response>, retries = 3) {
  const sleep = vi.fn(async () => {});
  const fetch = vi.fn(fetchImpl);
  const c = new FlagsmithClient({
    apiUrl: 'http://fs/api/v1/',
    adminApiKey: 'KEY',
    environmentKey: 'ENV',
    projectId: 1,
    fetch: fetch as unknown as typeof globalThis.fetch,
    sleep,
    retries,
  });
  return { c, fetch, sleep };
}

describe('withTrailingSlash', () => {
  it('adds slash before the query string, keeps existing', () => {
    expect(withTrailingSlash('a/b')).toBe('a/b/');
    expect(withTrailingSlash('a/b/')).toBe('a/b/');
    expect(withTrailingSlash('a/b?x=1')).toBe('a/b/?x=1');
  });
});

describe('FlagsmithClient', () => {
  it('sends Api-Key auth to trailing-slash URLs and validates (keeping unknown fields)', async () => {
    const { c, fetch } = client(async () => json(experiment));
    const e = await c.getExperiment(2);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('http://fs/api/v1/environments/ENV/experiments/2/');
    expect((init.headers as Record<string, string>).Authorization).toBe('Api-Key KEY');
    expect((e as Record<string, unknown>).extra_field).toBe(1);
  });

  it('follows pagination', async () => {
    const { c, fetch } = client(async (url) =>
      url.searchParams.get('page') === '2'
        ? json({ count: 2, next: null, previous: 'p', results: [{ ...experiment, id: 3 }] })
        : json({
            count: 2,
            next: 'http://fs/api/v1/environments/ENV/experiments/?page=2&page_size=100',
            previous: null,
            results: [experiment],
            status_counts: { running: 2 },
          }),
    );
    expect((await c.listExperiments()).map((e) => e.id)).toEqual([2, 3]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws a clear error on HTML', async () => {
    const { c } = client(
      async () =>
        new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    );
    await expect(c.getResults(2)).rejects.toThrow(FlagsmithHtmlError);
    await expect(c.getResults(2)).rejects.toThrow(/returned HTML.*trailing|ends with "\/"/);
  });

  it('retries 5xx and 429 with backoff, then succeeds', async () => {
    let n = 0;
    const { c, sleep } = client(async () =>
      ++n === 1
        ? json({}, 503)
        : n === 2
          ? json({}, 429, { 'retry-after': '2' })
          : json({ results: null }),
    );
    expect(await c.getResults(2)).toEqual({ results: null });
    expect(sleep.mock.calls.map((a) => a[0])).toEqual([500, 2000]);
  });

  it('gives up after retries with method + path + status', async () => {
    const { c, fetch } = client(async () => json({ detail: 'boom' }, 500), 2);
    const err = await c.getExposures(2).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlagsmithApiError);
    expect((err as Error).message).toMatch(
      /GET \/api\/v1\/environments\/ENV\/experiments\/2\/exposures\/ → 500/,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry 4xx; refresh fails fast on 429 with retryAfter', async () => {
    const { c, fetch } = client(async () =>
      json({ detail: 'slow down' }, 429, { 'retry-after': '300' }),
    );
    const err = (await c.refreshResults(2).catch((e: unknown) => e)) as FlagsmithApiError;
    expect(err.status).toBe(429);
    expect(err.retryAfter).toBe(300);
    expect(err.method).toBe('POST');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports schema mismatches with the field path', async () => {
    const { c } = client(async () => json({ ...experiment, status: 'weird' }));
    await expect(c.getExperiment(2)).rejects.toThrow(FlagsmithSchemaError);
    await expect(c.getExperiment(2)).rejects.toThrow(/status/);
  });

  it('retries: 0 on a request sends it once even on a 5xx (writes are never retried)', async () => {
    const { c, fetch } = client(async () => json({ detail: 'boom' }, 502));
    await expect(c.request('POST', 'x/complete/', { retries: 0 })).rejects.toThrow(/502/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('archive: one PATCH {is_archived: true} on the project feature, never retried', async () => {
    const feature = {
      id: 2,
      name: 'checkout_button',
      type: 'MULTIVARIATE',
      default_enabled: true,
      initial_value: 'Checkout',
      multivariate_options: [],
      is_archived: true,
      project: 1,
    };
    const { c, fetch } = client(async () => json(feature));
    await expect(c.archiveFeature(2)).resolves.toMatchObject({
      status: 200,
      feature: { is_archived: true },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toMatch(/\/projects\/\d+\/features\/2\/$/);
    expect(init).toMatchObject({ method: 'PATCH', body: '{"is_archived":true}' });

    const failing = client(async () => json({ detail: 'boom' }, 502));
    await expect(failing.c.archiveFeature(2)).rejects.toThrow(/502/);
    expect(failing.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('variantMap', () => {
  it('maps result keys to the values code compares', () => {
    expect(variantMap(experiment as never)).toEqual({
      control: 'Checkout',
      buy_now: 'Buy now — free shipping',
      one_click: '1-click buy',
    });
  });
});
