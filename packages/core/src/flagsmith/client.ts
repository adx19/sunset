import { cliRun } from '../cli-run.js';
import type { z } from 'zod';
import type { Config } from '../config.js';
import {
  experimentListSchema,
  experimentSchema,
  exposuresResponseSchema,
  featureListSchema,
  featureSchema,
  flagStateSchema,
  metricListSchema,
  resultsResponseSchema,
  warehouseConnectionListSchema,
  type Experiment,
  type ExposuresResponse,
  type Feature,
  type FlagState,
  type Metric,
  type ResultsResponse,
  type WarehouseConnection,
} from './schemas.js';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export class FlagsmithApiError extends Error {
  constructor(
    readonly method: HttpMethod,
    readonly path: string,
    readonly status: number,
    readonly body: string,
    /** Seconds from a Retry-After header (429), if any. */
    readonly retryAfter?: number,
  ) {
    super(`Flagsmith ${method} ${path} → ${status}${body ? `: ${body.slice(0, 300)}` : ''}`);
    this.name = 'FlagsmithApiError';
  }
}

/** Got the web UI instead of JSON: wrong base URL or a path without trailing slash. */
export class FlagsmithHtmlError extends FlagsmithApiError {
  constructor(method: HttpMethod, path: string, status: number) {
    super(method, path, status, '');
    this.message =
      `Flagsmith ${method} ${path} → ${status} returned HTML (the web UI), not JSON. ` +
      'Check FLAGSMITH_API_URL ends in /api/v1/ and the path ends with "/".';
    this.name = 'FlagsmithHtmlError';
  }
}

export class FlagsmithSchemaError extends Error {
  constructor(
    readonly method: HttpMethod,
    readonly path: string,
    readonly issues: z.core.$ZodIssue[],
  ) {
    super(
      `Flagsmith ${method} ${path}: unexpected response shape:\n` +
        issues
          .slice(0, 10)
          .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('\n'),
    );
    this.name = 'FlagsmithSchemaError';
  }
}

export interface ClientOptions {
  apiUrl: string;
  adminApiKey: string;
  environmentKey: string;
  projectId: number;
  fetch?: typeof fetch;
  /** Retries for 429/5xx/network errors (default 3). */
  retries?: number;
  /** First backoff delay in ms, doubled each retry (default 500). */
  baseDelayMs?: number;
  /** Max wait honoured from Retry-After, in ms (default 10s). Longer waits fail fast. */
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  /** Set false to fail fast on 429 (e.g. rate-limited refresh endpoints). */
  retry429?: boolean;
  /** Overrides the client's retry count (0 for writes: a retried POST could act twice). */
  retries?: number;
  /** Called with the HTTP status of a successful response (the audit log records it). */
  onStatus?: (status: number) => void;
}

/** Adds the trailing slash Flagsmith needs (before any query string). */
export function withTrailingSlash(path: string): string {
  const q = path.indexOf('?');
  const [p, rest] = q === -1 ? [path, ''] : [path.slice(0, q), path.slice(q)];
  return (p.endsWith('/') ? p : `${p}/`) + rest;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class FlagsmithClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(readonly options: ClientOptions) {
    this.base = withTrailingSlash(options.apiUrl);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.retries = options.retries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 10_000;
    this.sleep = options.sleep ?? defaultSleep;
  }

  static fromConfig(config: Config, extra: Partial<ClientOptions> = {}): FlagsmithClient {
    return new FlagsmithClient({
      apiUrl: config.FLAGSMITH_API_URL,
      adminApiKey: config.FLAGSMITH_ADMIN_API_KEY,
      environmentKey: config.FLAGSMITH_ENVIRONMENT_KEY,
      projectId: config.FLAGSMITH_PROJECT_ID,
      ...extra,
    });
  }

  /** `environments/<key>` prefix for Admin API paths. */
  get env() {
    return `environments/${encodeURIComponent(this.options.environmentKey)}`;
  }

  private get project() {
    return `projects/${this.options.projectId}`;
  }

  /** Raw JSON request. `path` is relative to FLAGSMITH_API_URL, or an absolute `next` URL. */
  async request(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<unknown> {
    const url = new URL(withTrailingSlash(path), this.base);
    for (const [k, v] of Object.entries(opts.query ?? {}))
      if (v !== undefined) url.searchParams.set(k, String(v));
    const shown = url.pathname + url.search;
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Api-Key ${this.options.adminApiKey}`,
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    };

    const retries = opts.retries ?? this.retries;
    for (let attempt = 0; ; attempt++) {
      const delay = this.baseDelayMs * 2 ** attempt;
      let res: Response;
      try {
        res = await this.fetchImpl(url, init);
      } catch (err) {
        if (attempt < retries) {
          await this.sleep(delay);
          continue;
        }
        throw new Error(
          `Flagsmith ${method} ${shown} failed: ${(err as Error).message}\n` +
            `  Is Flagsmith running? Check FLAGSMITH_API_URL (${cliRun('doctor')}).`,
          {
            cause: err,
          },
        );
      }

      const retryable = res.status >= 500 || (res.status === 429 && opts.retry429 !== false);
      if (retryable && attempt < retries) {
        const after = Number(res.headers.get('retry-after'));
        const wait = Number.isFinite(after) && after > 0 ? after * 1000 : delay;
        if (wait <= this.maxDelayMs) {
          await res.body?.cancel();
          await this.sleep(wait);
          continue;
        }
      }

      const type = res.headers.get('content-type') ?? '';
      if (type.includes('text/html')) throw new FlagsmithHtmlError(method, shown, res.status);
      const text = await res.text();
      if (!res.ok) {
        const after = Number(res.headers.get('retry-after'));
        throw new FlagsmithApiError(
          method,
          shown,
          res.status,
          text,
          Number.isFinite(after) && after > 0 ? after : undefined,
        );
      }
      opts.onStatus?.(res.status);
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new FlagsmithApiError(
          method,
          shown,
          res.status,
          `invalid JSON: ${text.slice(0, 200)}`,
        );
      }
    }
  }

  /** Request + zod validation. */
  async call<T extends z.ZodType>(
    schema: T,
    method: HttpMethod,
    path: string,
    opts?: RequestOptions,
  ): Promise<z.infer<T>> {
    const data = await this.request(method, path, opts);
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new FlagsmithSchemaError(method, path, parsed.error.issues);
    return parsed.data;
  }

  /** Follows `next` links of a paginated list. */
  private async all<T>(
    schema: z.ZodType<{ next: string | null; results: T[] }>,
    path: string,
  ): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    let query: RequestOptions['query'] = { page_size: 100 };
    while (next) {
      const page: { next: string | null; results: T[] } = await this.call(schema, 'GET', next, {
        query,
      });
      out.push(...page.results);
      next = page.next;
      query = undefined; // `next` already carries the query
    }
    return out;
  }

  // ── Read endpoints ────────────────────────────────────────────────────────────────────────

  listExperiments(): Promise<Experiment[]> {
    return this.all(experimentListSchema, `${this.env}/experiments/`);
  }

  getExperiment(id: number): Promise<Experiment> {
    return this.call(experimentSchema, 'GET', `${this.env}/experiments/${id}/`);
  }

  getResults(id: number): Promise<ResultsResponse> {
    return this.call(resultsResponseSchema, 'GET', `${this.env}/experiments/${id}/results/`);
  }

  /** Rate-limited server-side (~5 min): a 429 is thrown at once (see `retryAfter`). */
  refreshResults(id: number): Promise<unknown> {
    return this.request('POST', `${this.env}/experiments/${id}/results/refresh/`, {
      retry429: false,
    });
  }

  getExposures(id: number): Promise<ExposuresResponse> {
    return this.call(exposuresResponseSchema, 'GET', `${this.env}/experiments/${id}/exposures/`);
  }

  /** Rate-limited server-side: a 429 is thrown at once (see `retryAfter`). */
  refreshExposures(id: number): Promise<unknown> {
    return this.request('POST', `${this.env}/experiments/${id}/exposures/refresh/`, {
      retry429: false,
    });
  }

  listMetrics(): Promise<Metric[]> {
    return this.all(metricListSchema, `${this.env}/experiment-metrics/`);
  }

  getFeature(id: number): Promise<Feature> {
    return this.call(featureSchema, 'GET', `${this.project}/features/${id}/`);
  }

  /**
   * Flag state in this environment (environment default + segment overrides with variant weights).
   * Lives next to v1: `/api/__future__/…`, so the path climbs out of FLAGSMITH_API_URL.
   */
  getFlagState(featureId: number): Promise<FlagState> {
    return this.call(flagStateSchema, 'GET', this.futurePath(featureId));
  }

  /** `../__future__/environments/<key>/features/<id>/` relative to FLAGSMITH_API_URL. */
  futurePath(featureId: number): string {
    return `../__future__/${this.env}/features/${featureId}/`;
  }

  /** Absolute URL path for a path relative to FLAGSMITH_API_URL (plans and the audit log show these). */
  pathname(path: string): string {
    return new URL(withTrailingSlash(path), this.base).pathname;
  }

  /** Not paginated: a plain array. `status: "connected"` when events can be read. */
  listWarehouseConnections(): Promise<WarehouseConnection[]> {
    return this.call(warehouseConnectionListSchema, 'GET', `${this.env}/warehouse-connections/`);
  }

  listFeatures(): Promise<Feature[]> {
    return this.all(featureListSchema, `${this.project}/features/`);
  }

  // ── Write endpoints ───────────────────────────────────────────────────────────────────────
  // Phase 3 writes go through `request` with the plan's exact paths/bodies (`actions/ship.ts`).

  /** Path of the archive write (relative to FLAGSMITH_API_URL), for the audit log. */
  featurePath(featureId: number): string {
    return `${this.project}/features/${featureId}/`;
  }

  /**
   * Archives the flag (`PATCH projects/{pid}/features/{id}/ {is_archived: true}`). Never retried.
   * Returns the feature as the API sent it back and the HTTP status.
   */
  async archiveFeature(featureId: number): Promise<{ feature: Feature; status: number }> {
    let status = 0;
    const raw = await this.request('PATCH', this.featurePath(featureId), {
      body: { is_archived: true },
      retries: 0,
      onStatus: (s) => (status = s),
    });
    return { feature: featureSchema.parse(raw), status };
  }
}
