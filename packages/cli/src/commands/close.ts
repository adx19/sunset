import { relative, resolve } from 'node:path';
import pc from 'picocolors';
import {
  BRAND,
  cliRun,
  EXIT_ERROR,
  FlagsmithClient,
  completedReport,
  createClosePlan,
  createLlmClient,
  exitCodeFor,
  flagScopes,
  findApprovedPlan,
  fmtValue,
  githubToken,
  loadCleanupRecord,
  loadConfig,
  octokitGitHub,
  readKnownIdentities,
  resolveLlmSettings,
  saveMemo,
  savePlan,
  sdkEvaluator,
  writeMemo,
  type ClosePlan,
  type LlmClient,
  type ShipResult,
} from '@sunset/core';
import {
  oneLineJson,
  renderBeforeAfter,
  renderCompactMemo,
  renderSteps,
  terminalAsk,
} from '../approve.js';
import { WIDTH, wrap } from '../render/assess.js';
import { cleanupStatus } from '../render/cleanup.js';
import { errorMessage, resolveAndAssess, resolveExperiment, selectExperiment } from './assess.js';
import { cleanupApproved } from './clean.js';
import { runApprove, type ApproveDeps } from './approve.js';

export interface CloseOptions {
  dryRun?: boolean;
  offline?: boolean;
  json?: boolean;
  refresh?: boolean;
  /** App repo for the cleanup (default: config `targetRepo`, else the demo). */
  repo?: string;
  /** false (`--no-cleanup`) → stop after the Flagsmith part. */
  cleanup?: boolean;
}

export type CloseDeps = ApproveDeps;

const line = (c: ReturnType<typeof pc.createColors>) => c.dim('─'.repeat(WIDTH));

/**
 * `close <experiment>`: assess → memo → propose (plan) → `runApprove` (gate → ship → verify → cleanup → PR).
 * Exit 0 shipped (or dry run with a plan) · 2 KEEP_RUNNING · 3 INVESTIGATE · 1 error / declined /
 * already completed / ship or verify failed.
 */
export async function runClose(
  query: string,
  opts: CloseOptions,
  deps: CloseDeps,
): Promise<number> {
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s: string) => process.stderr.write(`${s}\n`));
  const c = pc.createColors(deps.color ?? false);
  // With --json, stdout carries only the final JSON; everything human goes to stderr.
  const say = opts.json ? err : out;
  const cwd = deps.cwd ?? process.cwd();
  const rel = (p: string) => relative(cwd, p);
  const json: Record<string, unknown> = { dryRun: Boolean(opts.dryRun) };
  const finish = (code: number, extra: Record<string, unknown> = {}) => {
    if (opts.json) out(JSON.stringify({ ...json, ...extra, exitCode: code }, null, 2));
    return code;
  };

  const wantCleanup = opts.cleanup !== false && deps.github !== undefined;
  const cleanup = async (planId: string, experimentId: number) => {
    const approved = findApprovedPlan(experimentId, { cwd, planId })!;
    say(line(c));
    return cleanupApproved(
      approved,
      { ...(opts.repo && { repo: opts.repo }), dryRun: Boolean(opts.dryRun) },
      { cwd, out: say, c, github: deps.github! },
    );
  };

  try {
    // 0. Already closed by us? The verdict of a shipped experiment is meaningless (its allocations
    //    are now 100/0/0), so the approved plan decides; only the code part can still be missing.
    const exp = await resolveExperiment(query, { json: opts.json }, deps);
    if (exp.status === 'completed') {
      const closed = findApprovedPlan(exp.id, { cwd });
      if (closed) {
        const record = loadCleanupRecord(closed.plan.id, cwd);
        say(
          c.bold(
            `${exp.name} · flag ${exp.feature.name} · closed: shipped ${closed.plan.winner.slug} on ${(closed.shippedAt ?? closed.approvedAt).slice(0, 10)} (plan ${closed.plan.id})`,
          ),
        );
        json.closed = { planId: closed.plan.id, winner: closed.plan.winner };
        if (record || !wantCleanup) {
          say(`Cleanup: ${await cleanupStatus(record, deps.github?.() ?? null)}`);
          return finish(0);
        }
        return finish(await cleanup(closed.plan.id, exp.id));
      }
    }

    // 1. Verdict, exactly as `assess` computes it (cached results unless --refresh).
    const a = await resolveAndAssess(query, { refresh: opts.refresh, json: opts.json }, deps, exp);
    const { snapshot, verdict } = a;
    const w = verdict.winner
      ? (snapshot.variants.find((v) => v.key === verdict.winner!.key)?.display ??
        verdict.winner.key)
      : null;
    json.verdict = verdict;
    say(
      c.bold(
        `${snapshot.experiment.name} · flag ${snapshot.experiment.featureName} · ${verdict.kind.replace('_', ' ')}${w ? ` ${w}` : ''} · snapshot ${verdict.snapshotHash.slice(0, 12)}`,
      ),
    );
    for (const n of a.notes) say(c.yellow(n));

    // Completed elsewhere and the stats no longer name a winner (e.g. shipped: allocations 100/0/0):
    // a memo would explain a meaningless SRM, so stop like `assess` does.
    if (
      snapshot.experiment.status === 'completed' &&
      verdict.kind !== 'SHIP' &&
      verdict.kind !== 'KEEP_CONTROL'
    ) {
      say(
        `Completed outside ${BRAND.name} (no approved plan here): no verdict, nothing to close. ${c.bold('Nothing was changed.')}`,
      );
      return finish(EXIT_ERROR);
    }

    // 2. Memo (LLM prose, code numbers; template on any LLM problem).
    const now = deps.now ?? new Date();
    const memo = await writeMemo({
      snapshot,
      verdict,
      config: a.config,
      llm: deps.llm,
      ...(deps.llmUnavailable && { unavailable: deps.llmUnavailable }),
      now,
    });
    const memoPath = saveMemo(memo, snapshot.experiment.id, now, cwd);
    json.memo = { path: rel(memoPath), source: memo.source, prose: memo.prose };
    if (memo.source.kind === 'template')
      say(
        c.dim(
          wrap(
            `memo: template prose (${memo.source.fallbackReason ?? 'no LLM'})`,
            WIDTH,
            '  ',
          ).join('\n'),
        ),
      );
    say(line(c));
    say(renderCompactMemo(memo, c).join('\n'));
    say(c.dim(`Full memo: ${rel(memoPath)}`));
    say(line(c));

    // 3. Only SHIP / KEEP_CONTROL go further.
    if (verdict.kind !== 'SHIP' && verdict.kind !== 'KEEP_CONTROL') {
      say(
        `${BRAND.cli} close stops here: the verdict is ${verdict.kind.replace('_', ' ')}. ${c.bold('Nothing was changed.')}`,
      );
      return finish(exitCodeFor(verdict.kind));
    }

    // Already completed: no rescue. Show the live state and the manual UI fix; change nothing.
    if (snapshot.experiment.status === 'completed') {
      const state = await deps.client.getFlagState(snapshot.experiment.featureId);
      const winner = snapshot.variants.find((v) => v.key === verdict.winner!.key)!;
      say(
        completedReport({
          experimentName: snapshot.experiment.name,
          flagName: snapshot.experiment.featureName,
          state,
          variants: snapshot.variants,
          winner,
        }).join('\n'),
      );
      say(
        c.dim(
          `No approved ${BRAND.name} plan for this experiment, so there is no code cleanup either (it only uses a winner a human approved).`,
        ),
      );
      say(c.bold('Nothing was changed.'));
      return finish(EXIT_ERROR, { alreadyCompleted: true, state });
    }

    // 4. Plan (reads the live flag state for "before").
    const plan = await createClosePlan(deps.client, snapshot, verdict, { now });
    const planPath = savePlan(plan, cwd);
    json.plan = plan;
    json.planPath = rel(planPath);
    say(renderBeforeAfter(plan, c).join('\n'));
    say('');
    say(renderSteps(plan, c, { command: 'close', cleanup: wantCleanup }).join('\n'));
    say(c.dim(`Plan ${plan.id}: ${rel(planPath)} (expires ${plan.expiresAt})`));
    say(line(c));

    if (opts.dryRun) {
      say(`${c.bold('Dry run: nothing was changed.')} Run without --dry-run to approve and ship.`);
      return finish(0);
    }
    // 5–7. The same path as `approve <planId>`: gate → ship → verify → cleanup → PR.
    return finish(
      await runApprove(
        plan.id,
        {
          ...(opts.repo && { repo: opts.repo }),
          ...(opts.cleanup === false && { cleanup: false }),
          ...(opts.json && { json: true }),
        },
        deps,
        { assessed: a, memoPath, json },
      ),
    );
  } catch (e) {
    const msg = errorMessage(e);
    if (opts.json) out(JSON.stringify({ ...json, error: msg, exitCode: EXIT_ERROR }));
    else err(c.red(msg));
    return EXIT_ERROR;
  }
}

/** Summary after ship: the "✓ 100/100" line, or a loud failure with state and manual fix. */
export function renderShipResult(
  plan: ClosePlan,
  r: ShipResult,
  auditPath: string,
  c: ReturnType<typeof pc.createColors>,
  cleanupFollows = false,
): string[] {
  const val = fmtValue(plan.winner.value);
  if (r.ok && r.verify)
    return [
      c.green(
        c.bold(
          `✓ ${r.verify.passed}/${r.verify.total} identities now get ${plan.winner.slug} (${val})`,
        ),
      ),
      c.dim(
        `  ${r.verify.random} new random identities + ${r.verify.known} simulated ones, evaluated with the server key`,
      ),
      `${plan.experimentName === plan.flag.name ? 'The experiment' : `The experiment ${plan.experimentName}`} is completed and the flag ${plan.flag.name} now serves ${plan.winner.display} to everyone.`,
      c.dim(`Audit log: ${auditPath}`),
      ...(cleanupFollows
        ? []
        : [
            c.dim(
              `Next: ${cliRun(`clean ${plan.flag.name}`)} (keep ${plan.winner.display}, delete ${plan.losers.map((l) => l.display).join(', ')}, open a pull request).`,
            ),
          ]),
    ];
  const variants = [plan.winner, ...plan.losers];
  const out = [
    c.red(c.bold(`✗ ${BRAND.cli} close FAILED at "${r.failedAt}": ${r.error}`)),
    `Done before the failure: ${r.done.length ? r.done.join(' → ') : 'nothing'}`,
  ];
  const fr = r.failedRequest;
  if (fr)
    out.push(
      ...wrap(
        `Request: ${fr.method} ${fr.path}${fr.body ? ` ${oneLineJson(fr.body)}` : ''}`,
        WIDTH,
        '  ',
      ).map((l) => c.cyan(l)),
    );
  if (r.verify && !r.verify.ok) {
    out.push(c.red(`${r.verify.passed}/${r.verify.total} identities get ${val}. Wrong or failed:`));
    // Up to 10 of each kind, so both the random and the simulated identities show up.
    const bad = [
      ...r.verify.mismatches.map((m) => ({
        id: m.identity,
        kind: m.kind,
        what: `got ${m.got === undefined ? 'nothing' : fmtValue(m.got)}`,
      })),
      ...r.verify.errors.map((e) => ({ id: e.identity, kind: e.kind, what: `error: ${e.error}` })),
    ];
    const shown = [
      ...bad.filter((b) => b.kind === 'random').slice(0, 10),
      ...bad.filter((b) => b.kind === 'known').slice(0, 10),
    ];
    for (const b of shown) out.push(c.red(`  ${b.id} (${b.kind}) ${b.what}`));
    if (bad.length > shown.length)
      out.push(
        c.red(`  … and ${bad.length - shown.length} more (first 20 of each in the audit log)`),
      );
  }
  if (r.state) {
    out.push(`Current state of ${plan.flag.name}:`);
    for (const s of flagScopes(r.state, variants, plan.experimentSegmentId))
      out.push(
        `  ${s.label}: ${s.split.map((x) => `${x.display} ${x.weight}%`).join(' · ')}${s.enabled ? '' : ' (disabled)'}`,
      );
  } else out.push(c.red('Current flag state could not be read.'));
  out.push(
    c.bold('What to do:'),
    ...r.manualFix.map((l) => `  ${l}`),
    c.dim(`Audit log: ${auditPath}`),
  );
  return out;
}

/** Live dependencies for `close` and `approve` (Flagsmith, LLM, terminal, SDK, GitHub); null = config error (printed). */
export function liveApproveDeps(opts: { json?: boolean; offline?: boolean }): ApproveDeps | null {
  let client: FlagsmithClient;
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
    client = FlagsmithClient.fromConfig(config);
  } catch (e) {
    const msg = errorMessage(e);
    if (opts.json)
      process.stdout.write(`${JSON.stringify({ error: msg })}
`);
    else console.error(pc.red(msg));
    process.exitCode = EXIT_ERROR;
    return null;
  }
  let llm: LlmClient | null = null;
  let llmUnavailable: string | undefined;
  try {
    llm = createLlmClient(resolveLlmSettings(config, { offline: Boolean(opts.offline) }));
  } catch (e) {
    llmUnavailable = (e as Error).message;
  }
  const interactive = Boolean(
    process.stdin.isTTY && (opts.json ? process.stderr.isTTY : process.stdout.isTTY),
  );
  const identitiesFile = resolve(
    config.VERIFY_IDENTITIES_FILE ?? `../${BRAND.slug}-demo/traffic/.identities.json`,
  );
  return {
    client,
    color: pc.isColorSupported,
    llm,
    ...(llmUnavailable && { llmUnavailable }),
    ...(interactive && {
      select: selectExperiment,
      ask: terminalAsk(opts.json ? process.stderr : process.stdout),
    }),
    makeEvaluator: (feature) =>
      sdkEvaluator({
        serverKey: config.FLAGSMITH_SERVER_KEY,
        apiUrl: config.FLAGSMITH_API_URL,
        feature,
      }),
    knownIdentities: () => readKnownIdentities(identitiesFile),
    github: () => {
      const t = config.GITHUB_TOKEN ?? githubToken();
      return t ? octokitGitHub(t) : null;
    },
    secrets: [
      config.FLAGSMITH_ADMIN_API_KEY,
      config.FLAGSMITH_SERVER_KEY,
      config.FLAGSMITH_ENVIRONMENT_KEY,
      config.GROQ_API_KEY ?? '',
      config.GITHUB_TOKEN ?? '',
    ],
  };
}

export async function closeCommand(query: string, opts: CloseOptions): Promise<void> {
  const deps = liveApproveDeps(opts);
  if (deps) process.exitCode = await runClose(query, opts, deps);
}
