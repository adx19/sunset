import { checkConfig, ENV_HINTS, type Config } from './config.js';
import { FlagsmithApiError, FlagsmithClient, FlagsmithHtmlError } from './flagsmith/client.js';

export type CheckStatus = 'ok' | 'fail' | 'skip';

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail?: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorDeps {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  /** Override for tests. */
  makeClient?: (config: Config) => FlagsmithClient;
}

const MIN_NODE = 20;

/** Runs every check in order; later API checks are skipped once an earlier one fails. */
export async function runDoctor(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => (checks.push(c), c.status === 'ok');
  const skip = (id: string, label: string) =>
    checks.push({ id, label, status: 'skip', detail: 'skipped (earlier check failed)' });

  const node = deps.nodeVersion ?? process.versions.node;
  const major = Number(node.split('.')[0]);
  add(
    major >= MIN_NODE
      ? { id: 'node', label: 'Node version', status: 'ok', detail: `v${node}` }
      : {
          id: 'node',
          label: 'Node version',
          status: 'fail',
          detail: `v${node} (need ≥ ${MIN_NODE})`,
          hint: `Install Node ${MIN_NODE}+ (https://nodejs.org or nvm)`,
        },
  );

  const cfg = checkConfig(deps.env ?? process.env);
  if (!cfg.ok) {
    for (const p of cfg.problems)
      add({
        id: `env:${p.variable}`,
        label: p.variable,
        status: 'fail',
        detail: p.message,
        hint: p.hint,
      });
  } else {
    add({ id: 'env', label: 'Environment variables', status: 'ok', detail: 'all required set' });
  }

  const apiChecks: [string, string][] = [
    ['api', 'API reachable'],
    ['admin-key', 'Admin API key valid'],
    ['experiments', 'Experiments endpoint'],
    ['warehouse', 'Warehouse connected'],
  ];
  if (!cfg.ok) {
    for (const [id, label] of apiChecks) skip(id, label);
    return { ok: false, checks };
  }

  const config = cfg.config;
  const client =
    deps.makeClient?.(config) ??
    FlagsmithClient.fromConfig(config, { retries: 1, baseDelayMs: 300 });
  let remaining = apiChecks.slice();
  const skipRest = () => remaining.forEach(([id, label]) => skip(id, label));
  const next = () => (remaining = remaining.slice(1));

  // 1+2: one authenticated project read answers "reachable" and "key valid".
  let status: number | null = null;
  try {
    await client.request('GET', `projects/${config.FLAGSMITH_PROJECT_ID}/features/`, {
      query: { page_size: 1 },
    });
    status = 200;
  } catch (e) {
    if (e instanceof FlagsmithHtmlError) {
      add({
        id: 'api',
        label: 'API reachable',
        status: 'fail',
        detail: 'got HTML (web UI), not JSON',
        hint: `FLAGSMITH_API_URL must end in /api/v1/ — ${ENV_HINTS.FLAGSMITH_API_URL}`,
      });
      next();
      skipRest();
      return { ok: false, checks };
    }
    if (e instanceof FlagsmithApiError) status = e.status;
    else {
      add({
        id: 'api',
        label: 'API reachable',
        status: 'fail',
        detail: `${config.FLAGSMITH_API_URL}: ${(e as Error).message}`,
        hint: 'Start Flagsmith: docker compose -f infra/docker-compose.yml up -d',
      });
      next();
      skipRest();
      return { ok: false, checks };
    }
  }
  add({ id: 'api', label: 'API reachable', status: 'ok', detail: config.FLAGSMITH_API_URL });
  next();

  if (status !== 200) {
    const notFound = status === 404;
    add({
      id: 'admin-key',
      label: 'Admin API key valid',
      status: 'fail',
      detail: notFound
        ? `project ${config.FLAGSMITH_PROJECT_ID} not found (404)`
        : `HTTP ${status}`,
      hint: notFound ? ENV_HINTS.FLAGSMITH_PROJECT_ID : ENV_HINTS.FLAGSMITH_ADMIN_API_KEY,
    });
    next();
    skipRest();
    return { ok: false, checks };
  }
  add({ id: 'admin-key', label: 'Admin API key valid', status: 'ok' });
  next();

  try {
    const exps = await client.listExperiments();
    add({
      id: 'experiments',
      label: 'Experiments endpoint',
      status: 'ok',
      detail: `${exps.length} experiment(s)`,
    });
  } catch (e) {
    const s = e instanceof FlagsmithApiError ? e.status : null;
    add({
      id: 'experiments',
      label: 'Experiments endpoint',
      status: 'fail',
      detail: s === 403 ? '403 Forbidden' : (e as Error).message,
      hint:
        s === 403
          ? `Wrong environment key or no access to it — ${ENV_HINTS.FLAGSMITH_ENVIRONMENT_KEY}`
          : 'See the error above',
    });
    next();
    skipRest();
    return { ok: false, checks };
  }
  next();

  try {
    const conns = await client.listWarehouseConnections();
    const live = conns.find((c) => c.status === 'connected');
    add(
      live
        ? {
            id: 'warehouse',
            label: 'Warehouse connected',
            status: 'ok',
            detail: `${live.name} (${live.warehouse_type})`,
          }
        : {
            id: 'warehouse',
            label: 'Warehouse connected',
            status: 'fail',
            detail: conns.length ? `status: ${conns.map((c) => c.status).join(', ')}` : 'none',
            hint: 'Flagsmith UI → Environment Settings → Warehouse → "Flagsmith database (PostgreSQL)"',
          },
    );
  } catch (e) {
    add({
      id: 'warehouse',
      label: 'Warehouse connected',
      status: 'fail',
      detail: (e as Error).message,
      hint: 'Flagsmith UI → Environment Settings → Warehouse',
    });
  }

  return { ok: checks.every((c) => c.status === 'ok'), checks };
}
