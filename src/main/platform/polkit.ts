/**
 * platform/polkit.ts: running a command as root through polkit's `pkexec`.
 *
 * pkexec shows the desktop session's own password dialog, so the app never sees a password. It also
 * clears the environment, so the wrapped tool must be an absolute path and take its options as arguments.
 */

import { isAbsolute } from 'node:path';

export const PKEXEC_DECLINED = 'Administrator password was not entered.';
export const PKEXEC_UNAVAILABLE =
  'No password dialog is available in this desktop session, so this needs a terminal.';

/** The command rewritten to run through `pkexec`, with the tool's absolute path as pkexec's first argument. */
export function wrapWithPkexec(pkexec: string, file: string, args: string[]): { file: string; args: string[] } {
  if (!isAbsolute(file)) throw new Error(`pkexec needs an absolute tool path, got "${file}"`);
  return { file: pkexec, args: [file, ...args] };
}

/** 126: dialog dismissed. 127: not authorized or no agent. Any other code is the tool's own result. */
export function pkexecOutcome(code: number | null): 'declined' | 'unavailable' | null {
  if (code === 126) return 'declined';
  if (code === 127) return 'unavailable';
  return null;
}
