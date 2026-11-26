import { Node, type ArrayLiteralExpression } from 'ts-morph';
import { literalText } from '../evaluate.js';
import { removeDeclaration, removeStatement, type RuleContext } from '../edit.js';
import { refsOf, type Scan } from '../sites.js';

/**
 * `const flag = useExperiment(k)` with no reference left → removed (also destructured bindings and
 * value bindings like `const v = flag.value`). A flag call whose result is discarded
 * (`useExperiment(k);`) is removed too: it only recorded an exposure. Exported bindings stay.
 * In `useFlags([..., k])` with nothing reading `k` any more, `k` is dropped from the array.
 */
export function bindingCleanup(scan: Scan, ctx: RuleContext): boolean {
  let changed = false;
  for (const decl of scan.bindings) {
    if (decl.wasForgotten()) continue;
    const stmt = decl.getVariableStatement();
    if (stmt?.isExported()) continue;
    const nameNode = decl.getNameNode();
    const names = Node.isIdentifier(nameNode)
      ? [nameNode]
      : Node.isObjectBindingPattern(nameNode)
        ? nameNode.getElements().map((e) => e.getNameNode())
        : [];
    if (names.length === 0 || names.some((n) => refsOf(n).length > 0)) continue;
    ctx.record('binding-cleanup', decl);
    removeDeclaration(decl);
    changed = true;
  }
  for (const stmt of scan.bare) {
    if (stmt.wasForgotten()) continue;
    ctx.record('binding-cleanup', stmt);
    removeStatement(stmt);
    changed = true;
  }
  for (const call of scan.useFlagsCalls) {
    if (call.wasForgotten() || !scan.unusedUseFlags.has(call)) continue;
    const arr = call.getArguments()[0];
    if (!arr || !Node.isArrayLiteralExpression(arr)) continue;
    const els = (arr as ArrayLiteralExpression).getElements();
    const idx = els.findIndex((e) => literalText(e) === ctx.known.flagKey);
    if (idx < 0 || els.length < 2) continue;
    ctx.record('binding-cleanup', els[idx]!);
    (arr as ArrayLiteralExpression).removeElement(idx);
    changed = true;
  }
  return changed;
}
