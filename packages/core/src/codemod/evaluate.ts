import { Node, SyntaxKind } from 'ts-morph';

/** Where a string came from: a read of the flag's value or of its variant key. */
export type Origin = 'value' | 'variant';

export type Static =
  | { t: 'string'; v: string; origin?: Origin }
  | { t: 'bool'; v: boolean }
  | { t: 'null' }
  | { t: 'undefined' };

export type Evaluation = Static | { t: 'unknown'; reason?: string };

/** What the flag returns from now on, and which literals are legitimate to compare it with. */
export interface Known {
  flagKey: string;
  winnerValue: string;
  winnerKey: string;
  enabled: boolean;
  values: ReadonlySet<string>;
  keys: ReadonlySet<string>;
}

const UNKNOWN: Evaluation = { t: 'unknown' };

export function isKnown(e: Evaluation): e is Static {
  return e.t !== 'unknown';
}

export function truthy(s: Static): boolean {
  if (s.t === 'string') return s.v !== '';
  if (s.t === 'bool') return s.v;
  return false;
}

export function isNullish(s: Static): boolean {
  return s.t === 'null' || s.t === 'undefined';
}

/** Strips wrappers that don't change a value: `( )`, `as`, `satisfies`, `!`. */
export function unwrap(node: Node): Node {
  let cur = node;
  for (;;) {
    if (
      Node.isParenthesizedExpression(cur) ||
      Node.isAsExpression(cur) ||
      Node.isSatisfiesExpression(cur) ||
      Node.isNonNullExpression(cur) ||
      Node.isTypeAssertion(cur)
    ) {
      cur = cur.getExpression();
    } else return cur;
  }
}

/** The nearest ancestor that is not a transparent wrapper (see `unwrap`). */
export function transparentParent(node: Node): { parent: Node | undefined; child: Node } {
  let child = node;
  let parent = node.getParent();
  while (
    parent &&
    (Node.isParenthesizedExpression(parent) ||
      Node.isAsExpression(parent) ||
      Node.isSatisfiesExpression(parent) ||
      Node.isNonNullExpression(parent) ||
      Node.isTypeAssertion(parent))
  ) {
    child = parent;
    parent = parent.getParent();
  }
  return { parent, child };
}

export function literalText(node: Node): string | undefined {
  const n = unwrap(node);
  if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n))
    return n.getLiteralValue();
  return undefined;
}

/**
 * Partial evaluator: `sites` maps each read of the flag to what it now returns; everything else
 * is evaluated only if it is a literal or built from literals with `=== !== == != ! && || ?? ?:`.
 * A comparison with a literal that is not a variant of the flag is refused (a typo or a stale
 * branch is reported, never guessed).
 */
export function evaluate(node: Node, sites: ReadonlyMap<Node, Static>, known: Known): Evaluation {
  const site = sites.get(node);
  if (site) return site;
  const n = node;

  if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) {
    return { t: 'string', v: n.getLiteralValue() };
  }
  if (n.getKind() === SyntaxKind.TrueKeyword) return { t: 'bool', v: true };
  if (n.getKind() === SyntaxKind.FalseKeyword) return { t: 'bool', v: false };
  if (n.getKind() === SyntaxKind.NullKeyword) return { t: 'null' };
  if (Node.isIdentifier(n) && n.getText() === 'undefined') return { t: 'undefined' };

  if (
    Node.isParenthesizedExpression(n) ||
    Node.isAsExpression(n) ||
    Node.isSatisfiesExpression(n) ||
    Node.isNonNullExpression(n) ||
    Node.isTypeAssertion(n)
  ) {
    return evaluate(n.getExpression(), sites, known);
  }

  if (Node.isPrefixUnaryExpression(n) && n.getOperatorToken() === SyntaxKind.ExclamationToken) {
    const inner = evaluate(n.getOperand(), sites, known);
    return isKnown(inner) ? { t: 'bool', v: !truthy(inner) } : inner;
  }

  if (Node.isConditionalExpression(n)) {
    const cond = evaluate(n.getCondition(), sites, known);
    if (!isKnown(cond)) return cond;
    return evaluate(truthy(cond) ? n.getWhenTrue() : n.getWhenFalse(), sites, known);
  }

  if (Node.isBinaryExpression(n)) {
    const op = n.getOperatorToken().getKind();
    const left = evaluate(n.getLeft(), sites, known);
    if (
      op === SyntaxKind.AmpersandAmpersandToken ||
      op === SyntaxKind.BarBarToken ||
      op === SyntaxKind.QuestionQuestionToken
    ) {
      if (!isKnown(left)) return left;
      const takeLeft =
        op === SyntaxKind.AmpersandAmpersandToken
          ? !truthy(left)
          : op === SyntaxKind.BarBarToken
            ? truthy(left)
            : !isNullish(left);
      return takeLeft ? left : evaluate(n.getRight(), sites, known);
    }
    const equality =
      op === SyntaxKind.EqualsEqualsEqualsToken ||
      op === SyntaxKind.EqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsToken;
    if (!equality) return UNKNOWN;
    const right = evaluate(n.getRight(), sites, known);
    if (!isKnown(left)) return left;
    if (!isKnown(right)) return right;
    const problem = checkComparable(left, right, known) ?? checkComparable(right, left, known);
    if (problem) return { t: 'unknown', reason: problem };
    const loose = op === SyntaxKind.EqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken;
    const equal = staticEquals(left, right, loose);
    const negated =
      op === SyntaxKind.ExclamationEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken;
    return { t: 'bool', v: negated ? !equal : equal };
  }

  return UNKNOWN;
}

function staticEquals(a: Static, b: Static, loose: boolean): boolean {
  if (loose && isNullish(a) && isNullish(b)) return true;
  if (a.t !== b.t) return false;
  if (a.t === 'string' && b.t === 'string') return a.v === b.v;
  if (a.t === 'bool' && b.t === 'bool') return a.v === b.v;
  return true;
}

/** A flag-derived string may only be compared with one of the flag's own values / keys. */
function checkComparable(side: Static, other: Static, known: Known): string | undefined {
  if (side.t !== 'string' || !side.origin) return undefined;
  if (other.t !== 'string') return undefined;
  if (other.origin) return undefined;
  return knownLiteralProblem(other.v, side.origin, known);
}

export function knownLiteralProblem(lit: string, origin: Origin, known: Known): string | undefined {
  const set = origin === 'value' ? known.values : known.keys;
  if (set.has(lit)) return undefined;
  const what = origin === 'value' ? 'value' : 'variant key';
  return `compares with '${lit}', which is not a ${what} of ${known.flagKey} (${[...set].map((s) => `'${s}'`).join(', ')})`;
}
