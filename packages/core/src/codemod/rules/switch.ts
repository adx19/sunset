import { Node, SyntaxKind } from 'ts-morph';
import { knownLiteralProblem, literalText, transparentParent, type Static } from '../evaluate.js';
import { removeStatement, spliceLive, type RuleContext } from '../edit.js';

/** `switch (v) { case W: A; break; … }` → the body of the winning case (or `default`). */
export function switchStatement(cur: Node, value: Static, ctx: RuleContext): boolean {
  const { parent, child } = transparentParent(cur);
  if (!parent || !Node.isSwitchStatement(parent) || parent.getExpression() !== child) return false;
  if (value.t !== 'string') return false;
  const clauses = parent.getCaseBlock().getClauses();

  let start = -1;
  for (const [i, c] of clauses.entries()) {
    if (!Node.isCaseClause(c)) continue;
    const lit = literalText(c.getExpression());
    if (lit === undefined) {
      ctx.reason = `switch case \`${c.getExpression().getText()}\` is not a string literal`;
      return false;
    }
    const problem = value.origin ? knownLiteralProblem(lit, value.origin, ctx.known) : undefined;
    if (problem) {
      ctx.reason = `switch ${problem}`;
      return false;
    }
    if (lit === value.v && start < 0) start = i;
  }
  if (start < 0) start = clauses.findIndex((c) => Node.isDefaultClause(c));

  const live: Node[] = [];
  if (start >= 0) {
    for (const c of clauses.slice(start)) {
      let stmts: Node[] = c.getStatements();
      if (stmts.length === 1 && Node.isBlock(stmts[0]!)) stmts = stmts[0].getStatements();
      const last = stmts[stmts.length - 1];
      const endsWithBreak = !!last && Node.isBreakStatement(last) && !last.getLabel();
      const body = endsWithBreak ? stmts.slice(0, -1) : stmts;
      if (body.some((s) => breaksOutOf(s, parent))) {
        ctx.reason = 'switch case breaks out from a nested statement';
        return false;
      }
      live.push(...body);
      const lastBody = body[body.length - 1];
      const terminates =
        endsWithBreak ||
        (!!lastBody && (Node.isReturnStatement(lastBody) || Node.isThrowStatement(lastBody)));
      if (terminates) break;
    }
  }

  ctx.record('switch', parent);
  if (live.length === 0) {
    removeStatement(parent);
    return true;
  }
  const text = live
    .map((s) => s.getFullText())
    .join('')
    .replace(/^\s*\n/, '')
    .trim();
  spliceLive(parent, live, text, ctx);
  return true;
}

/** An unlabelled `break` inside `stmt` that targets `sw`. */
function breaksOutOf(stmt: Node, sw: Node): boolean {
  const breaks = Node.isBreakStatement(stmt)
    ? [stmt]
    : stmt.getDescendantsOfKind(SyntaxKind.BreakStatement);
  return breaks.some((b) => {
    if (b.getLabel()) return false;
    const target = b.getFirstAncestor(
      (a) =>
        Node.isSwitchStatement(a) ||
        Node.isForStatement(a) ||
        Node.isForOfStatement(a) ||
        Node.isForInStatement(a) ||
        Node.isWhileStatement(a) ||
        Node.isDoStatement(a),
    );
    return target === sw;
  });
}
