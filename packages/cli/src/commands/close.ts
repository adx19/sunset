import { relative, resolve } from 'node:path';
import pc from 'picocolors';
import {
  BRAND,
  EXIT_ERROR,
  FlagsmithClient,
  completedReport,
  createClosePlan,
  createLlmClient,
  exitCodeFor,
  flagScopes,
  fmtValue,
  loadConfig,
  openAuditLog,
  readKnownIdentities,
  resolveLlmSettings,
  saveMemo,
  savePlan,
  sdkEvaluator,
  ship,
  writeMemo,
  type AuditLog,
  type ClosePlan,
  type FlagEvaluator,
  type LlmClient,
  type ShipResult,
} from '@sunset/core';
import {
  approvalGate,
  oneLineJson,
  renderBeforeAfter,
  renderCompactMemo,
  renderSteps,
  terminalAsk,
  type Ask,
} from '../approve.js';
import { WIDTH, wrap } from '../render/assess.js';
import { errorMessage, resolveAndAssess, selectExperiment, type AssessDeps } from './assess.js';

export interface CloseOptions {
  dryRun?: boolean;
  offline?: boolean;
  json?: boolean;
  refresh?: boolean;
}

export interface CloseDeps extends AssessDeps {
  /** null = template memo (say why in `llmUnavailable`). */
  llm: LlmClient | null;
  llmUnavailable?: string;
  /** undefined = no terminal: a live close is refused (there is no --yes). */
  ask?: Ask;
  /** Built only when the writes went through (dry runs never touch the SDK). */
  makeEvaluator: (feature: string) => FlagEvaluator;
  knownIdentities: () => string[];
  audit?: (plan: ClosePlan) => AuditLog;
  /** Strings kept out of the audit log (keys). */
  secrets?: string[];
}

const line = (c: ReturnType<typeof pc.createColors>) => c.dim('─'.repeat(WIDTH));

/**
 * `close <experiment>`: assess → memo → plan → gate (type the winner) → ship → verify → summary.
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

  try {
    // 1. Verdict, exactly as `assess` computes it (cached results unless --refresh).
    const a = await resolveAndAssess(query, { refresh: opts.refresh, json: opts.json }, deps);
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
      say(c.dim(`memo: template prose (${memo.source.fallbackReason ?? 'no LLM'})`));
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
    say(renderSteps(plan, c).join('\n'));
    say(c.dim(`Plan ${plan.id}: ${rel(planPath)} (expires ${plan.expiresAt})`));
    say(line(c));

    if (opts.dryRun) {
      say(`${c.bold('Dry run: nothing was changed.')} Run without --dry-run to approve and ship.`);
      return finish(0);
    }
    if (!deps.ask) {
      say(
        c.red(
          `Approval needs an interactive terminal (there is no --yes for writes). Nothing was changed.`,
        ),
      );
      return finish(EXIT_ERROR, { approved: false });
    }

    // 5. Gate #1: the human types the winner.
    const audit = (
      deps.audit ??
      ((p: ClosePlan) =>
        openAuditLog({
          planId: p.id,
          experimentId: p.experimentId,
          cwd,
          secrets: deps.secrets ?? [],
        }))
    )(plan);
    const gate = await approvalGate(plan, deps.ask, c);
    audit.write({
      action: gate.approved ? 'approve' : 'decline',
      detail: {
        typed: gate.typed,
        expected: plan.winner.slug,
        verdict: verdict.kind,
        winner: plan.winner.key,
        snapshotHash: verdict.snapshotHash,
        memo: rel(memoPath),
        plan: rel(planPath),
      },
    });
    json.approved = gate.approved;
    if (!gate.approved) {
      say(
        c.yellow(
          gate.typed === null
            ? 'Cancelled. Nothing was changed.'
            : `"${gate.typed.trim()}" is not "${plan.winner.slug}". Nothing was changed.`,
        ),
      );
      return finish(EXIT_ERROR);
    }
    say(c.green(`Approved by ${audit.actor}.`));

    // 6. Ship + verify.
    const result = await ship(plan, {
      client: deps.client,
      audit,
      evaluator: deps.makeEvaluator(plan.flag.name),
      knownIdentities: deps.knownIdentities(),
      config: a.config,
      cwd,
      now: () => (deps.now ? deps.now : new Date()),
      progress: (l) => say(l.startsWith('✓') ? c.green(l) : c.dim(l)),
    });
    json.result = result;
    say(line(c));
    say(renderShipResult(plan, result, rel(audit.path), c).join('\n'));
    return finish(result.ok ? 0 : EXIT_ERROR);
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
      `${plan.experimentName} is completed and ${plan.flag.name} serves ${plan.winner.display} to everyone.`,
      c.dim(`Audit log: ${auditPath}`),
      c.dim(
        `Next: code cleanup + pull request (keep ${plan.winner.display}, delete ${plan.losers.map((l) => l.display).join(', ')}).`,
      ),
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

export async function closeCommand(query: string, opts: CloseOptions): Promise<void> {
  let client: FlagsmithClient;
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
    client = FlagsmithClient.fromConfig(config);
  } catch (e) {
    const msg = errorMessage(e);
    if (opts.json) process.stdout.write(`${JSON.stringify({ error: msg })}\n`);
    else console.error(pc.red(msg));
    process.exitCode = EXIT_ERROR;
    return;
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
  process.exitCode = await runClose(query, opts, {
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
    secrets: [
      config.FLAGSMITH_ADMIN_API_KEY,
      config.FLAGSMITH_SERVER_KEY,
      config.FLAGSMITH_ENVIRONMENT_KEY,
      config.GROQ_API_KEY ?? '',
      config.GITHUB_TOKEN ?? '',
    ],
  });
}
