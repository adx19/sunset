import {
  Node,
  SyntaxKind,
  type CallExpression,
  type SourceFile,
  type VariableDeclaration,
} from 'ts-morph';
import { literalText, transparentParent, type Known } from './evaluate.js';

/** Calls returning the flag object (`{value, variant, enabled}`). */
const FLAG_OBJECT_CALLS = new Set(['getExperimentFlag', 'useExperiment', 'getFlag']);
/** `getValue(k)` → the value; `hasFeature(k)` → enabled. */
const VALUE_CALLS = new Set(['getValue']);
const ENABLED_CALLS = new Set(['hasFeature']);
/** Collections of flags, indexed by key: `getAllFlags()[k]`, `useFlags([k]).k`. */
const COLLECTION_CALLS = new Set(['getAllFlags', 'useFlags']);
const EXPOSURE_CALLS = new Set(['trackExposureEvent']);
export const ANALYTICS_CALLS = new Set(['trackEvent']);

export type ReadKind = 'value' | 'variant' | 'enabled';

/** A terminal read of the flag: this expression now always evaluates to a known literal. */
export interface Read {
  node: Node;
  kind: ReadKind;
}

/** A use the codemod doesn't understand: reported, never edited. */
export interface Problem {
  node: Node;
  reason: string;
}

export interface Scan {
  reads: Read[];
  /** `trackExposureEvent(k, …)` statements. */
  exposures: Node[];
  /** Flag calls whose result is discarded (`useExperiment(k);`). */
  bare: Node[];
  problems: Problem[];
  /** `const x = <flag source>` declarations, removed once nothing references them. */
  bindings: VariableDeclaration[];
  /** `useFlags([...k...])` calls, so `k` can be dropped from the array once unused. */
  useFlagsCalls: CallExpression[];
  /** …of which nothing reads the flag any more. */
  unusedUseFlags: Set<CallExpression>;
}

export function calleeName(call: CallExpression): string | undefined {
  const callee = call.getExpression();
  if (Node.isIdentifier(callee)) return callee.getText();
  if (Node.isPropertyAccessExpression(callee)) return callee.getName();
  return undefined;
}

/** Number of terminal uses (what "sites" counts in the report). */
export function siteCount(scan: Scan): number {
  return scan.reads.length + scan.exposures.length + scan.bare.length + scan.problems.length;
}

export function scanFiles(files: SourceFile[], known: Known): Scan {
  const scan: Scan = {
    reads: [],
    exposures: [],
    bare: [],
    problems: [],
    bindings: [],
    useFlagsCalls: [],
    unusedUseFlags: new Set(),
  };
  const seen = new Set<Node>();
  const key = known.flagKey;

  for (const sf of files) {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const name = calleeName(call);
      if (!name) continue;
      const firstArg = call.getArguments()[0];
      const argKey = firstArg ? literalText(firstArg) : undefined;

      if (EXPOSURE_CALLS.has(name) && argKey === key) {
        const { parent } = transparentParent(call);
        if (parent && (Node.isExpressionStatement(parent) || isVoidOrAwaitStatement(parent))) {
          scan.exposures.push(Node.isExpressionStatement(parent) ? parent : parent.getParent()!);
        } else {
          problem(call, 'exposure call used as a value');
        }
      } else if (FLAG_OBJECT_CALLS.has(name) && argKey === key) {
        flagObject(call);
      } else if (VALUE_CALLS.has(name) && argKey === key) {
        valueRead(call, 'value');
      } else if (ENABLED_CALLS.has(name) && argKey === key) {
        valueRead(call, 'enabled');
      } else if (COLLECTION_CALLS.has(name)) {
        if (name === 'getAllFlags' && call.getArguments().length === 0) collection(call, false);
        if (
          name === 'useFlags' &&
          firstArg &&
          Node.isArrayLiteralExpression(unwrapNode(firstArg))
        ) {
          const arr = unwrapNode(firstArg);
          if (
            Node.isArrayLiteralExpression(arr) &&
            arr.getElements().some((e) => literalText(e) === key)
          ) {
            scan.useFlagsCalls.push(call);
            const before = siteCount(scan);
            collection(call, true);
            if (siteCount(scan) === before) scan.unusedUseFlags.add(call);
          }
        }
      }
    }
  }
  return scan;

  function problem(node: Node, reason: string): void {
    if (seen.has(node)) return;
    seen.add(node);
    scan.problems.push({ node, reason });
  }

  /** `expr` evaluates to the flag object. */
  function flagObject(expr: Node): void {
    const { parent, child } = transparentParent(expr);
    if (!parent) return problem(expr, 'flag object at top level');
    if (
      (Node.isPropertyAccessExpression(parent) || Node.isElementAccessExpression(parent)) &&
      parent.getExpression() === child
    ) {
      const prop = Node.isPropertyAccessExpression(parent)
        ? parent.getName()
        : literalText(parent.getArgumentExpressionOrThrow());
      if (prop === 'value') return addRead(parent, 'value');
      if (prop === 'variant') return addRead(parent, 'variant');
      if (prop === 'enabled') return addRead(parent, 'enabled');
      return problem(parent, `reads .${prop ?? '[?]'} of the flag`);
    }
    if (Node.isVariableDeclaration(parent) && parent.getInitializer() === child) {
      return binding(parent, flagObject, (prop) =>
        prop === 'value' || prop === 'variant' || prop === 'enabled' ? prop : undefined,
      );
    }
    if (Node.isExpressionStatement(parent)) {
      if (!seen.has(parent)) {
        seen.add(parent);
        scan.bare.push(parent);
      }
      return;
    }
    return problem(expr, describeEscape(parent, 'flag object'));
  }

  /** `expr` evaluates to the flag value / enabled state. */
  function valueRead(expr: Node, kind: ReadKind): void {
    const { parent, child } = transparentParent(expr);
    if (parent && Node.isVariableDeclaration(parent) && parent.getInitializer() === child) {
      return binding(parent, (ref) => valueRead(ref, kind), undefined);
    }
    if (parent && Node.isExpressionStatement(parent)) {
      if (!seen.has(parent)) {
        seen.add(parent);
        scan.bare.push(parent);
      }
      return;
    }
    addRead(expr, kind);
  }

  /** `expr` evaluates to a key → flag collection. */
  function collection(expr: Node, mustUseKey: boolean): void {
    const { parent, child } = transparentParent(expr);
    if (!parent) return;
    if (
      (Node.isPropertyAccessExpression(parent) || Node.isElementAccessExpression(parent)) &&
      parent.getExpression() === child
    ) {
      const prop = Node.isPropertyAccessExpression(parent)
        ? parent.getName()
        : literalText(parent.getArgumentExpressionOrThrow());
      if (prop === key) return flagObject(parent);
      if (prop === undefined) return problem(parent, 'flags indexed with a non-literal key');
      return; // another flag
    }
    if (Node.isVariableDeclaration(parent) && parent.getInitializer() === child) {
      const nameNode = parent.getNameNode();
      if (Node.isObjectBindingPattern(nameNode)) {
        const el = nameNode
          .getElements()
          .find((e) => (e.getPropertyNameNode()?.getText() ?? e.getName()) === key);
        if (!el) return;
        if (el.getInitializer()) return problem(el, 'destructured with a default value');
        scan.bindings.push(parent);
        for (const ref of refsOf(el.getNameNode())) flagObject(ref);
        return;
      }
      return binding(parent, (ref) => collection(ref, mustUseKey), undefined);
    }
    if (mustUseKey || !Node.isExpressionStatement(parent)) {
      return problem(expr, describeEscape(parent, 'flags collection'));
    }
  }

  /**
   * `const x = <source>`: follow every reference of `x`. A destructuring pattern is accepted when
   * every element names a known property (`const { value } = useExperiment(k)`).
   */
  function binding(
    decl: VariableDeclaration,
    onRef: (ref: Node) => void,
    propKind: ((prop: string) => ReadKind | undefined) | undefined,
  ): void {
    const list = decl.getVariableStatement()?.getDeclarationList() ?? decl.getParent();
    const isConst = Node.isVariableDeclarationList(list) && list.getDeclarationKind() === 'const';
    if (!isConst) return problem(decl, 'flag stored in a mutable variable (let/var)');
    const nameNode = decl.getNameNode();
    if (Node.isIdentifier(nameNode)) {
      scan.bindings.push(decl);
      for (const ref of refsOf(nameNode)) onRef(ref);
      return;
    }
    if (Node.isObjectBindingPattern(nameNode) && propKind) {
      const els = nameNode.getElements();
      const kinds = els.map((e) =>
        e.getDotDotDotToken() || e.getInitializer()
          ? undefined
          : propKind(e.getPropertyNameNode()?.getText() ?? e.getName()),
      );
      if (kinds.some((k) => k === undefined)) {
        return problem(decl, 'destructures the flag in a way the codemod does not support');
      }
      scan.bindings.push(decl);
      els.forEach((e, i) => {
        for (const ref of refsOf(e.getNameNode())) addRead(ref, kinds[i]!);
      });
      return;
    }
    return problem(decl, 'destructures the flag in a way the codemod does not support');
  }

  function addRead(node: Node, kind: ReadKind): void {
    if (seen.has(node)) return;
    seen.add(node);
    scan.reads.push({ node, kind });
  }
}

function unwrapNode(node: Node): Node {
  let cur = node;
  while (Node.isParenthesizedExpression(cur) || Node.isAsExpression(cur)) cur = cur.getExpression();
  return cur;
}

function isVoidOrAwaitStatement(node: Node): boolean {
  return (
    (Node.isAwaitExpression(node) || Node.isVoidExpression(node)) &&
    Node.isExpressionStatement(node.getParent())
  );
}

/** Every reference to a declared name, excluding the declaration itself and import/export specifiers. */
export function refsOf(nameNode: Node): Node[] {
  if (!Node.isIdentifier(nameNode)) return [];
  const own = nameNode.getSymbol()?.compilerSymbol;
  return nameNode
    .findReferencesAsNodes()
    .filter(
      (r) =>
        r !== nameNode &&
        !Node.isImportSpecifier(r.getParent()) &&
        !Node.isExportSpecifier(r.getParent()) &&
        !Node.isImportClause(r.getParent()) &&
        sameBinding(r, own),
    );
}

/**
 * A destructured name (`const { value } = …`) also "references" the property `value` everywhere;
 * keep only uses of the local binding. `{ value }` in an object literal is a use whatever its symbol.
 */
function sameBinding(ref: Node, own: import('ts-morph').ts.Symbol | undefined): boolean {
  if (!own || Node.isShorthandPropertyAssignment(ref.getParent())) return true;
  let sym = ref.getSymbol();
  if (sym?.isAlias()) sym = sym.getAliasedSymbol() ?? sym;
  return !sym || sym.compilerSymbol === own;
}

function describeEscape(parent: Node, what: string): string {
  if (Node.isCallExpression(parent) || Node.isNewExpression(parent)) {
    return `${what} passed to a function`;
  }
  if (Node.isJsxExpression(parent)) return `${what} passed as a JSX prop/child`;
  if (Node.isReturnStatement(parent) || Node.isArrowFunction(parent)) return `${what} returned`;
  if (Node.isPropertyAssignment(parent) || Node.isShorthandPropertyAssignment(parent)) {
    return `${what} stored in an object`;
  }
  return `${what} used in a ${parent.getKindName()}`;
}
