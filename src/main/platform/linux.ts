/**
 * platform/linux.ts: the Linux implementation.
 *
 * Elevation goes through polkit's `pkexec`, see polkit.ts.
 */

import { readFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { delimiter, join } from 'node:path';

import { resolveBinary, runCommand } from '../exec.js';
import { diffBrokenShortcuts } from '../shortcuts.js';
import { takeDesktopCensusIn } from './desktop-apps.js';
import { readLoginShellEnv } from './login-env.js';
import { PKEXEC_UNAVAILABLE, wrapWithPkexec } from './polkit.js';
import { revealWithShell } from './reveal.js';
import type { PlatformServices } from './types.js';

function osReleaseField(text: string, name: string): string | null {
  const match = new RegExp(`^${name}=(.*)$`, 'm').exec(text);
  if (!match) return null;
  const value = match[1]!.trim().replace(/^(["'])(.*)\1$/, '$2');
  return value.length > 0 ? value : null;
}

/** One header line from `/etc/os-release` and the kernel release, e.g. "Fedora Linux 45 (Forty Five), kernel 7.3.8". */
export function parseOsRelease(text: string, kernel: string): string {
  const pretty = osReleaseField(text, 'PRETTY_NAME');
  const name = osReleaseField(text, 'NAME');
  const version = osReleaseField(text, 'VERSION_ID');
  const distro = pretty ?? (name ? (version ? `${name} ${version}` : name) : 'Linux');
  return `${distro}, kernel ${kernel}`;
}

/** Where launchers live: the system, the user, and both Flatpak export trees. */
function launcherDirs(): string[] {
  const home = homedir();
  return [
    '/usr/share/applications',
    '/usr/local/share/applications',
    join(home, '.local/share/applications'),
    '/var/lib/flatpak/exports/share/applications',
    join(home, '.local/share/flatpak/exports/share/applications'),
  ];
}

const prompts = { shown: 0, declined: 0 };

/** Absolute path of pkexec, set by the first successful `available()`. `wrap` is synchronous, so it reads this. */
let pkexecPath: string | null = null;

export const linuxPlatform: PlatformServices = {
  id: 'linux',
  revealInFileManager: revealWithShell,
  elevation: {
    kind: 'polkit',
    /** Resolves pkexec once and caches it. Callers await this before the first `wrap`. */
    async available() {
      if (pkexecPath === null) pkexecPath = await resolveBinary('pkexec');
      return pkexecPath !== null;
    },
    /** Throws PKEXEC_UNAVAILABLE when pkexec was not found or `available()` has not succeeded yet. */
    wrap(file, args) {
      if (pkexecPath === null) throw new Error(PKEXEC_UNAVAILABLE);
      return wrapWithPkexec(pkexecPath, file, args);
    },
    stats: () => ({ ...prompts }),
    recordPrompt(declined) {
      prompts.shown += 1;
      if (declined) prompts.declined += 1;
    },
  },
  takeAppCensus: () => takeDesktopCensusIn(launcherDirs(), (process.env.PATH ?? '').split(delimiter).filter(Boolean)),
  diffBrokenApps: diffBrokenShortcuts,
  loginShellEnv: () => readLoginShellEnv(process.env.SHELL || '/bin/bash', runCommand),
  async osDescription() {
    const text = await readFile('/etc/os-release', 'utf8').catch(() => '');
    return parseOsRelease(text, release());
  },
};
