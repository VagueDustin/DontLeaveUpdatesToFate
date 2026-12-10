/**
 * platform/distro.ts: which system package manager owns the files under /usr on this Linux.
 *
 * The shared managers (pip, npm, cargo, rustup) use this to leave a distro's own files alone and to
 * say who to ask instead: "Managed by dnf". The filesystem checks are injectable so tests never read
 * the machine they run on.
 */

import { readdir } from 'node:fs/promises';
import { pathExists } from '../paths.js';

export type SystemManager = 'dnf' | 'pacman';

export interface DistroFs {
  exists(path: string): Promise<boolean>;
  /** Entry names of a directory; an unreadable or missing one is empty. */
  list(path: string): Promise<string[]>;
}

const realFs: DistroFs = {
  exists: pathExists,
  list: (path) => readdir(path).catch(() => [] as string[]),
};

/**
 * dnf when `dnf5` (or `dnf`) is installed and an rpm database is present; pacman when its local
 * database exists and is not empty; null otherwise. Fedora wins a tie, which does not happen in practice.
 */
export async function systemManager(fs: DistroFs = realFs): Promise<SystemManager | null> {
  const hasDnf = (await fs.exists('/usr/bin/dnf5')) || (await fs.exists('/usr/bin/dnf'));
  if (hasDnf && ((await fs.exists('/usr/lib/sysimage/rpm')) || (await fs.exists('/var/lib/rpm')))) return 'dnf';
  if ((await fs.list('/var/lib/pacman/local')).length > 0) return 'pacman';
  return null;
}

/** The held-back wording: "Managed by dnf", or "Managed by the system" when no manager is known. */
export function managedByWording(manager: SystemManager | null): string {
  return `Managed by ${manager ?? 'the system'}`;
}

/** The scan log line for packages the distro owns and the app leaves out: "3 packages managed by dnf are not listed." */
export function notListedLine(count: number, manager: SystemManager | null): string {
  const who = manager ?? 'the system';
  return count === 1
    ? `1 package managed by ${who} is not listed.`
    : `${count} packages managed by ${who} are not listed.`;
}

/**
 * Does this path belong to the distro? Everything under /usr except /usr/local, which is the
 * administrator's, and the /bin and /sbin links into it.
 */
export function isDistroPath(path: string): boolean {
  if (path.startsWith('/usr/local/')) return false;
  return path.startsWith('/usr/') || path.startsWith('/bin/') || path.startsWith('/sbin/');
}
