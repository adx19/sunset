import { Node, SyntaxKind, type VariableDeclaration } from 'ts-morph';
import { knownLiteralProblem, transparentParent, unwrap, type Static } from '../evaluate.js';
import {
  isNonNullable,
  removeDeclaration,
  removeStatement,
  replaceRange,
  type RuleContext,
} from '../edit.js';
import { refsOf } from '../sites.js';

/**
 * `{control: A, Variant_1: B, Variant_2: C}[flag.variant]` → `B`.
 * Indexed by `.variant` the winner *key* is looked up; by `.value`, the winner *value*.
 * Every key of the map must be a key/value of the flag (else reported). Then:
 * `B ?? Fallback` → `B` when B can't be nullish; `const Alias = B` is inlined; the map is deleted
 * once nothing references it.
 */
export function variantMap(cur: Node, value: Static, ctx: RuleContext): boolean | Node {
  const { parent, child } = transparentParent(cur);
  if (!parent || !Node.isElementAccessExpression(parent)) return false;
  if (parent.getArgumentExpression() !== child) return false;
  if (value.t !== 'string') return false;

  const resolved = resolveMap(parent.getExpression());
  if (!resolved) {
    ctx.reason = `indexes \`${parent.getExpression().getText()}\`, which is not a const object literal`;
    return false;
  }
  const { obj, decl } = resolved;
  const entries = new Map<string, Node>();
  for (const prop of obj.getProperties()) {
    if (Node.isPropertyAssignment(prop)) {
      const nameNode = prop.getNameNode();
      if (Node.isComputedPropertyName(nameNode)) {
        ctx.reason = 'variant map has a computed key';
        return false;
      }
      const name = Node.isStringLiteral(nameNode) ? nameNode.getLiteralValue() : nameNode.getText();
      entries.set(name, prop.getInitializerOrThrow());
    } else if (Node.isShorthandPropertyAssignment(prop)) {
      entries.set(prop.getName(), prop.getNameNode());
    } else {
      ctx.reason = `variant map has a ${prop.getKindName()}`;
      return false;
    }
  }
  if (value.origin) {
    for (const k of entries.keys()) {
      const problem = knownLiteralProblem(k, value.origin, ctx.known);
      if (problem) {
        ctx.reason = `variant map key '${k}' is not a ${value.origin === 'value' ? 'value' : 'variant key'} of ${ctx.known.flagKey}`;
        return false;
      }
    }
  }

  const entry = entries.get(value.v);
  let replacement: Node | undefined;
  if (!entry) {
    // missing key → undefined; only handled with a fallback
    const { parent: outer, child: access } = transparentParent(parent);
    if (!isFallback(outer, access) || !Node.isBinaryExpression(outer)) {
      ctx.reason = `variant map has no entry for '${value.v}' and no fallback`;
      return false;
    }
    ctx.record('variant-map', parent);
    replacement = replaceRange(outer, outer.getRight().getText());
  } else {
    const simple = Node.isIdentifier(entry) || Node.isLiteralExpression(entry);
    const otherUses = decl ? refsOf(decl.getNameNode()).length : 0;
    if (!simple && otherUses > 1) {
      ctx.reason = 'variant map entry is not a plain name and the map is used elsewhere';
      return false;
    }
    ctx.record('variant-map', parent);
    replacement = replaceRange(parent, entry.getText());
  }

  if (
    decl &&
    !decl.wasForgotten() &&
    refsOf(decl.getNameNode()).length === 0 &&
    !decl.isExported()
  ) {
    removeDeclaration(decl);
  }
  // the driver continues from the entry: `{'Buy'}` → text, `B ?? A` → `B`, alias inlining
  return replacement && !replacement.wasForgotten() ? replacement : true;
}

function isFallback(outer: Node | undefined, child: Node): boolean {
  if (!outer || !Node.isBinaryExpression(outer) || outer.getLeft() !== child) return false;
  const op = outer.getOperatorToken().getKind();
  return op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken;
}

function resolveMap(
  expr: Node,
): { obj: import('ts-morph').ObjectLiteralExpression; decl?: VariableDeclaration } | undefined {
  const n = unwrap(expr);
  if (Node.isObjectLiteralExpression(n)) return { obj: n };
  if (!Node.isIdentifier(n)) return undefined;
  const decl = n.getSymbol()?.getDeclarations()[0];
  if (!decl || !Node.isVariableDeclaration(decl)) return undefined;
  const list = decl.getParent();
  if (!Node.isVariableDeclarationList(list) || list.getDeclarationKind() !== 'const') {
    return undefined;
  }
  const init = decl.getInitializer();
  const obj = init ? unwrap(init) : undefined;
  return obj && Node.isObjectLiteralExpression(obj) ? { obj, decl } : undefined;
}

/**
 * Follow-ups on a value the codemod produced: `B ?? Fallback` → `B` (B can't be nullish), then
 * `const Alias = B` in a function body is inlined into its uses (`<Alias/>` → `<B/>`).
 */
export function tidyValue(node: Node, ctx: RuleContext): void {
  let cur = node;
  const { parent, child } = transparentParent(cur);
  if (isFallback(parent, child) && isNonNullable(unwrap(cur))) {
    ctx.record('variant-map', parent!);
    const next = replaceRange(parent!, cur.getText());
    if (!next) return;
    cur = next;
  }
  inlineAlias(cur, ctx);
}

function inlineAlias(node: Node, ctx: RuleContext): void {
  if (!Node.isIdentifier(node)) return;
  const decl = node.getParent();
  if (!decl || !Node.isVariableDeclaration(decl) || decl.getInitializer() !== node) return;
  const nameNode = decl.getNameNode();
  if (!Node.isIdentifier(nameNode)) return;
  const list = decl.getParent();
  if (!Node.isVariableDeclarationList(list) || list.getDeclarationKind() !== 'const') return;
  const stmt = decl.getVariableStatement();
  if (!stmt || stmt.isExported() || Node.isSourceFile(stmt.getParent())) return;
  if (list.getDeclarations().length !== 1) return;
  const target = node.getText();
  const refs = refsOf(nameNode);
  const lowerTag = /^[a-z]/.test(target);
  for (const r of refs) {
    const p = r.getParent();
    if (!p) return;
    if (Node.isShorthandPropertyAssignment(p) || Node.isExportSpecifier(p)) return;
    const isTag =
      (Node.isJsxOpeningElement(p) ||
        Node.isJsxSelfClosingElement(p) ||
        Node.isJsxClosingElement(p)) &&
      p.getTagNameNode() === r;
    if (isTag && lowerTag) return;
    if (r.getSourceFile() !== node.getSourceFile()) return;
  }
  ctx.record('variant-map', decl);
  // references come after the declaration: rewrite them last-to-first, then drop the declaration
  const positions = refs.map((r) => r.getStart()).sort((a, b) => b - a);
  const sf = node.getSourceFile();
  for (const pos of positions) {
    const id = sf.getDescendantAtPos(pos);
    if (id && Node.isIdentifier(id)) id.replaceWithText(target);
  }
  removeStatement(stmt);
}
