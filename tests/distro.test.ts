/**
 * distro.test.ts: which system manager owns /usr, from injected filesystem answers.
 */

import { describe, expect, it } from 'vitest';
import { isDistroPath, managedByWording, systemManager, type DistroFs } from '../src/main/platform/distro.js';

function fs(files: string[], dirs: Record<string, string[]> = {}): DistroFs {
  return { exists: async (p) => files.includes(p), list: async (p) => dirs[p] ?? [] };
}

describe('systemManager', () => {
  it('is dnf when dnf5 and the rpm database are there', async () => {
    expect(await systemManager(fs(['/usr/bin/dnf5', '/usr/lib/sysimage/rpm']))).toBe('dnf');
  });

  it('is dnf for a dnf4 system with its database in /var/lib/rpm', async () => {
    expect(await systemManager(fs(['/usr/bin/dnf', '/var/lib/rpm']))).toBe('dnf');
  });

  it('is not dnf with the binary but no rpm database', async () => {
    expect(await systemManager(fs(['/usr/bin/dnf5']))).toBeNull();
  });

  it('is pacman when its local database has entries', async () => {
    expect(await systemManager(fs([], { '/var/lib/pacman/local': ['glibc-2.43-1', 'ALPM_DB_VERSION'] }))).toBe('pacman');
  });

  it('is not pacman when the local database is empty, and is null on neither', async () => {
    expect(await systemManager(fs([], { '/var/lib/pacman/local': [] }))).toBeNull();
    expect(await systemManager(fs([]))).toBeNull();
  });
});

describe('wording and paths', () => {
  it('names the manager, or the system', () => {
    expect(managedByWording('dnf')).toBe('Managed by dnf');
    expect(managedByWording('pacman')).toBe('Managed by pacman');
    expect(managedByWording(null)).toBe('Managed by the system');
  });

  it('owns /usr but not /usr/local or the home folder', () => {
    expect(isDistroPath('/usr/bin/cargo')).toBe(true);
    expect(isDistroPath('/usr/lib/node_modules/npm')).toBe(true);
    expect(isDistroPath('/usr/local/bin/python3')).toBe(false);
    expect(isDistroPath('/home/dev/.cargo/bin/cargo')).toBe(false);
  });
});
