import { Node } from 'ts-morph';
import { transparentParent, truthy, type Static } from '../evaluate.js';
import { blockInnerText, removeStatement, spliceLive, type RuleContext } from '../edit.js';

/** `if (v === X) {A} else {B}` → the live block, unwrapped, comments kept. */
export function ifStatement(cur: Node, value: Static, ctx: RuleContext): boolean {
  const { parent, child } = transparentParent(cur);
  if (!parent || !Node.isIfStatement(parent) || parent.getExpression() !== child) return false;
  ctx.record('if-statement', parent);
  const live = truthy(value) ? parent.getThenStatement() : parent.getElseStatement();
  const outer = parent.getParent();
  const isElseBranch = Node.isIfStatement(outer) && outer.getElseStatement() === parent;

  if (!live) {
    if (isElseBranch) {
      // `… else if (dead) {…}` → drop the whole else branch
      outer.getSourceFile().replaceText([outer.getThenStatement().getEnd(), parent.getEnd()], '');
    } else {
      removeStatement(parent);
    }
    return true;
  }
  if (isElseBranch) {
    // `else if (live) {A}` → `else {A}`
    const text = Node.isBlock(live) ? live.getText() : `{\n${live.getText()}\n}`;
    outer.getSourceFile().replaceText([parent.getStart(), parent.getEnd()], text);
    return true;
  }
  if (Node.isBlock(live)) spliceLive(parent, live.getStatements(), blockInnerText(live), ctx);
  else spliceLive(parent, [live], live.getText(), ctx);
  return true;
}
