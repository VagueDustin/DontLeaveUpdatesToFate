/**
 * platform/linux.ts: the Linux implementation.
 *
 * Elevation is a stub for now; a later task fills it in. The shape is final so that task only adds
 * behaviour.
 */

import { readFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { delimiter, join } from 'node:path';

import { runCommand } from '../exec.js';
import { diffBrokenShortcuts } from '../shortcuts.js';
import { takeDesktopCensusIn } from './desktop-apps.js';
import { readLoginShellEnv } from './login-env.js';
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

export const linuxPlatform: PlatformServices = {
  id: 'linux',
  revealInFileManager: revealWithShell,
  elevation: {
    kind: 'polkit',
    async available() {
      return false;
    },
    wrap() {
      throw new Error('polkit elevation is not implemented yet');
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
