import { Node } from 'ts-morph';
import { transparentParent, truthy, type Static } from '../evaluate.js';
import { replaceRange, type RuleContext } from '../edit.js';

/** `v === W ? <B/> : <C/>` → `<B/>` (the JSX container is unwrapped by the jsx-container rule). */
export function ternary(cur: Node, value: Static, ctx: RuleContext): boolean | Node {
  const { parent, child } = transparentParent(cur);
  if (!parent || !Node.isConditionalExpression(parent) || parent.getCondition() !== child) {
    return false;
  }
  ctx.record('ternary', parent);
  const chosen = truthy(value) ? parent.getWhenTrue() : parent.getWhenFalse();
  // `(a ? b : c)` around the conditional is dropped when the branch is a plain expression
  let target: Node = parent;
  const outer = parent.getParent();
  if (Node.isParenthesizedExpression(outer) && !needsParens(chosen)) target = outer;
  return replaceRange(target, chosen.getText()) ?? true;
}

function needsParens(node: Node): boolean {
  return (
    Node.isBinaryExpression(node) ||
    Node.isConditionalExpression(node) ||
    Node.isArrowFunction(node) ||
    Node.isJsxElement(node) ||
    Node.isJsxFragment(node)
  );
}
