import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/** Where to get each value (mirrors SETUP §5 / .env.example). Shown when a var is missing or invalid. */
export const ENV_HINTS = {
  FLAGSMITH_API_URL: 'Flagsmith API base URL, e.g. http://localhost:8000/api/v1/',
  FLAGSMITH_ADMIN_API_KEY: 'Flagsmith UI → Organisation Settings → API Keys → create an admin key',
  FLAGSMITH_ENVIRONMENT_KEY:
    'Flagsmith UI → Development environment → SDK Keys → client-side environment key',
  FLAGSMITH_SERVER_KEY:
    'Flagsmith UI → Development environment → SDK Keys → create a server-side key',
  FLAGSMITH_PROJECT_ID:
    'Project ID from the Flagsmith UI URL when a project is open (/project/<id>/...)',
  GROQ_API_KEY: 'https://console.groq.com → API Keys (optional; leave empty for Ollama)',
  LLM_BASE_URL:
    'OpenAI-compatible base URL, e.g. https://api.groq.com/openai/v1 or http://localhost:11434/v1',
  LLM_MODEL: 'Model id served by LLM_BASE_URL (optional; a default is used)',
  LLM_TIMEOUT_MS:
    'LLM request timeout in ms (optional, default 20000; raise it for a slow local Ollama)',
  VERIFY_IDENTITIES_FILE:
    'JSON {"identities": [...]} written by the demo traffic simulator (optional; default ../<slug>-demo/traffic/.identities.json)',
  GITHUB_TOKEN:
    '`gh auth token`, or a fine-grained PAT with Contents + Pull requests (read/write) on the demo repo',
} as const;

export type EnvVar = keyof typeof ENV_HINTS;

/** Empty strings in .env mean "not set". */
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());
const required = z.string({ error: 'is missing' }).trim().min(1, 'is empty');

const withSlash = (u: string) => (u.endsWith('/') ? u : `${u}/`);

export const configSchema = z.object({
  FLAGSMITH_API_URL: required.pipe(z.url({ error: 'must be a URL' })).transform(withSlash),
  FLAGSMITH_ADMIN_API_KEY: required,
  FLAGSMITH_ENVIRONMENT_KEY: required,
  FLAGSMITH_SERVER_KEY: required,
  FLAGSMITH_PROJECT_ID: required.pipe(z.coerce.number<string>().int().positive()),
  GROQ_API_KEY: optional,
  LLM_BASE_URL: optional.pipe(z.url({ error: 'must be a URL' }).optional()),
  LLM_MODEL: optional,
  LLM_TIMEOUT_MS: optional.pipe(z.coerce.number<string>().int().positive().optional()),
  VERIFY_IDENTITIES_FILE: optional,
  GITHUB_TOKEN: optional,
});

export type Config = z.infer<typeof configSchema>;

export interface ConfigProblem {
  variable: EnvVar;
  message: string;
  hint: string;
}

export class ConfigError extends Error {
  constructor(readonly problems: ConfigProblem[]) {
    super(
      'Invalid configuration (.env):\n' +
        problems.map((p) => `  - ${p.variable} ${p.message}.\n    Get it: ${p.hint}`).join('\n'),
    );
    this.name = 'ConfigError';
  }
}

/** Validates the given env (default: process.env). Throws ConfigError listing every bad var. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw new ConfigError(toProblems(parsed.error));
}

/** Like loadConfig but returns problems instead of throwing (used by `doctor`). */
export function checkConfig(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; config: Config } | { ok: false; problems: ConfigProblem[] } {
  const parsed = configSchema.safeParse(env);
  return parsed.success
    ? { ok: true, config: parsed.data }
    : { ok: false, problems: toProblems(parsed.error) };
}

function toProblems(error: z.ZodError): ConfigProblem[] {
  const seen = new Set<string>();
  const problems: ConfigProblem[] = [];
  for (const issue of error.issues) {
    const variable = String(issue.path[0]) as EnvVar;
    if (seen.has(variable)) continue;
    seen.add(variable);
    problems.push({ variable, message: issue.message, hint: ENV_HINTS[variable] });
  }
  return problems;
}

/** Loads `<cwd>/.env` into process.env if present (existing vars win). Returns the path or null. */
export function loadDotEnv(cwd: string = process.cwd()): string | null {
  const file = resolve(cwd, '.env');
  if (!existsSync(file)) return null;
  process.loadEnvFile(file);
  return file;
}
