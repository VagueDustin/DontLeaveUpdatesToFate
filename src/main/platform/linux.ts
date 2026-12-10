/**
 * platform/linux.ts: the Linux implementation.
 *
 * Elevation, the login shell environment and the app census are stubs for now; later tasks fill them
 * in. The shape is final so those tasks only add behaviour.
 */

import { readFile } from 'node:fs/promises';
import { release } from 'node:os';

import { revealWithShell } from './reveal.js';
import type { AppCensus, PlatformServices } from './types.js';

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
  takeAppCensus: async (): Promise<AppCensus> => new Map(),
  diffBrokenApps: () => [],
  loginShellEnv: async () => null,
  async osDescription() {
    const text = await readFile('/etc/os-release', 'utf8').catch(() => '');
    return parseOsRelease(text, release());
  },
};
