import { removeStatement, type RuleContext } from '../edit.js';
import type { Scan } from '../sites.js';

/** `trackExposureEvent(k, …);` → removed (the experiment is over). */
export function exposureCall(scan: Scan, ctx: RuleContext): boolean {
  let changed = false;
  for (const stmt of scan.exposures) {
    if (stmt.wasForgotten()) continue;
    ctx.record('exposure-call', stmt);
    removeStatement(stmt);
    changed = true;
  }
  return changed;
}
