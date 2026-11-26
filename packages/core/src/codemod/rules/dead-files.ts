import { basename, extname } from 'node:path';
import { Node, type Project, type SourceFile } from 'ts-morph';
import type { RuleContext } from '../edit.js';

/** Files that another file references (computed before the codemod runs). */
export function referencedFiles(files: SourceFile[]): Set<string> {
  const out = new Set<string>();
  for (const sf of files) {
    if (sf.getReferencingSourceFiles().some((r) => r !== sf)) out.add(sf.getFilePath());
  }
  return out;
}

export interface DeadFileOptions {
  /** Absolute path of the folder files may be deleted from (`<repo>/src`). */
  srcDir: string;
  /** Repo files outside the TS project (html, json, scripts…), searched for the file's name. */
  extraTexts: { path: string; text: string }[];
}

/**
 * A file under `src/` that was imported before the codemod and is no longer referenced by any file
 * (nor mentioned in a module path in the repo's other files) → deleted. Entry points and files
 * that were already unreferenced stay.
 */
export function removeDeadFiles(
  project: Project,
  files: SourceFile[],
  referencedBefore: ReadonlySet<string>,
  opts: DeadFileOptions,
  ctx: RuleContext,
  onDelete: (sf: SourceFile) => void,
): boolean {
  const srcDir = opts.srcDir.replace(/\\/g, '/').replace(/\/?$/, '/');
  for (const sf of files) {
    if (sf.wasForgotten()) continue;
    const path = sf.getFilePath();
    if (!path.startsWith(srcDir) || sf.isDeclarationFile()) continue;
    if (!referencedBefore.has(path)) continue;
    if (sf.getReferencingSourceFiles().some((r) => r !== sf)) continue;
    if (hasSideEffects(sf)) continue;
    const stem = basename(path, extname(path));
    const pattern = new RegExp(`['"\`][^'"\`]*\\b${escape(stem)}(\\.[jt]sx?)?['"\`]`);
    if (opts.extraTexts.some((t) => pattern.test(t.text))) continue;
    ctx.record('dead-files', sf);
    onDelete(sf);
    project.removeSourceFile(sf);
    return true;
  }
  return false;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Top-level code that runs on import (`init()`, `x.y = 1`): such a module is never deleted. */
function hasSideEffects(sf: SourceFile): boolean {
  return sf.getStatements().some((s) => Node.isExpressionStatement(s) || Node.isIfStatement(s));
}
