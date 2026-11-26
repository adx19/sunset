import { Node, SyntaxKind } from 'ts-morph';
import { isNullish, transparentParent, truthy, type Static } from '../evaluate.js';
import { isPure, replaceRange, type RuleContext } from '../edit.js';

/**
 * Logical operators with one known side.
 * - known left decides the right: `W && <Fee/>` → `<Fee/>`, `L || x` → `x`, `undefined ?? x` → `x`
 * - after an edit, a known left that wins collapses the operator: `'Variant_1' ?? 'control'` → `'Variant_1'`
 * - known right in a boolean context (if/ternary condition, `!`): `x && true` → `x`, `x || false` → `x`,
 *   and with a side-effect-free `x`: `x && false` → `false`, `x || true` → `true`
 * A falsy `{L && <Fee/>}` evaluates to false and is removed by the jsx-container rule.
 */
export function logicalAnd(cur: Node, value: Static, ctx: RuleContext): boolean | Node {
  const { parent, child } = transparentParent(cur);
  if (!parent || !Node.isBinaryExpression(parent)) return false;
  const op = parent.getOperatorToken().getKind();
  if (
    op !== SyntaxKind.AmpersandAmpersandToken &&
    op !== SyntaxKind.BarBarToken &&
    op !== SyntaxKind.QuestionQuestionToken
  ) {
    return false;
  }

  if (parent.getLeft() === child) {
    const takeRight =
      op === SyntaxKind.AmpersandAmpersandToken
        ? truthy(value)
        : op === SyntaxKind.BarBarToken
          ? !truthy(value)
          : isNullish(value);
    if (takeRight) {
      ctx.record('logical-and', parent);
      return replaceRange(parent, parent.getRight().getText()) ?? true;
    }
    if (!ctx.edited) return false; // a raw read: let the caller evaluate the whole operator
    ctx.record('logical-and', parent);
    return replaceRange(parent, child.getText()) ?? true;
  }

  // known right side
  if (op === SyntaxKind.QuestionQuestionToken || !inBooleanContext(parent)) return false;
  const left = parent.getLeft();
  const isAnd = op === SyntaxKind.AmpersandAmpersandToken;
  const keepsLeft = isAnd ? truthy(value) : !truthy(value);
  if (!keepsLeft && !isPure(left)) return false;
  ctx.record('logical-and', parent);
  const text = keepsLeft ? left.getText() : String(truthy(value));
  return replaceRange(parent, text) ?? true;
}

/** Only the truthiness of `node` matters where it is used. */
export function inBooleanContext(node: Node): boolean {
  const { parent, child } = transparentParent(node);
  if (!parent) return false;
  if (Node.isIfStatement(parent) || Node.isWhileStatement(parent) || Node.isDoStatement(parent)) {
    return parent.getExpression() === child;
  }
  if (Node.isConditionalExpression(parent)) return parent.getCondition() === child;
  if (Node.isForStatement(parent)) return parent.getCondition() === child;
  if (
    Node.isPrefixUnaryExpression(parent) &&
    parent.getOperatorToken() === SyntaxKind.ExclamationToken
  ) {
    return true;
  }
  if (Node.isBinaryExpression(parent)) {
    const op = parent.getOperatorToken().getKind();
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
      return inBooleanContext(parent);
    }
  }
  return false;
}
