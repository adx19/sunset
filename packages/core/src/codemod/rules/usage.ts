import { Node, SyntaxKind, type SourceFile } from 'ts-morph';

/**
 * Identifier texts used in a file as values or types, outside import declarations and outside
 * `skip` (a declaration's own range). Property names (`a.name`, `{name: 1}`, `<X name="" />`) are
 * not uses. Shadowing is ignored, which can only keep a declaration that could have gone.
 */
export function usedNames(
  sf: SourceFile,
  skip?: { start: number; end: number },
): Map<string, number> {
  const used = new Map<string, number>();
  for (const id of sf.getDescendantsOfKind(SyntaxKind.Identifier)) {
    const p = id.getParent();
    if (!p) continue;
    if (skip && id.getStart() >= skip.start && id.getEnd() <= skip.end) continue;
    if (p.getFirstAncestorByKind(SyntaxKind.ImportDeclaration) || Node.isImportDeclaration(p))
      continue;
    if (Node.isPropertyAccessExpression(p) && p.getNameNode() === id) continue;
    if (Node.isPropertyAssignment(p) && p.getNameNode() === id) continue;
    if (Node.isJsxAttribute(p) && p.getNameNode() === id) continue;
    if (Node.isQualifiedName(p) && p.getRight() === id) continue;
    if (Node.isPropertySignature(p) && p.getNameNode() === id) continue;
    if (Node.isMethodDeclaration(p) && p.getNameNode() === id) continue;
    if (Node.isPropertyDeclaration(p) && p.getNameNode() === id) continue;
    const text = id.getText();
    used.set(text, (used.get(text) ?? 0) + 1);
  }
  return used;
}
