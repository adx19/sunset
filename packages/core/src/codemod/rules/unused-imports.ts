import type { ImportDeclaration, SourceFile } from 'ts-morph';
import type { RuleContext } from '../edit.js';
import { usedNames } from './usage.js';

/** Local names bound by an import declaration. */
function importedNames(decl: ImportDeclaration): string[] {
  const names: string[] = [];
  const def = decl.getDefaultImport();
  if (def) names.push(def.getText());
  const ns = decl.getNamespaceImport();
  if (ns) names.push(ns.getText());
  for (const s of decl.getNamedImports())
    names.push((s.getAliasNode() ?? s.getNameNode()).getText());
  return names;
}

/** Imports that are unused in a file (computed before the codemod runs, so they are left alone). */
export function unusedImports(sf: SourceFile): Set<string> {
  const used = usedNames(sf);
  const out = new Set<string>();
  for (const decl of sf.getImportDeclarations()) {
    for (const n of importedNames(decl)) if (!used.has(n)) out.add(n);
  }
  return out;
}

/**
 * Removes imports that the codemod made unused. Imports that were already unused, and side-effect
 * imports (`import './styles.css'`), are not touched.
 */
export function removeUnusedImports(
  sf: SourceFile,
  alreadyUnused: ReadonlySet<string>,
  ctx: RuleContext,
): boolean {
  const used = usedNames(sf);
  let changed = false;
  for (const decl of sf.getImportDeclarations()) {
    const dead = (n: string) => !used.has(n) && !alreadyUnused.has(n);
    const names = importedNames(decl);
    if (names.length === 0 || !names.some(dead)) continue;
    ctx.record('unused-imports', decl);
    changed = true;
    if (names.every(dead)) {
      decl.remove();
      continue;
    }
    for (const s of decl.getNamedImports()) {
      if (dead((s.getAliasNode() ?? s.getNameNode()).getText())) s.remove();
    }
    const def = decl.getDefaultImport();
    if (def && dead(def.getText())) decl.removeDefaultImport();
    const ns = decl.getNamespaceImport();
    if (ns && dead(ns.getText())) decl.removeNamespaceImport();
  }
  return changed;
}
