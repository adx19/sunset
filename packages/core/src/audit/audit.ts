import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { BRAND } from '../brand.js';
import { flagStateSchema } from '../flagsmith/schemas.js';

/** `.<slug>/audit.jsonl`: one JSON object per line, append-only. */
export const AUDIT_FILE = join(`.${BRAND.slug}`, 'audit.jsonl');

export const auditActionSchema = z.enum([
  'approve',
  'decline',
  'freeze-evidence',
  'rollout',
  'complete',
  'update-flag',
  'verify',
  'abort',
  /** Phase 4: codemod + verify gate on the cleanup branch. */
  'cleanup',
  'pull-request',
  'archive',
]);
export type AuditAction = z.infer<typeof auditActionSchema>;

export const auditEntrySchema = z.object({
  ts: z.string(),
  planId: z.string(),
  experimentId: z.number(),
  /** git user.name (else the OS user). */
  actor: z.string(),
  action: auditActionSchema,
  /** Writes only; secrets removed. */
  request: z
    .object({ method: z.string(), path: z.string(), body: z.unknown().optional() })
    .optional(),
  responseStatus: z.number().nullable().optional(),
  before: flagStateSchema.optional(),
  after: flagStateSchema.optional(),
  /** Action-specific details (what was typed, snapshot hash, verify counts, error text…). */
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

const SECRET_KEY = /(key|token|secret|password|authorization|cookie)/i;
/** Values that look like credentials by prefix (server keys, Groq, GitHub). */
const SECRET_VALUE = /^(ser\.|gsk_|ghp_|gho_|github_pat_)/;

/** Replaces each known secret (env key, admin key, server key…) inside a string. */
export function scrub(text: string, secrets: string[], mask = '[redacted]'): string {
  let out = text;
  for (const s of secrets)
    if (s) out = out.split(s).join(mask).split(encodeURIComponent(s)).join(mask);
  return out;
}

/** Deep copy: secret-named keys, secret-looking values and known secrets → "[redacted]". */
export function redact(value: unknown, secrets: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        SECRET_KEY.test(k) && typeof v !== 'object' ? '[redacted]' : redact(v, secrets),
      ]),
    );
  if (typeof value === 'string')
    return SECRET_VALUE.test(value) ? '[redacted]' : scrub(value, secrets);
  return value;
}

/** git user.name, else the OS user name. */
export function gitActor(cwd: string = process.cwd()): string {
  try {
    const name = execFileSync('git', ['config', 'user.name'], { cwd, encoding: 'utf8' }).trim();
    if (name) return name;
  } catch {
    // not a repo / git missing
  }
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

export interface AuditLog {
  readonly path: string;
  readonly actor: string;
  write(entry: Omit<AuditEntry, 'ts' | 'actor' | 'planId' | 'experimentId'>): AuditEntry;
}

export interface AuditLogOptions {
  planId: string;
  experimentId: number;
  cwd?: string;
  actor?: string;
  /** Strings never written verbatim (the environment key in paths becomes `{env}`, others `[redacted]`). */
  secrets?: string[];
  now?: () => Date;
}

/** Appends one line per call; requests are redacted and secrets scrubbed from paths. */
export function openAuditLog(o: AuditLogOptions): AuditLog {
  const path = resolve(o.cwd ?? process.cwd(), AUDIT_FILE);
  const actor = o.actor ?? gitActor(o.cwd);
  const now = o.now ?? (() => new Date());
  const secrets = o.secrets ?? [];
  return {
    path,
    actor,
    write(e) {
      const entry = auditEntrySchema.parse({
        ts: now().toISOString(),
        planId: o.planId,
        experimentId: o.experimentId,
        actor,
        ...e,
        ...(e.request && {
          request: {
            method: e.request.method,
            path: scrub(e.request.path, secrets, '{env}'),
            ...(e.request.body !== undefined && { body: redact(e.request.body, secrets) }),
          },
        }),
        ...(e.detail && { detail: redact(e.detail, secrets) as Record<string, unknown> }),
      });
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify(entry)}\n`);
      return entry;
    },
  };
}

export function readAuditLog(cwd: string = process.cwd()): AuditEntry[] {
  const path = resolve(cwd, AUDIT_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => auditEntrySchema.parse(JSON.parse(l)));
}
