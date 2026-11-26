import { Node, SyntaxKind, type SourceFile, type Statement } from 'ts-morph';
import { removeDeclaration, removeStatement, type RuleContext } from '../edit.js';
import { usedNames } from './usage.js';

interface TopLevel {
  name: string;
  node: Node; // the declaration to remove
  stmt: Statement;
}

function topLevel(sf: SourceFile): TopLevel[] {
  const out: TopLevel[] = [];
  for (const stmt of sf.getStatements()) {
    if (Node.isVariableStatement(stmt)) {
      if (stmt.isExported()) continue;
      for (const d of stmt.getDeclarations()) {
        const n = d.getNameNode();
        if (Node.isIdentifier(n)) out.push({ name: n.getText(), node: d, stmt });
      }
    } else if (
      Node.isFunctionDeclaration(stmt) ||
      Node.isClassDeclaration(stmt) ||
      Node.isInterfaceDeclaration(stmt) ||
      Node.isTypeAliasDeclaration(stmt) ||
      Node.isEnumDeclaration(stmt)
    ) {
      const name = stmt.getName();
      if (name && !stmt.isExported() && !stmt.isDefaultExport())
        out.push({ name, node: stmt, stmt });
    }
  }
  return out;
}

function isUnused(sf: SourceFile, t: TopLevel): boolean {
  const used = usedNames(sf, { start: t.node.getStart(), end: t.node.getEnd() });
  return !used.has(t.name) && !exportedByName(sf, t.name);
}

function exportedByName(sf: SourceFile, name: string): boolean {
  return (
    sf
      .getExportDeclarations()
      .some((d) => d.getNamedExports().some((e) => e.getNameNode().getText() === name)) ||
    sf.getExportAssignments().some((a) => a.getExpression().getText() === name)
  );
}

/** Non-exported top-level names that are unused before the codemod runs (left alone). */
export function unusedDeclarations(sf: SourceFile): Set<string> {
  return new Set(
    topLevel(sf)
      .filter((t) => isUnused(sf, t))
      .map((t) => t.name),
  );
}

/** Initializers that can be dropped without losing a side effect. */
function droppable(node: Node): boolean {
  if (!Node.isVariableDeclaration(node)) return true;
  const init = node.getInitializer();
  if (!init) return true;
  return isStatic(init);
}

function isStatic(n: Node): boolean {
  if (
    Node.isLiteralExpression(n) ||
    Node.isIdentifier(n) ||
    Node.isArrowFunction(n) ||
    Node.isFunctionExpression(n) ||
    Node.isClassExpression(n) ||
    n.getKind() === SyntaxKind.TrueKeyword ||
    n.getKind() === SyntaxKind.FalseKeyword ||
    n.getKind() === SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (
    Node.isAsExpression(n) ||
    Node.isSatisfiesExpression(n) ||
    Node.isParenthesizedExpression(n)
  ) {
    return isStatic(n.getExpression());
  }
  if (Node.isObjectLiteralExpression(n)) {
    return n
      .getProperties()
      .every((p) =>
        Node.isPropertyAssignment(p)
          ? isStatic(p.getInitializerOrThrow())
          : Node.isShorthandPropertyAssignment(p) || Node.isMethodDeclaration(p),
      );
  }
  if (Node.isArrayLiteralExpression(n)) return n.getElements().every(isStatic);
  if (Node.isPropertyAccessExpression(n)) return isStatic(n.getExpression());
  if (Node.isJsxElement(n) || Node.isJsxSelfClosingElement(n) || Node.isJsxFragment(n)) return true;
  return false;
}

/**
 * Top-level, non-exported declarations the codemod made unused (a variant map, a helper only the
 * losing branch called) → removed with their comments. Declarations that were already unused stay.
 */
export function removeUnusedDeclarations(
  sf: SourceFile,
  alreadyUnused: ReadonlySet<string>,
  ctx: RuleContext,
): boolean {
  for (const t of topLevel(sf)) {
    if (alreadyUnused.has(t.name) || !isUnused(sf, t) || !droppable(t.node)) continue;
    ctx.record('unused-declarations', t.node);
    if (Node.isVariableDeclaration(t.node)) removeDeclaration(t.node);
    else removeStatement(t.stmt);
    return true; // nodes moved: let the caller rescan
  }
  return false;
}
