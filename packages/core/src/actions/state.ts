import { BRAND } from '../brand.js';
import type { FlagState } from '../flagsmith/schemas.js';

/** Enough of a variant to read a flag state (plan variants and snapshot variants both fit). */
export interface StateVariant {
  key: string;
  display: string;
  /** null = control (the flag's own value, gets 100 − the treatment weights). */
  optionId: number | null;
}

export interface ScopeSplit {
  /** `default` or `segment:<id>`. */
  id: string;
  label: string;
  enabled: boolean;
  split: { key: string; display: string; weight: number }[];
}

/** Each scope of the flag (environment default, then segment overrides) with its cohort split. */
export function flagScopes(
  state: FlagState,
  variants: StateVariant[],
  experimentSegmentId: number | null = null,
): ScopeSplit[] {
  const ordered = [...variants].sort((a, b) =>
    a.optionId === null ? -1 : b.optionId === null ? 1 : 0,
  );
  const split = (ws: { id: number; weight: number }[]) => {
    const treat = ordered
      .filter((v) => v.optionId !== null)
      .map((v) => ({
        key: v.key,
        display: v.display,
        weight: ws.find((w) => w.id === v.optionId)?.weight ?? 0,
      }));
    const rest = Math.max(0, 100 - treat.reduce((a, t) => a + t.weight, 0));
    const control = ordered.find((v) => v.optionId === null);
    return control
      ? [{ key: control.key, display: control.display, weight: rest }, ...treat]
      : treat;
  };
  return [
    {
      id: 'default',
      label: 'everyone else (environment default)',
      enabled: state.environment_default.enabled,
      split: split(state.environment_default.variants),
    },
    ...state.segment_overrides.map((o) => ({
      id: `segment:${o.segment.id}`,
      label:
        o.segment.id === experimentSegmentId
          ? `experiment cohort (segment ${o.segment.id})`
          : `segment override ${o.segment.id}`,
      enabled: o.enabled,
      split: split(o.variants),
    })),
  ];
}

/** The scope is enabled and sends 100% to `key`. */
export const servesOnly = (scope: ScopeSplit, key: string): boolean =>
  scope.enabled && scope.split.find((x) => x.key === key)?.weight === 100;

/**
 * What close prints for an already completed experiment: the live state per scope and the manual
 * fix in the Flagsmith UI. Nothing is changed (the override can't be edited through the API).
 */
export function completedReport(o: {
  experimentName: string;
  flagName: string;
  state: FlagState;
  variants: StateVariant[];
  winner: StateVariant;
}): string[] {
  const scopes = flagScopes(o.state, o.variants);
  const w = o.winner.display;
  const lines = [
    `"${o.experimentName}" is already completed. Flagsmith rejects a rollout after complete, and its public flag`,
    `API can't change the experiment's segment override, so ${BRAND.cli} close changes nothing here.`,
    '',
    `What ${o.flagName} serves now:`,
    ...scopes.map(
      (s) =>
        `  ${servesOnly(s, o.winner.key) ? '✓' : '✗'} ${s.label}: ${s.split.map((x) => `${x.display} ${x.weight}%`).join(' · ')}${s.enabled ? '' : ' (disabled)'}`,
    ),
  ];
  const todo = scopes.filter((s) => !servesOnly(s, o.winner.key));
  if (!todo.length)
    return [...lines, '', `Every scope already sends 100% to ${w}. Nothing to fix.`];
  return [
    ...lines,
    '',
    'Manual fix in the Flagsmith UI (Features → ' + o.flagName + ' → this environment):',
    ...todo.map(
      (s, i) =>
        `  ${i + 1}. ${s.id === 'default' ? 'Value tab (environment default)' : `Segment Overrides tab, segment ${s.id.slice(8)}`}: enabled, ${w} 100%, every other variant 0%`,
    ),
    `  ${todo.length + 1}. Check it: open the app in a fresh browser profile; it should show ${w}.`,
  ];
}
