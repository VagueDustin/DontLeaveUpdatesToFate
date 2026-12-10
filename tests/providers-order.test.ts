import { describe, expect, it } from 'vitest';

import { providersFor } from '../src/main/providers/index.js';
import { normaliseSettings } from '../src/main/settings.js';

describe('providersFor', () => {
  it('orders Mac providers as the spec lists them', () => {
    expect(providersFor('darwin').map((p) => p.id)).toEqual([
      'brew',
      'brew-cask',
      'mas',
      'softwareupdate',
      'uv-tool',
      'uv-python',
      'npm',
      'pnpm',
      'pip',
      'cargo',
      'rustup',
    ]);
  });

  it('keeps the Windows list unchanged', () => {
    expect(providersFor('win32').map((p) => p.id)).toEqual([
      'winget',
      'chocolatey',
      'scoop',
      'npm',
      'pnpm',
      'pip',
      'cargo',
      'rustup',
    ]);
  });
});

describe('providersFor linux', () => {
  it('lists the Linux providers, with no Windows or macOS system source', () => {
    const ids = providersFor('linux').map((p) => p.id);
    expect(ids).toEqual(['dnf', 'flatpak', 'fwupd', 'uv-tool', 'uv-python', 'npm', 'pnpm', 'pip', 'cargo', 'rustup']);
    for (const foreign of ['winget', 'chocolatey', 'scoop', 'brew', 'brew-cask', 'mas', 'softwareupdate']) {
      expect(ids).not.toContain(foreign);
    }
  });
});

// TODO(Task 11): once the CachyOS container exists, capture tests/fixtures/os-release-cachyos.txt
// and add its parseOsRelease assertion to tests/linux-platform.test.ts.

describe('includeSelfUpdatingApps setting', () => {
  it('defaults to off, matching brew', () => {
    expect(normaliseSettings({}).includeSelfUpdatingApps).toBe(false);
  });

  it('keeps an explicit choice', () => {
    expect(normaliseSettings({ includeSelfUpdatingApps: true }).includeSelfUpdatingApps).toBe(true);
  });

  it('accepts the Mac provider ids in the disabled list', () => {
    expect(normaliseSettings({ disabledProviders: ['brew-cask', 'nope'] }).disabledProviders).toEqual(['brew-cask']);
  });
});
