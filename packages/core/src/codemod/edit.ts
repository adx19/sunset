import { Node, SyntaxKind, type SourceFile, type Statement } from 'ts-morph';
import type { Known, Static } from './evaluate.js';
import type { RuleId } from './types.js';

export interface RuleContext {
  known: Known;
  /** Every read of the flag in the current scan → what it now returns. */
  sites: Map<Node, Static>;
  /** True once the current resolution has edited the tree (later steps are best-effort tidy-ups). */
  edited: boolean;
  /** Why the last rule refused (shown in the unhandled report). */
  reason?: string;
  record(rule: RuleId, node: Node): void;
  /** Repo-relative path, for messages. */
  rel(sf: SourceFile): string;
}

/**
 * A rule looks at `cur` (an expression whose value is now `value`) and its consumer.
 * false = doesn't apply; true = applied, nothing to continue from;
 * Node = applied, and this replacement node may simplify further.
 */
export type Rule = (cur: Node, value: Static, ctx: RuleContext) => boolean | Node;

/** Replaces a node's text; returns the new node when the text parses as exactly one node. */
export function replaceRange(node: Node, text: string): Node | undefined {
  const sf = node.getSourceFile();
  const start = node.getStart();
  sf.replaceText([start, node.getEnd()], text);
  if (text.length === 0) return undefined;
  return sf.getDescendantAtStartWithWidth(start, text.length);
}

export function isStatementList(node: Node | undefined): boolean {
  return (
    !!node &&
    (Node.isBlock(node) ||
      Node.isSourceFile(node) ||
      Node.isCaseClause(node) ||
      Node.isDefaultClause(node) ||
      Node.isModuleBlock(node))
  );
}

export function statementsOf(list: Node): Statement[] {
  if (Node.isBlock(list) || Node.isSourceFile(list) || Node.isModuleBlock(list)) {
    return list.getStatements();
  }
  if (Node.isCaseClause(list) || Node.isDefaultClause(list)) return list.getStatements();
  return [];
}

/** Removes a statement with the `//` comment lines directly above it; a lone `if` body becomes `{}`. */
export function removeStatement(stmt: Node): void {
  const list = stmt.getParent();
  if (!isStatementList(list) || !Node.isStatement(stmt)) {
    replaceRange(stmt, '{}');
    return;
  }
  const all = (
    list as unknown as { getStatementsWithComments(): Node[] }
  ).getStatementsWithComments();
  const comments: Node[] = [];
  let line = stmt.getStartLineNumber();
  for (let i = all.indexOf(stmt) - 1; i >= 0; i--) {
    const prev = all[i]!;
    if (!Node.isCommentStatement(prev) || prev.getEndLineNumber() !== line - 1) break;
    comments.push(prev);
    line = prev.getStartLineNumber();
  }
  (stmt as Statement).remove();
  for (const c of comments) if (!c.wasForgotten()) (c as unknown as Statement).remove();
}

/** Removes a variable declaration; a sole declaration takes its statement (and comments) with it. */
export function removeDeclaration(decl: import('ts-morph').VariableDeclaration): void {
  const stmt = decl.getVariableStatement();
  if (stmt && stmt.getDeclarations().length === 1) removeStatement(stmt);
  else decl.remove();
}

/** Names declared at the top level of these statements with block scope (let/const/class/function). */
export function declaredNames(stmts: Node[]): Set<string> {
  const names = new Set<string>();
  for (const s of stmts) {
    if (Node.isVariableStatement(s)) {
      for (const d of s.getDeclarations()) collectBindingNames(d.getNameNode(), names);
    } else if (Node.isFunctionDeclaration(s) || Node.isClassDeclaration(s)) {
      const n = s.getName();
      if (n) names.add(n);
    }
  }
  return names;
}

function collectBindingNames(node: Node, out: Set<string>): void {
  if (Node.isIdentifier(node)) out.add(node.getText());
  else if (Node.isObjectBindingPattern(node) || Node.isArrayBindingPattern(node)) {
    for (const el of node.getElements()) {
      if (Node.isBindingElement(el)) collectBindingNames(el.getNameNode(), out);
    }
  }
}

/** Text inside a block's braces, comments included, outer blank lines trimmed. */
export function blockInnerText(block: Node): string {
  const full = block.getSourceFile().getFullText();
  return full
    .slice(block.getStart() + 1, block.getEnd() - 1)
    .replace(/^\s*\n/, '')
    .replace(/\s+$/, '');
}

const TERMINATORS = new Set([SyntaxKind.ReturnStatement, SyntaxKind.ThrowStatement]);

/**
 * Replaces `stmt` (an `if`/`switch`) with the statements that now always run. Statements are spliced
 * into the enclosing list unless a block-scoped name would clash (then the block is kept). If the
 * live code ends in return/throw, the statements after it in the same list are unreachable and go
 * too (hoisted function and type declarations stay).
 */
export function spliceLive(
  stmt: Node,
  liveStatements: Node[],
  liveText: string,
  ctx: RuleContext,
): void {
  const list = stmt.getParent();
  if (!isStatementList(list) || !list) {
    replaceRange(stmt, `{\n${liveText}\n}`);
    return;
  }
  const siblings = statementsOf(list);
  const others = siblings.filter((s) => s !== stmt);
  const clash = [...declaredNames(liveStatements)].some((n) => declaredNames(others).has(n));
  const text = clash ? `{\n${liveText}\n}` : liveText;

  const last = liveStatements[liveStatements.length - 1];
  const terminates = !!last && TERMINATORS.has(last.getKind());
  const after = siblings.slice((siblings as Node[]).indexOf(stmt) + 1);
  const keep = (s: Node) =>
    Node.isFunctionDeclaration(s) ||
    Node.isInterfaceDeclaration(s) ||
    Node.isTypeAliasDeclaration(s);
  if (terminates && after.some((s) => !keep(s))) {
    ctx.record(
      'unreachable-code',
      after.find((s) => !keep(s))!,
    );
    const kept = after.filter(keep).map((s) => '\n\n' + s.getFullText().trim());
    const sf = stmt.getSourceFile();
    sf.replaceText([stmt.getStart(), after[after.length - 1]!.getEnd()], text + kept.join(''));
    return;
  }
  if (text.trim() === '') removeStatement(stmt);
  else replaceRange(stmt, text);
}

export function lineOf(node: Node): number {
  return node.getStartLineNumber();
}

export function snippetOf(node: Node): string {
  const line = node.getSourceFile().getFullText().split('\n')[node.getStartLineNumber() - 1] ?? '';
  return line.trim().slice(0, 160);
}

/** Expressions that can't be null/undefined (so `x ?? fallback` → `x`). */
export function isNonNullable(node: Node): boolean {
  const n = node;
  if (
    Node.isJsxElement(n) ||
    Node.isJsxSelfClosingElement(n) ||
    Node.isJsxFragment(n) ||
    Node.isArrowFunction(n) ||
    Node.isFunctionExpression(n) ||
    Node.isClassExpression(n) ||
    Node.isObjectLiteralExpression(n) ||
    Node.isArrayLiteralExpression(n) ||
    Node.isNumericLiteral(n) ||
    Node.isStringLiteral(n) ||
    Node.isNoSubstitutionTemplateLiteral(n)
  ) {
    return true;
  }
  if (Node.isParenthesizedExpression(n)) return isNonNullable(n.getExpression());
  if (!Node.isIdentifier(n)) return false;
  let symbol = n.getSymbol();
  if (!symbol) return false;
  if (symbol.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
  const decls = symbol.getDeclarations();
  return (
    decls.length > 0 &&
    decls.every((d) => {
      if (Node.isFunctionDeclaration(d) || Node.isClassDeclaration(d)) return true;
      if (Node.isVariableDeclaration(d)) {
        const list = d.getParent();
        const init = d.getInitializer();
        return (
          Node.isVariableDeclarationList(list) &&
          list.getDeclarationKind() === 'const' &&
          !!init &&
          (Node.isArrowFunction(init) ||
            Node.isFunctionExpression(init) ||
            Node.isClassExpression(init))
        );
      }
      return false;
    })
  );
}

/** Side-effect free and cheap: safe to drop (`x && false` → `false`). */
export function isPure(node: Node): boolean {
  const n = node;
  if (Node.isIdentifier(n) || Node.isLiteralExpression(n)) return true;
  if (
    n.getKind() === SyntaxKind.TrueKeyword ||
    n.getKind() === SyntaxKind.FalseKeyword ||
    n.getKind() === SyntaxKind.NullKeyword ||
    n.getKind() === SyntaxKind.ThisKeyword
  ) {
    return true;
  }
  if (Node.isPropertyAccessExpression(n)) return isPure(n.getExpression());
  if (Node.isParenthesizedExpression(n) || Node.isNonNullExpression(n)) {
    return isPure(n.getExpression());
  }
  if (Node.isPrefixUnaryExpression(n)) return isPure(n.getOperand());
  if (Node.isTypeOfExpression(n)) return isPure(n.getExpression());
  if (Node.isBinaryExpression(n)) {
    const op = n.getOperatorToken().getKind();
    const assigns = op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment;
    return !assigns && isPure(n.getLeft()) && isPure(n.getRight());
  }
  return false;
}
