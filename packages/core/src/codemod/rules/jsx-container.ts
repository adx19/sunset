import { Node } from 'ts-morph';
import { transparentParent, unwrap, type Static } from '../evaluate.js';
import { replaceRange, type RuleContext } from '../edit.js';

const SAFE_JSX_TEXT = /^[^{}<>&\n\r]*[^{}<>&\s][^{}<>&\n\r]*$/;

/**
 * A JSX child container whose content is now known:
 * `{false}` / `{undefined}` → removed (React renders nothing); `{'text'}` → `text`.
 * In an attribute the value is passed on to a component, which may branch on it: not handled.
 */
export function jsxContainer(cur: Node, value: Static, ctx: RuleContext): boolean {
  const { parent, child } = transparentParent(cur);
  if (!parent || !Node.isJsxExpression(parent) || parent.getExpression() !== child) return false;
  if (!isJsxChild(parent)) return false;
  if (value.t === 'string') {
    // also covers a raw `{flag.value}` child: the constant is inlined
    ctx.record('jsx-container', parent);
    const text =
      SAFE_JSX_TEXT.test(value.v) && value.v.trim() === value.v
        ? value.v
        : `{${JSON.stringify(value.v)}}`;
    replaceRange(parent, text);
    return true;
  }
  ctx.record('jsx-container', parent);
  parent.getSourceFile().replaceText([parent.getStart(), parent.getEnd()], '');
  return true;
}

export function isJsxChild(container: Node): boolean {
  const p = container.getParent();
  return !!p && (Node.isJsxElement(p) || Node.isJsxFragment(p));
}

/** `{<B/>}` / `{(<B/>)}` as a JSX child → `<B/>` (braces only if needed). */
export function unwrapJsxContainer(node: Node, ctx: RuleContext): boolean {
  const { parent, child } = transparentParent(node);
  if (!parent || !Node.isJsxExpression(parent) || parent.getExpression() !== child) return false;
  if (!isJsxChild(parent)) return false;
  const inner = unwrap(node);
  if (
    !Node.isJsxElement(inner) &&
    !Node.isJsxSelfClosingElement(inner) &&
    !Node.isJsxFragment(inner)
  ) {
    return false;
  }
  ctx.record('jsx-container', parent);
  replaceRange(parent, inner.getText());
  return true;
}
