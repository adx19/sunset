/**
 * Codemod contract. The input comes from an approved close plan (never from a fresh assessment):
 * the flag now serves `winnerValue` to everyone, so every read of it can be resolved statically.
 */
export interface CodemodInput {
  /** Repo root holding the tsconfig (e.g. `../sunset-demo`). */
  repoPath: string;
  flagKey: string;
  winnerValue: string;
  loserValues: string[];
  /** Variant key → value, every variant incl. control (`{control: 'Checkout', Variant_1: '…'}`). */
  keyToValue: Record<string, string>;
  /** What `hasFeature(key)` / `flag.enabled` now returns. Default true (the shipped flag is on). */
  enabled?: boolean;
}

/** A read of the flag that the codemod did not understand. Never edited. */
export interface UnhandledSite {
  file: string;
  line: number;
  snippet: string;
  reason: string;
}

/** A conversion call (`trackEvent`): analytics, not experiment code, so it is kept. */
export interface KeptAnalytics {
  file: string;
  line: number;
  snippet: string;
}

/** One rewrite, for the PR body. Line numbers refer to the file as it was when the rule ran. */
export interface AppliedRule {
  rule: RuleId;
  file: string;
  line: number;
}

export type RuleId =
  | 'if-statement'
  | 'ternary'
  | 'logical-and'
  | 'jsx-container'
  | 'switch'
  | 'variant-map'
  | 'binding-cleanup'
  | 'exposure-call'
  | 'unreachable-code'
  | 'unused-declarations'
  | 'unused-imports'
  | 'dead-files';

export interface CodemodReport {
  flagKey: string;
  winner: { key: string; value: string };
  sitesFound: number;
  sitesHandled: number;
  unhandled: UnhandledSite[];
  filesChanged: string[];
  filesDeleted: string[];
  linesRemoved: number;
  linesAdded: number;
  keptAnalytics: KeptAnalytics[];
  applied: AppliedRule[];
  /** How touched files were formatted (prettier config, detected style, or none). */
  formatting: string;
}

export interface FileChange {
  /** Repo-relative, forward slashes. */
  path: string;
  before: string;
  /** null = deleted. */
  after: string | null;
}

export interface CodemodResult {
  report: CodemodReport;
  changes: FileChange[];
}

export class CodemodError extends Error {
  override name = 'CodemodError';
}
