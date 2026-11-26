import * as prettier from 'prettier';

export interface FormatStyle {
  options: prettier.Options;
  /** How the style was chosen, for the report. */
  source: string;
}

/** Common styles, tried in order when the repo has no prettier config. */
const CANDIDATES: prettier.Options[] = [
  { singleQuote: true, printWidth: 100 },
  { singleQuote: true, printWidth: 80 },
  { singleQuote: false, printWidth: 80 },
  { singleQuote: false, printWidth: 100 },
  { singleQuote: true, printWidth: 120 },
  { singleQuote: false, printWidth: 120 },
];

async function isStable(path: string, text: string, options: prettier.Options): Promise<boolean> {
  try {
    return (await prettier.format(text, { ...options, filepath: path })) === text;
  } catch {
    return false;
  }
}

/**
 * The repo's prettier config if it has one; otherwise the first common style under which every
 * touched file was already formatted (so formatting a touched file changes only what we edited).
 * No match → undefined: files are left as edited rather than restyled.
 */
export async function detectStyle(
  originals: { path: string; text: string }[],
  useRepoConfig: boolean,
): Promise<FormatStyle | undefined> {
  if (useRepoConfig && originals[0]) {
    const file = await prettier.resolveConfigFile(originals[0].path);
    const config = file ? await prettier.resolveConfig(originals[0].path) : null;
    if (config) return { options: config, source: 'repo prettier config' };
  }
  for (const cand of CANDIDATES) {
    const results = await Promise.all(originals.map((o) => isStable(o.path, o.text, cand)));
    if (results.every(Boolean)) {
      return { options: cand, source: `detected (${describe(cand)})` };
    }
  }
  return undefined;
}

function describe(o: prettier.Options): string {
  return `${o.singleQuote ? 'single' : 'double'} quotes, width ${o.printWidth}`;
}

export async function formatText(path: string, text: string, style: FormatStyle): Promise<string> {
  return prettier.format(text, { ...style.options, filepath: path });
}
