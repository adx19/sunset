import { BRAND } from './brand.js';

/** A command hint users can paste as is: `npx` works without `npm link` (README: optional shortcut). */
export const cliRun = (args: string): string => `npx ${BRAND.cli} ${args}`;
