import { diffLines } from 'diff';
import { Node, SyntaxKind, type Project, type SourceFile } from 'ts-morph';
import { basename, extname, isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { evaluate, isKnown, transparentParent, type Known, type Static } from './evaluate.js';
import { commentTerms, commentsToReview } from './comments.js';
import { lineOf, snippetOf, type Rule, type RuleContext } from './edit.js';
import { detectStyle, formatText } from './format.js';
import { bindingCleanup } from './rules/binding-cleanup.js';
import { referencedFiles, removeDeadFiles } from './rules/dead-files.js';
import { exposureCall } from './rules/exposure-call.js';
import { ifStatement } from './rules/if-statement.js';
import { jsxContainer, unwrapJsxContainer } from './rules/jsx-container.js';
import { logicalAnd } from './rules/logical-and.js';
import { switchStatement } from './rules/switch.js';
import { ternary } from './rules/ternary.js';
import { removeUnusedDeclarations, unusedDeclarations } from './rules/unused-declarations.js';
import { removeUnusedImports, unusedImports } from './rules/unused-imports.js';
import { tidyValue, variantMap } from './rules/variant-map.js';
import {
  ANALYTICS_CALLS,
  calleeName,
  scanFiles,
  siteCount,
  type Read,
  type Scan,
} from './sites.js';
import {
  CodemodError,
  type AppliedRule,
  type CodemodInput,
  type CodemodReport,
  type CodemodResult,
  type FileChange,
  type KeptAnalytics,
  type UnhandledSite,
} from './types.js';

/** Order matters only for readability: each rule checks a different consumer of the value. */
const RULES: Rule[] = [ifStatement, ternary, switchStatement, variantMap, logicalAnd, jsxContainer];
const MAX_PASSES = 500;

export interface ApplyOptions {
  /** Absolute repo root; reported paths are relative to it, deletions only under `<repo>/src`. */
  repoPath: string;
  /** Repo files outside the TS project, searched before a file is deleted. */
  extraTexts?: { path: string; text: string }[];
  /** Run prettier on touched files (default true). */
  format?: boolean;
  /** Look for the repo's prettier config on disk (false for in-memory projects). */
  useRepoPrettierConfig?: boolean;
}

export function knownFromInput(input: CodemodInput): Known {
  const entries = Object.entries(input.keyToValue);
  const winners = entries.filter(([, v]) => v === input.winnerValue);
  if (winners.length !== 1) {
    throw new CodemodError(
      `winner value '${input.winnerValue}' must match exactly one variant of ${input.flagKey} (found ${winners.length})`,
    );
  }
  const values = new Set(entries.map(([, v]) => v));
  for (const l of input.loserValues) {
    if (!values.has(l))
      throw new CodemodError(`loser value '${l}' is not a variant of ${input.flagKey}`);
    if (l === input.winnerValue) throw new CodemodError(`'${l}' is both the winner and a loser`);
  }
  return {
    flagKey: input.flagKey,
    winnerValue: input.winnerValue,
    winnerKey: winners[0]![0],
    enabled: input.enabled ?? true,
    values,
    keys: new Set(entries.map(([k]) => k)),
  };
}

function staticOf(read: Read, known: Known): Static {
  if (read.kind === 'value') return { t: 'string', v: known.winnerValue, origin: 'value' };
  if (read.kind === 'variant') return { t: 'string', v: known.winnerKey, origin: 'variant' };
  return { t: 'bool', v: known.enabled };
}

/**
 * Rewrites the project in memory so the winner's code is all that is left. Nothing is written to
 * disk: the result lists each changed file's before/after (after = null: deleted).
 */
export async function applyCodemod(
  project: Project,
  input: CodemodInput,
  opts: ApplyOptions,
): Promise<CodemodResult> {
  const known = knownFromInput(input);
  // in-memory projects use posix paths ('/repo'), so an absolute path is taken as is
  const absRoot = isAbsolute(opts.repoPath) ? opts.repoPath : resolvePath(opts.repoPath);
  const root = absRoot.replace(/\\/g, '/').replace(/\/$/, '');
  const rel = (sf: SourceFile) => relative(root, sf.getFilePath()).replace(/\\/g, '/');
  const inRepo = (sf: SourceFile) => {
    const p = sf.getFilePath();
    return p.startsWith(root + '/') && !p.includes('/node_modules/') && !sf.isDeclarationFile();
  };
  const files = () => project.getSourceFiles().filter(inRepo);

  const originals = new Map<string, string>();
  const alreadyUnusedImports = new Map<string, Set<string>>();
  const alreadyUnusedDecls = new Map<string, Set<string>>();
  for (const sf of files()) {
    originals.set(sf.getFilePath(), sf.getFullText());
    alreadyUnusedImports.set(sf.getFilePath(), unusedImports(sf));
    alreadyUnusedDecls.set(sf.getFilePath(), unusedDeclarations(sf));
  }
  const referencedBefore = referencedFiles(files());
  const deleted = new Map<string, string>(); // path → rel

  const applied: AppliedRule[] = [];
  const ctx: RuleContext = {
    known,
    sites: new Map(),
    edited: false,
    record(rule, node) {
      const sf = Node.isSourceFile(node) ? node : node.getSourceFile();
      applied.push({ rule, file: rel(sf), line: Node.isSourceFile(node) ? 1 : lineOf(node) });
    },
    rel,
  };

  const sitesFound = siteCount(scanFiles(files(), known));
  const failures = new Map<Node, string>();
  let finalScan: Scan | undefined;

  for (let pass = 0; ; pass++) {
    if (pass > MAX_PASSES) throw new CodemodError('codemod did not converge');
    const scan = scanFiles(files(), known);
    ctx.sites = new Map(scan.reads.map((r) => [r.node, staticOf(r, known)]));
    failures.clear();

    let changed = false;
    for (const read of scan.reads) {
      if (read.node.wasForgotten()) continue;
      const outcome = resolveRead(read.node, ctx.sites.get(read.node)!, ctx);
      if (outcome === true) {
        changed = true;
        break; // nodes moved: rescan
      }
      failures.set(read.node, outcome);
    }
    if (changed) continue;
    if (exposureCall(scan, ctx) || bindingCleanup(scan, ctx)) continue;

    let tidied = false;
    for (const sf of files()) {
      const path = sf.getFilePath();
      if (
        removeUnusedDeclarations(sf, alreadyUnusedDecls.get(path) ?? new Set(), ctx) ||
        removeUnusedImports(sf, alreadyUnusedImports.get(path) ?? new Set(), ctx)
      ) {
        tidied = true;
        break;
      }
    }
    if (tidied) continue;
    const srcDir = `${root}/src`;
    const deadOpts = { srcDir, extraTexts: opts.extraTexts ?? [] };
    if (
      removeDeadFiles(project, files(), referencedBefore, deadOpts, ctx, (sf) =>
        deleted.set(sf.getFilePath(), rel(sf)),
      )
    ) {
      continue;
    }
    finalScan = scan;
    break;
  }

  const unhandled: UnhandledSite[] = [];
  const pushUnhandled = (node: Node, reason: string) =>
    unhandled.push({
      file: rel(node.getSourceFile()),
      line: lineOf(node),
      snippet: snippetOf(node),
      reason,
    });
  const last = finalScan!;
  for (const r of last.reads) pushUnhandled(r.node, failures.get(r.node) ?? 'not resolved');
  for (const p of last.problems) pushUnhandled(p.node, p.reason);
  unhandled.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  const keptAnalytics: KeptAnalytics[] = [];
  for (const sf of files()) {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const name = calleeName(call);
      if (name && ANALYTICS_CALLS.has(name)) {
        keptAnalytics.push({ file: rel(sf), line: lineOf(call), snippet: snippetOf(call) });
      }
    }
  }

  // changed files → prettier (style detected from the originals of the touched files only)
  const touched = files().filter((sf) => sf.getFullText() !== originals.get(sf.getFilePath()));
  let style: Awaited<ReturnType<typeof detectStyle>>;
  if (opts.format !== false && touched.length > 0) {
    style = await detectStyle(
      touched.map((sf) => ({ path: sf.getFilePath(), text: originals.get(sf.getFilePath())! })),
      opts.useRepoPrettierConfig ?? false,
    );
  }
  const changes: FileChange[] = [];
  for (const sf of touched) {
    const before = originals.get(sf.getFilePath())!;
    const after = style
      ? await formatText(sf.getFilePath(), sf.getFullText(), style)
      : sf.getFullText();
    sf.replaceWithText(after);
    if (after !== before) changes.push({ path: rel(sf), before, after });
  }
  for (const [path, relPath] of deleted) {
    changes.push({ path: relPath, before: originals.get(path)!, after: null });
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));

  const terms = commentTerms({
    winner: {
      key: known.winnerKey,
      value: known.winnerValue,
      ...(input.keyToName?.[known.winnerKey] && { name: input.keyToName[known.winnerKey] }),
    },
    losers: Object.entries(input.keyToValue)
      .filter(([k]) => k !== known.winnerKey)
      .map(([key, value]) => ({
        key,
        value,
        ...(input.keyToName?.[key] && { name: input.keyToName[key] }),
      })),
    deletedNames: [...deleted.values()].map((p) => basename(p, extname(p))),
  });
  const staleComments = commentsToReview(files(), terms, rel);

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const c of changes) {
    for (const part of diffLines(c.before, c.after ?? '')) {
      if (part.added) linesAdded += part.count ?? 0;
      if (part.removed) linesRemoved += part.count ?? 0;
    }
  }

  const report: CodemodReport = {
    flagKey: known.flagKey,
    winner: { key: known.winnerKey, value: known.winnerValue },
    sitesFound,
    sitesHandled: Math.max(0, sitesFound - unhandled.length),
    unhandled,
    filesChanged: changes.filter((c) => c.after !== null).map((c) => c.path),
    filesDeleted: changes.filter((c) => c.after === null).map((c) => c.path),
    linesRemoved,
    linesAdded,
    keptAnalytics,
    commentsToReview: staleComments,
    applied,
    formatting:
      style?.source ??
      (touched.length > 0 && opts.format !== false ? 'none (no matching style)' : 'none'),
  };
  return { report, changes };
}

/**
 * Resolves one read: walks up from the read while the value stays known, until a rule consumes it.
 * true = the tree was edited; string = why it can't be handled (nothing was edited).
 */
function resolveRead(start: Node, value: Static, ctx: RuleContext): true | string {
  let cur = start;
  let val = value;
  ctx.edited = false;
  for (let step = 0; step < 100; step++) {
    ctx.reason = undefined;
    let outcome: boolean | Node = false;
    for (const rule of RULES) {
      outcome = rule(cur, val, ctx);
      if (outcome !== false) break;
    }
    if (outcome !== false) {
      ctx.edited = true;
      if (outcome === true || outcome.wasForgotten()) return true;
      const next = evaluate(outcome, ctx.sites, ctx.known);
      if (isKnown(next)) {
        cur = outcome;
        val = next;
        continue;
      }
      if (!unwrapJsxContainer(outcome, ctx) && !outcome.wasForgotten()) tidyValue(outcome, ctx);
      return true;
    }
    if (ctx.reason && !ctx.edited) return ctx.reason;
    const { parent } = transparentParent(cur);
    const climbable =
      !!parent &&
      (Node.isBinaryExpression(parent) ||
        Node.isPrefixUnaryExpression(parent) ||
        Node.isConditionalExpression(parent));
    const up = climbable ? evaluate(parent!, ctx.sites, ctx.known) : undefined;
    if (up && isKnown(up)) {
      cur = parent!;
      val = up;
      continue;
    }
    if (ctx.edited) return true;
    if (up && !isKnown(up) && up.reason) return up.reason;
    return describeConsumer(parent);
  }
  return ctx.edited ? true : 'too deeply nested';
}

function describeConsumer(parent: Node | undefined): string {
  if (!parent) return 'value at top level';
  if (Node.isCallExpression(parent) || Node.isNewExpression(parent))
    return 'value passed to a function';
  if (Node.isJsxExpression(parent)) return 'value passed as a JSX prop';
  if (Node.isVariableDeclaration(parent))
    return 'value stored in a variable the codemod could not follow';
  if (Node.isReturnStatement(parent) || Node.isArrowFunction(parent))
    return 'value returned from a function';
  if (Node.isPropertyAssignment(parent) || Node.isShorthandPropertyAssignment(parent)) {
    return 'value stored in an object';
  }
  if (Node.isPropertyAccessExpression(parent) || Node.isCallExpression(parent.getParent())) {
    return 'value used in a method call';
  }
  if (Node.isBinaryExpression(parent)) {
    return `value used with \`${parent.getOperatorToken().getText()}\` and a non-literal operand`;
  }
  return `value used in a ${parent.getKindName()}`;
}
