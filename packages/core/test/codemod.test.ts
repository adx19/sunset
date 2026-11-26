import { Project, ts } from 'ts-morph';
import { describe, expect, it } from 'vitest';
import { CodemodError, applyCodemod, knownFromInput, type CodemodInput } from '../src/index.js';
import { evaluate, type Known } from '../src/codemod/evaluate.js';

/** Flag `exp`: control = 'Checkout', Variant_1 = 'Buy now', Variant_2 = '1-click'. */
const K2V: Record<string, string> = {
  control: 'Checkout',
  Variant_1: 'Buy now',
  Variant_2: '1-click',
};
type Winner = keyof typeof K2V;

/** Stub of the Flagsmith SDK surface (`import … from 'sdk'`), so fixtures have real symbols. */
const SDK = `export interface Flag { value: string; variant: string; enabled: boolean }
export function useExperiment(key: string): Flag | undefined;
export function useFlags(keys: string[]): Record<string, Flag>;
declare const flagsmith: {
  getValue(key: string): string;
  hasFeature(key: string): boolean;
  getExperimentFlag(key: string): Flag | undefined;
  getAllFlags(): Record<string, Flag>;
  trackExposureEvent(key: string, data?: object): void;
  trackEvent(name: string, data?: object): void;
};
export default flagsmith;
`;

/** Components and helpers the fixtures import (real declarations, so `B ?? A` can drop `A`). */
const PARTS = `export const A = () => <i>a</i>;
export const B = () => <i>b</i>;
export const C = () => <i>c</i>;
export const Fee = () => <i>fee</i>;
export const Badge = () => <i>badge</i>;
export const unusedBefore = 1;
export function track(x: unknown): void {
  console.log(x);
}
`;
const PARTS2 = `export const A = () => <i>a</i>;
export const B = () => <i>b</i>;
`;

function input(winner: Winner): CodemodInput {
  return {
    repoPath: '/repo',
    flagKey: 'exp',
    winnerValue: K2V[winner]!,
    loserValues: Object.entries(K2V)
      .filter(([k]) => k !== winner)
      .map(([, v]) => v),
    keyToValue: K2V,
  };
}

async function run(
  files: Record<string, string>,
  winner: Winner = 'Variant_1',
  extraTexts: { path: string; text: string }[] = [],
) {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
  });
  project.createSourceFile('/repo/node_modules/sdk/index.d.ts', SDK);
  project.createSourceFile('/repo/src/parts.tsx', PARTS);
  project.createSourceFile('/repo/src/parts2.tsx', PARTS2);
  for (const [p, text] of Object.entries(files)) project.createSourceFile(`/repo/${p}`, text);
  const result = await applyCodemod(project, input(winner), { repoPath: '/repo', extraTexts });
  const file = (p: string) => project.getSourceFile(`/repo/${p}`)?.getFullText();
  return { ...result, file, rules: result.report.applied.map((a) => a.rule) };
}

/** One component file → its text after the codemod. */
async function one(src: string, winner: Winner = 'Variant_1') {
  const r = await run({ 'src/C.tsx': src }, winner);
  return { ...r, out: r.file('src/C.tsx') };
}

describe('evaluate', () => {
  const known: Known = knownFromInput(input('Variant_1'));
  const p = new Project({ useInMemoryFileSystem: true });
  const sf = p.createSourceFile(
    '/e.ts',
    `declare const v: string; declare const u: unknown;
const a = v === 'Buy now';
const b = 'Checkout' !== v;
const c = !(v == '1-click');
const d = v === 'Buy now' && v !== 'Checkout';
const e = v ?? 'x';
const f = v === 'Buy Now';
const g = u === 'Buy now';`,
  );
  const site = sf.getVariableDeclarationOrThrow('a').getInitializerOrThrow().getFirstChildOrThrow();
  const sites = new Map();
  for (const id of sf.getDescendantsOfKind(ts.SyntaxKind.Identifier)) {
    if (id.getText() === 'v' && id !== site.getParent()) {
      sites.set(id, { t: 'string', v: 'Buy now', origin: 'value' });
    }
  }
  const init = (n: string) => sf.getVariableDeclarationOrThrow(n).getInitializerOrThrow();
  const ev = (n: string) => evaluate(init(n), sites, known);

  it('folds comparisons either side, loose or strict, negated', () => {
    expect(ev('a')).toEqual({ t: 'bool', v: true });
    expect(ev('b')).toEqual({ t: 'bool', v: true });
    expect(ev('c')).toEqual({ t: 'bool', v: true });
    expect(ev('d')).toEqual({ t: 'bool', v: true });
  });
  it('keeps the origin through ??', () => {
    expect(ev('e')).toEqual({ t: 'string', v: 'Buy now', origin: 'value' });
  });
  it('refuses a literal that is not a variant (typo)', () => {
    const r = ev('f');
    expect(r.t).toBe('unknown');
    expect(r).toMatchObject({ reason: expect.stringContaining(`'Buy Now'`) });
  });
  it('leaves anything else unknown', () => {
    expect(ev('g').t).toBe('unknown');
  });
});

describe('knownFromInput', () => {
  it('maps the winner value to its key', () => {
    expect(knownFromInput(input('Variant_2')).winnerKey).toBe('Variant_2');
  });
  it('rejects a winner or loser that is not a variant', () => {
    expect(() => knownFromInput({ ...input('control'), winnerValue: 'nope' })).toThrow(
      CodemodError,
    );
    expect(() => knownFromInput({ ...input('control'), loserValues: ['nope'] })).toThrow(
      /not a variant/,
    );
    expect(() => knownFromInput({ ...input('control'), loserValues: ['Checkout'] })).toThrow(
      /both/,
    );
  });
});

describe('rule: if-statement', () => {
  const src = `import flagsmith from 'sdk';

export function label(): string {
  if (flagsmith.getValue('exp') === 'Buy now') {
    // winner copy
    return 'buy';
  } else {
    return 'other';
  }
}
`;
  it('keeps the live block, unwrapped, comments kept', async () => {
    const { out, rules } = await one(src);
    expect(out).toBe(`export function label(): string {
  // winner copy
  return 'buy';
}
`);
    expect(rules).toContain('if-statement');
  });

  it('keeps the else block for a loser', async () => {
    const { out } = await one(src, 'control');
    expect(out).toBe(`export function label(): string {
  return 'other';
}
`);
  });

  it('removes a dead if without else, and a dead else-if branch', async () => {
    const { out } = await one(`import flagsmith from 'sdk';

export function run(log: (s: string) => void): void {
  const v = flagsmith.getValue('exp');
  if (v === '1-click') {
    log('one');
  }
  if (v === 'Checkout') {
    log('classic');
  } else if (v === '1-click') {
    log('one');
  } else {
    log('buy');
  }
  log('done');
}
`);
    expect(out).toBe(`export function run(log: (s: string) => void): void {
  log('buy');
  log('done');
}
`);
  });

  it('handles !==, a literal on the left and negation', async () => {
    const { out } = await one(`import flagsmith from 'sdk';

export function run(log: (s: string) => void): void {
  if ('Buy now' !== flagsmith.getValue('exp')) log('a');
  if (!(flagsmith.getValue('exp') === 'Buy now')) log('b');
  log('c');
}
`);
    expect(out).toBe(`export function run(log: (s: string) => void): void {
  log('c');
}
`);
  });

  it('keeps the braces when a name would clash', async () => {
    const { out } = await one(`import flagsmith from 'sdk';

export function run(): number {
  const x = 1;
  if (flagsmith.getValue('exp') === 'Buy now') {
    const x = 2;
    console.log(x);
  }
  return x;
}
`);
    expect(out).toBe(`export function run(): number {
  const x = 1;
  {
    const x = 2;
    console.log(x);
  }
  return x;
}
`);
  });

  it('drops code made unreachable by a live return, keeping hoisted functions', async () => {
    const { out, rules } = await one(
      `import flagsmith from 'sdk';

export function total(n: number): number {
  if (flagsmith.getValue('exp') === '1-click') {
    return n;
  }
  const fee = 5;
  return helper(n + fee);
  function helper(x: number) {
    return x;
  }
}
`,
      'Variant_2',
    );
    expect(out).toBe(`export function total(n: number): number {
  return n;

  function helper(x: number) {
    return x;
  }
}
`);
    expect(rules).toContain('unreachable-code');
  });

  it('works with a condition combined with other checks (boolean context)', async () => {
    const { out } = await one(`import flagsmith from 'sdk';

export function run(user: string | undefined, log: (s: string) => void): void {
  if (user && flagsmith.getValue('exp') === 'Buy now') log('a');
  if (user && flagsmith.getValue('exp') === 'Checkout') log('b');
}
`);
    expect(out)
      .toBe(`export function run(user: string | undefined, log: (s: string) => void): void {
  if (user) log('a');
}
`);
  });
});

describe('rule: ternary / jsx-ternary', () => {
  it('JSX ternary → the live element, braces dropped', async () => {
    const { out, rules } = await one(`import { useExperiment } from 'sdk';
import { A, B } from './parts';

export function C() {
  const flag = useExperiment('exp');
  return <div>{flag?.value === 'Buy now' ? <B /> : <A />}</div>;
}
`);
    expect(out).toBe(`import { B } from './parts';

export function C() {
  return (
    <div>
      <B />
    </div>
  );
}
`);
    expect(rules).toEqual(
      expect.arrayContaining(['ternary', 'jsx-container', 'binding-cleanup', 'unused-imports']),
    );
  });

  it('nested string ternary → JSX text', async () => {
    const src = `import { useExperiment } from 'sdk';

export function C() {
  const flag = useExperiment('exp');
  return (
    <button>
      {flag?.value === 'Buy now' ? 'Buy now' : flag?.value === '1-click' ? '1-click buy' : 'Checkout'}
    </button>
  );
}
`;
    expect((await one(src, 'Variant_2')).out).toBe(`export function C() {
  return (
    <button>
      1-click buy
    </button>
  );
}
`);
    expect((await one(src, 'control')).out).toContain(`      Checkout
`);
  });

  it('ternary in an expression → the live branch', async () => {
    const { out } = await one(`import flagsmith from 'sdk';

export const fee = flagsmith.getValue('exp') === '1-click' ? 0 : 4.99;
`);
    expect(out).toBe(`export const fee = 4.99;
`);
  });
});

describe('rule: logical-and', () => {
  const src = `import { useExperiment } from 'sdk';
import { Fee, Badge } from './parts';

export function C() {
  const flag = useExperiment('exp');
  return (
    <div>
      {flag?.value === 'Checkout' && <Fee />}
      {flag?.value === 'Buy now' && <Badge />}
      <p>total</p>
    </div>
  );
}
`;
  it('removes a loser-only element and unwraps the winner-only one', async () => {
    const { out, rules } = await one(src);
    expect(out).toBe(`import { Badge } from './parts';

export function C() {
  return (
    <div>
      <Badge />
      <p>total</p>
    </div>
  );
}
`);
    expect(rules).toContain('logical-and');
  });
});

describe('rule: switch', () => {
  const src = `import flagsmith from 'sdk';

export function label(): string {
  let s = '';
  switch (flagsmith.getValue('exp')) {
    case 'Checkout':
      s = 'classic';
      break;
    case 'Buy now':
    case '1-click': {
      // fast path
      s = 'fast';
      break;
    }
    default:
      s = 'none';
  }
  return s;
}
`;
  it('→ the body of the winning case (incl. fall-through case labels)', async () => {
    const { out, rules } = await one(src, 'Variant_1');
    expect(out).toBe(`export function label(): string {
  let s = '';
  // fast path
  s = 'fast';
  return s;
}
`);
    expect(rules).toContain('switch');
  });

  it('→ the control case', async () => {
    expect((await one(src, 'control')).out).toContain(`  s = 'classic';\n  return s;`);
  });

  it('a case breaking out of a nested statement is unhandled, untouched', async () => {
    const nested = `import flagsmith from 'sdk';

export function f(x: boolean): number {
  switch (flagsmith.getValue('exp')) {
    case 'Buy now':
      if (x) break;
      return 1;
    default:
      return 2;
  }
  return 3;
}
`;
    const { out, report } = await one(nested);
    expect(out).toBe(nested);
    expect(report.unhandled).toEqual([
      expect.objectContaining({
        file: 'src/C.tsx',
        line: 4,
        reason: expect.stringContaining('break'),
      }),
    ]);
  });
});

describe('rule: variant-map', () => {
  it('indexed by .variant → the winner key; map, fallback, alias and imports cleaned up', async () => {
    const { out, rules } = await one(`import type { ComponentType } from 'react';
import { useExperiment } from 'sdk';
import { A, B, C as One } from './parts';

// Keyed by variant key
const PAGES: Record<string, ComponentType> = {
  control: A,
  Variant_1: B,
  Variant_2: One,
};

export function Page() {
  const flag = useExperiment('exp');
  const P = PAGES[flag?.variant ?? 'control'] ?? A;
  return <P />;
}
`);
    expect(out).toBe(`import { B } from './parts';

export function Page() {
  return <B />;
}
`);
    expect(rules).toEqual(
      expect.arrayContaining(['variant-map', 'binding-cleanup', 'unused-imports']),
    );
  });

  it('indexed by .value → the winner value (quoted keys)', async () => {
    const { out } = await one(
      `import { useExperiment } from 'sdk';

const LABELS = { Checkout: 'Pay', 'Buy now': 'Buy', '1-click': 'One' } as const;

export function L() {
  const flag = useExperiment('exp');
  return <span>{LABELS[flag!.value as keyof typeof LABELS]}</span>;
}
`,
      'Variant_2',
    );
    expect(out).toBe(`export function L() {
  return <span>One</span>;
}
`);
  });

  it('a map with a key that is not a variant is unhandled, untouched', async () => {
    const src = `import { useExperiment } from 'sdk';

const M: Record<string, number> = { control: 1, Variant_1: 2, variant_2: 3 };

export function n(): number {
  const flag = useExperiment('exp');
  return M[flag!.variant] ?? 0;
}
`;
    const { out, report } = await one(src);
    expect(out).toBe(src);
    expect(report.unhandled[0]).toMatchObject({
      line: 7,
      reason: expect.stringContaining('variant_2'),
    });
    expect(report.sitesHandled).toBe(0);
  });
});

describe('rule: binding-cleanup', () => {
  it('removes an unused hook call, destructured and value bindings', async () => {
    const { out, rules } = await one(`import flagsmith, { useExperiment } from 'sdk';

export function C() {
  const flag = useExperiment('exp');
  const { value } = useExperiment('exp')!;
  const v = flagsmith.getValue('exp');
  useExperiment('exp');
  return <i>{value === 'Buy now' && v === 'Buy now' ? 'yes' : 'no'}</i>;
}
`);
    expect(out).toBe(`export function C() {
  return <i>yes</i>;
}
`);
    expect(rules.filter((r) => r === 'binding-cleanup')).toHaveLength(4);
  });

  it('useFlags([...]) keeps the other keys; getAllFlags()[k] and hasFeature resolve', async () => {
    const { out } = await one(`import flagsmith, { useFlags } from 'sdk';

export function C() {
  const flags = useFlags(['exp', 'other']);
  const on = flagsmith.hasFeature('exp');
  const fee = flagsmith.getAllFlags()['exp']?.value === '1-click' ? 0 : 5;
  return (
    <p>
      {flags.exp.value === 'Buy now' && on ? 'buy' : 'no'} {flags.other.value} {fee}
    </p>
  );
}
`);
    expect(out).toBe(`import { useFlags } from 'sdk';

export function C() {
  const flags = useFlags(['other']);
  const fee = 5;
  return (
    <p>
      buy {flags.other.value} {fee}
    </p>
  );
}
`);
  });
});

describe('rule: exposure-call', () => {
  it('removes trackExposureEvent(k, …) and keeps trackEvent (reported as kept)', async () => {
    const { out, report } = await one(`import flagsmith from 'sdk';

export function buy(total: number): void {
  flagsmith.trackExposureEvent('exp', { page: 'cart' });
  flagsmith.trackExposureEvent('other');
  flagsmith.trackEvent('purchase', { value: total });
}
`);
    expect(out).toBe(`import flagsmith from 'sdk';

export function buy(total: number): void {
  flagsmith.trackExposureEvent('other');
  flagsmith.trackEvent('purchase', { value: total });
}
`);
    expect(report.keptAnalytics).toEqual([
      {
        file: 'src/C.tsx',
        line: 5,
        snippet: `flagsmith.trackEvent('purchase', { value: total });`,
      },
    ]);
    expect(report.applied.map((a) => a.rule)).toEqual(['exposure-call']);
  });
});

describe('rule: unused-imports', () => {
  it('removes only imports the codemod made unused; side-effect and already-unused stay', async () => {
    const { out } = await one(`import './styles.css';
import { unusedBefore } from './parts';
import { useExperiment } from 'sdk';
import { A, B } from './parts2';

export function C() {
  return useExperiment('exp')?.value === 'Buy now' ? <B /> : <A />;
}
`);
    expect(out).toBe(`import './styles.css';
import { unusedBefore } from './parts';
import { B } from './parts2';

export function C() {
  return <B />;
}
`);
  });
});

describe('rule: unused-declarations', () => {
  it('removes a local helper only the losing branch used; an already-unused one stays', async () => {
    const { out } = await one(`import flagsmith from 'sdk';

function legacy() {
  return 1;
}

/** Only the classic flow needs this. */
function classicFee(n: number) {
  return n + 5;
}

export function total(n: number): number {
  return flagsmith.getValue('exp') === 'Checkout' ? classicFee(n) : n;
}
`);
    expect(out).toBe(`function legacy() {
  return 1;
}

export function total(n: number): number {
  return n;
}
`);
  });
});

describe('rule: dead-files', () => {
  const files = {
    'src/Page.tsx': `import { useExperiment } from 'sdk';
import { Classic } from './Classic';
import { BuyNow } from './BuyNow';
import { Shared } from './Shared';

export function Page() {
  const flag = useExperiment('exp');
  return (
    <>
      <Shared />
      {flag?.value === 'Buy now' ? <BuyNow /> : <Classic />}
    </>
  );
}
`,
    'src/Classic.tsx': `import { Shared } from './Shared';\nexport const Classic = () => <Shared />;\n`,
    'src/BuyNow.tsx': `export const BuyNow = () => <b>buy</b>;\n`,
    'src/Shared.tsx': `export const Shared = () => <hr />;\n`,
    'src/main.tsx': `import { Page } from './Page';\nexport const root = <Page />;\n`,
  };

  it('deletes the loser file; a file still referenced elsewhere stays', async () => {
    const r = await run(files);
    expect(r.report.filesDeleted).toEqual(['src/Classic.tsx']);
    expect(r.file('src/Classic.tsx')).toBeUndefined();
    expect(r.file('src/Shared.tsx')).toBeDefined();
    expect(r.file('src/main.tsx')).toBe(files['src/main.tsx']);
    expect(r.changes.find((c) => c.path === 'src/Classic.tsx')).toMatchObject({ after: null });
  });

  it('a file imported by a test keeps living (still referenced)', async () => {
    const r = await run({
      ...files,
      'src/Classic.test.tsx': `import { Classic } from './Classic';\nexport const t = <Classic />;\n`,
    });
    expect(r.report.filesDeleted).toEqual([]);
  });

  it('a file named in a repo file outside the TS project stays', async () => {
    const r = await run(files, 'Variant_1', [
      { path: 'scripts/x.js', text: `import('../src/Classic.tsx')` },
    ]);
    expect(r.report.filesDeleted).toEqual([]);
  });

  it('only files under src/ are deleted', async () => {
    const r = await run({
      'src/Page.tsx': files['src/Page.tsx'].replace(`'./Classic'`, `'../lib/Classic'`),
      'lib/Classic.tsx': `export const Classic = () => <i />;\n`,
      'src/BuyNow.tsx': files['src/BuyNow.tsx'],
      'src/Shared.tsx': files['src/Shared.tsx'],
    });
    expect(r.report.filesDeleted).toEqual([]);
    expect(r.report.filesChanged).toEqual(['src/Page.tsx']);
  });
});

describe('unhandled patterns are reported, never edited', () => {
  const src = `import { useState } from 'react';
import flagsmith, { useExperiment } from 'sdk';
import { track } from './parts';

export function C() {
  const flag = useExperiment('exp');
  const [label] = useState(flag?.value);
  track(flag);
  const typo = flagsmith.getValue('exp') === 'Buy Now';
  let mutable = flagsmith.getExperimentFlag('exp');
  const loud = flag?.value.toUpperCase();
  return <Child mode={flag?.value} other={[label, typo, mutable, loud]} />;
}
`;
  it('lists each with file:line, snippet and reason; the file is untouched', async () => {
    const { out, report } = await one(src);
    expect(out).toBe(src);
    expect(report.filesChanged).toEqual([]);
    expect(report.sitesHandled).toBe(0);
    expect(report.unhandled.map((u) => [u.line, u.reason])).toEqual([
      [7, 'value passed to a function'],
      [8, 'flag object passed to a function'],
      [9, expect.stringContaining(`compares with 'Buy Now'`)],
      [10, 'flag stored in a mutable variable (let/var)'],
      [11, 'value used in a method call'],
      [12, 'value passed as a JSX prop'],
    ]);
    expect(report.unhandled[0]).toMatchObject({
      file: 'src/C.tsx',
      snippet: 'const [label] = useState(flag?.value);',
    });
  });

  it('handled and unhandled sites in one file: only the handled ones change', async () => {
    const { out, report } = await one(`import { useExperiment } from 'sdk';
import { track } from './parts';

export function C() {
  const flag = useExperiment('exp');
  track(flag?.value);
  return <b>{flag?.value === 'Buy now' ? 'yes' : 'no'}</b>;
}
`);
    expect(out).toBe(`import { useExperiment } from 'sdk';
import { track } from './parts';

export function C() {
  const flag = useExperiment('exp');
  track(flag?.value);
  return <b>yes</b>;
}
`);
    expect(report).toMatchObject({ sitesFound: 2, sitesHandled: 1 });
  });
});

describe('report', () => {
  it('counts sites, lines and files; formats with the detected style', async () => {
    const r = await run({
      'src/C.tsx': `import { useExperiment } from "./sdk";

export function C() {
  const flag = useExperiment("exp");
  return <b>{flag?.value === "Buy now" ? "yes" : "no"}</b>;
}
`,
    });
    expect(r.report).toMatchObject({
      flagKey: 'exp',
      winner: { key: 'Variant_1', value: 'Buy now' },
      sitesFound: 1,
      sitesHandled: 1,
      unhandled: [],
      filesChanged: ['src/C.tsx'],
      filesDeleted: [],
      linesRemoved: 4,
      linesAdded: 1,
      formatting: 'detected (double quotes, width 80)',
    });
    expect(r.file('src/C.tsx')).toBe(`export function C() {
  return <b>yes</b>;
}
`);
  });

  it('no sites → no changes', async () => {
    const r = await run({ 'src/C.tsx': `export const x = 1;\n` });
    expect(r.report).toMatchObject({ sitesFound: 0, filesChanged: [], linesRemoved: 0 });
    expect(r.changes).toEqual([]);
  });
});

describe('comments to review', () => {
  const NAMES = { control: 'control', Variant_1: 'buy_now', Variant_2: 'one_click' };

  async function withNames(files: Record<string, string>, winner: Winner = 'Variant_1') {
    const project = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, strict: true },
    });
    project.createSourceFile('/repo/node_modules/sdk/index.d.ts', SDK);
    for (const [p, text] of Object.entries(files)) project.createSourceFile(`/repo/${p}`, text);
    const r = await applyCodemod(
      project,
      { ...input(winner), keyToName: NAMES },
      { repoPath: '/repo', format: false },
    );
    return { ...r, file: (p: string) => project.getSourceFile(`/repo/${p}`)?.getFullText() };
  }

  it('lists comments naming a removed variant (value, head token, key, slug), never edits them', async () => {
    const src = `import flagsmith from 'sdk';

/** Order total. The 1-click variant waives the shipping fee. */
export function total(n: number): number {
  if (flagsmith.getValue('exp') === '1-click') return n;
  /* the control flow below is shared; keep in sync with the one-click page and Variant_2 */
  return n + 5; // fee shown on the 'Checkout' button (control group)
}
`;
    const r = await withNames({ 'src/t.ts': src });
    expect(r.report.commentsToReview).toEqual([
      {
        file: 'src/t.ts',
        line: 1,
        text: 'Order total. The 1-click variant waives the shipping fee.',
        mentions: ['1-click'],
      },
      {
        file: 'src/t.ts',
        line: 3,
        text: 'the control flow below is shared; keep in sync with the one-click page and Variant_2',
        mentions: ['Variant_2', 'one-click'],
      },
      {
        file: 'src/t.ts',
        line: 4,
        text: "fee shown on the 'Checkout' button (control group)",
        mentions: ['control', 'Checkout'],
      },
    ]);
    expect(r.file('src/t.ts')).toContain('The 1-click variant waives');
  });

  it('ignores terms that are part of the winner and words inside identifiers', async () => {
    const r = await withNames({
      'src/t.ts': `// controlled input; the control flow; Checkout page; Buy now wins; uncheckout
export const x = 1;
`,
    });
    expect(r.report.commentsToReview).toEqual([]);
  });

  it('flags mentions of deleted files and JSX comments', async () => {
    const r = await withNames(
      {
        'src/One.tsx': `export const One = () => <i>one</i>;\n`,
        'src/Two.tsx': `export const Two = () => <i>two</i>;\n`,
        'src/Page.tsx': `import { useExperiment } from 'sdk';
import { One } from './One';
import { Two } from './Two';

export function Page() {
  const flag = useExperiment('exp');
  return (
    <div>
      {/* One is the 1-click layout */}
      {flag?.value === '1-click' ? <One /> : <Two />}
    </div>
  );
}
`,
      },
      'control',
    );
    expect(r.report.filesDeleted).toEqual(['src/One.tsx']);
    expect(r.report.commentsToReview).toEqual([
      {
        file: 'src/Page.tsx',
        line: expect.any(Number),
        text: 'One is the 1-click layout',
        mentions: ['1-click', 'One'],
      },
    ]);
  });
});
