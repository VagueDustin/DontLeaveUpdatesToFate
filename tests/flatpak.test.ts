/**
 * flatpak.test.ts: the Flatpak provider, against output captured from Flatpak 1.18.6 with LC_ALL=C.
 *
 * Fixtures: `flatpak-list-system.txt` and `flatpak-version.txt` come from the development machine's
 * system installation. `flatpak-remote-ls-updates-user.txt` and `flatpak-list-user.txt` come from a
 * per-user installation holding one app (com.daidouji.oneko) and one runtime
 * (org.gtk.Gtk3theme.Breeze), each moved back one commit with `flatpak update --commit=` so that Flathub
 * really offered a newer one. `flatpak-update-user.txt` is the real `flatpak update --noninteractive -y
 * --user` run that applied the runtime's update, and `flatpak-update-nothing.txt` the same command when
 * nothing was left. The system installation had no updates pending, so its listing is empty.
 *
 * No real flatpak runs here: runCommand is replaced.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, RunOptions } from '../src/main/exec.js';
import type { ProviderInfo, UpdateItem } from '../src/shared/types.js';
import type { ProviderRuntime } from '../src/main/providers/types.js';

const { runCommandMock } = vi.hoisted(() => ({ runCommandMock: vi.fn() }));

vi.mock('../src/main/exec.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/exec.js')>();
  return { ...real, runCommand: (options: RunOptions) => runCommandMock(options) };
});

import { assertSafeArg, isSafePackageId } from '../src/main/exec.js';
import {
  flatpakProvider,
  flatpakUpgradeArgs,
  parseFlatpakInstalled,
  parseFlatpakUpdates,
} from '../src/main/providers/flatpak.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const ok = (stdout: string, extra: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout,
  stderr: '',
  lines: stdout.split('\n'),
  durationMs: 1,
  display: 'stub',
  timedOut: false,
  cancelled: false,
  spawnFailed: false,
  ...extra,
});

function runtime(): ProviderRuntime & { emitted: string[] } {
  const emitted: string[] = [];
  return {
    signal: new AbortController().signal,
    timeoutMs: 60_000,
    emit: (text) => void emitted.push(text),
    emitStream: () => undefined,
    options: { includeSelfUpdatingApps: false, signingKeys: 'refuse' },
    emitted,
  };
}

const info = (environments: string[]): ProviderInfo =>
  ({
    id: 'flatpak',
    label: 'Flatpak',
    binary: '/usr/bin/flatpak',
    version: '1.18.6',
    available: true,
    unavailable: null,
    unavailableDetail: null,
    environments: environments.map((id) => ({ id, label: id, path: `/x/${id}` })),
  }) as unknown as ProviderInfo;

beforeEach(() => {
  runCommandMock.mockReset();
});

describe('parseFlatpakUpdates', () => {
  it('reads an app and a runtime from the captured user listing, flagging the runtime', () => {
    expect(parseFlatpakUpdates(fixture('flatpak-remote-ls-updates-user.txt'))).toEqual([
      {
        ref: 'com.daidouji.oneko',
        name: 'oneko',
        version: '1.2.0',
        branch: 'stable',
        origin: 'flathub',
        runtime: false,
        commit: '7600a16cdee1',
      },
      {
        ref: 'org.gtk.Gtk3theme.Breeze',
        name: 'Breeze GTK theme',
        version: '6.8.4',
        branch: '3.22',
        origin: 'flathub',
        runtime: true,
        commit: '1e317026af47',
      },
    ]);
  });

  it('returns nothing for an empty listing', () => {
    expect(parseFlatpakUpdates(fixture('flatpak-remote-ls-updates-system.txt'))).toEqual([]);
    expect(parseFlatpakUpdates('\n\n')).toEqual([]);
  });

  it('skips a line that is not a listing row', () => {
    expect(parseFlatpakUpdates('Looking for updates...\n')).toEqual([]);
  });
});

describe('parseFlatpakInstalled', () => {
  it('reads version and commit by application and branch', () => {
    const installed = parseFlatpakInstalled(fixture('flatpak-list-user.txt'));
    expect(installed).toEqual([
      { application: 'com.daidouji.oneko', version: '1.2.0', branch: 'stable', commit: '764324392747' },
      { application: 'org.gtk.Gtk3theme.Breeze', version: '6.8.3', branch: '3.22', commit: '4edf6715cce3' },
    ]);
  });

  it('keeps a runtime with no version and several branches of one id', () => {
    const rows = parseFlatpakInstalled(fixture('flatpak-list-system.txt'));
    const gnome = rows.filter((row) => row.application === 'org.gnome.Platform');
    expect(gnome.map((row) => [row.branch, row.version])).toEqual([
      ['50', ''],
      ['51', ''],
    ]);
  });
});

describe('flatpakUpgradeArgs', () => {
  it('updates one ref in the system installation, with no pkexec', () => {
    expect(flatpakUpgradeArgs('system', 'com.discordapp.Discord')).toEqual([
      'update',
      '--noninteractive',
      '-y',
      '--system',
      'com.discordapp.Discord',
    ]);
  });

  it('updates in the user installation', () => {
    expect(flatpakUpgradeArgs('user', 'org.gtk.Gtk3theme.Breeze')).toEqual([
      'update',
      '--noninteractive',
      '-y',
      '--user',
      'org.gtk.Gtk3theme.Breeze',
    ]);
  });

  it('only builds arguments the exec filter accepts', () => {
    for (const arg of flatpakUpgradeArgs('user', 'org.freedesktop.Platform.GL.default//25.08')) {
      expect(() => assertSafeArg(arg, 'linux')).not.toThrow();
    }
  });
});

describe('flatpakProvider', () => {
  it('is a system source that needs no elevation', () => {
    expect(flatpakProvider.id).toBe('flatpak');
    expect(flatpakProvider.label).toBe('Flatpak');
    expect(flatpakProvider.kind).toBe('system');
    expect(flatpakProvider.needsElevation).toBe(false);
    expect(flatpakProvider.upgradeMany).toBeUndefined();
  });

  it('scans each installation separately and builds rows from the captured output', async () => {
    runCommandMock.mockImplementation(async (options: RunOptions) => {
      const args = options.args;
      if (args[0] === 'remote-ls') {
        return ok(args.includes('--user') ? fixture('flatpak-remote-ls-updates-user.txt') : fixture('flatpak-remote-ls-updates-system.txt'));
      }
      return ok(args.includes('--user') ? fixture('flatpak-list-user.txt') : fixture('flatpak-list-system.txt'));
    });

    const rt = runtime();
    const items = await flatpakProvider.scan(info(['user', 'system']), rt);

    expect(items.map((item) => [item.key, item.id, item.environment, item.source])).toEqual([
      ['flatpak:user:com.daidouji.oneko', 'com.daidouji.oneko', 'user', 'flathub'],
      ['flatpak:user:org.gtk.Gtk3theme.Breeze', 'org.gtk.Gtk3theme.Breeze', 'user', 'flathub'],
    ]);
    // The app is 1.2.0 on both sides, so the commit tells the two apart.
    const app = items[0]!;
    expect(app.currentVersion).toBe('1.2.0 (764324392747)');
    expect(app.availableVersion).toBe('1.2.0 (7600a16cdee1)');
    expect(app.uncertain).toBe(false);
    expect(items[1]!.currentVersion).toBe('6.8.3');
    expect(items[1]!.availableVersion).toBe('6.8.4');

    for (const call of runCommandMock.mock.calls) {
      const options = call[0] as RunOptions;
      expect(options.extraEnv).toMatchObject({ LC_ALL: 'C' });
      for (const arg of options.args) expect(() => assertSafeArg(arg, 'linux')).not.toThrow();
    }
  });

  it('names a branch in the id when several branches of it are installed', async () => {
    const updates =
      'GL\torg.freedesktop.Platform.GL.default\t26.2.9\t26.08\tflathub\truntime/org.freedesktop.Platform.GL.default/x86_64/26.08\tbbbbbbbbbbbb\n' +
      'Discord\tcom.discordapp.Discord\t1.0.174\tstable\tflathub\tapp/com.discordapp.Discord/x86_64/stable\tcccccccccccc\n';
    runCommandMock.mockImplementation(async (options: RunOptions) =>
      options.args[0] === 'remote-ls' ? ok(updates) : ok(fixture('flatpak-list-system.txt')),
    );

    const items = await flatpakProvider.scan(info(['system']), runtime());
    expect(items.map((item) => item.id)).toEqual(['org.freedesktop.Platform.GL.default//26.08', 'com.discordapp.Discord']);
    for (const item of items) expect(isSafePackageId(item.id)).toBe(true);
    expect(items[0]!.currentVersion).toBe('26.2.8');
    expect(items[0]!.availableVersion).toBe('26.2.9');
    expect(items[1]!.currentVersion).toBe('1.0.173');
    expect(items[1]!.availableVersion).toBe('1.0.174');
  });

  it('fails the scan when every installation fails, and keeps the rows of one that works', async () => {
    runCommandMock.mockImplementation(async (options: RunOptions) => {
      if (options.args.includes('--system')) return ok('', { code: 1, stderr: 'error: remote unreachable' });
      return ok(options.args[0] === 'remote-ls' ? fixture('flatpak-remote-ls-updates-user.txt') : fixture('flatpak-list-user.txt'));
    });
    const rt = runtime();
    const items = await flatpakProvider.scan(info(['user', 'system']), rt);
    expect(items).toHaveLength(2);

    runCommandMock.mockImplementation(async () => ok('', { code: 1, stderr: 'error: remote unreachable' }));
    await expect(flatpakProvider.scan(info(['system']), runtime())).rejects.toThrow(/unreachable/);
  });

  it('upgrades a user item with --user and no pkexec', async () => {
    runCommandMock.mockResolvedValue(ok(fixture('flatpak-update-user.txt')));
    const item = { id: 'org.gtk.Gtk3theme.Breeze', environment: 'user' } as UpdateItem;

    const result = await flatpakProvider.upgrade(item, info(['user', 'system']), runtime());

    const options = runCommandMock.mock.calls[0]![0] as RunOptions;
    expect(options.file).toBe('/usr/bin/flatpak');
    expect(options.args).toEqual(['update', '--noninteractive', '-y', '--user', 'org.gtk.Gtk3theme.Breeze']);
    expect(options.uninterruptible).toBeFalsy();
    expect(result.viaPkexec).toBeFalsy();
  });

  it('upgrades a system item with --system', async () => {
    runCommandMock.mockResolvedValue(ok(fixture('flatpak-update-nothing.txt')));
    const item = { id: 'com.discordapp.Discord', environment: 'system' } as UpdateItem;
    await flatpakProvider.upgrade(item, info(['user', 'system']), runtime());
    expect((runCommandMock.mock.calls[0]![0] as RunOptions).args).toEqual([
      'update',
      '--noninteractive',
      '-y',
      '--system',
      'com.discordapp.Discord',
    ]);
  });

  it('refuses to upgrade in another installation when the item installation is gone', async () => {
    const item = { id: 'com.discordapp.Discord', environment: 'system' } as UpdateItem;
    await expect(flatpakProvider.upgrade(item, info(['user']), runtime())).rejects.toThrow(/no longer/);
    expect(runCommandMock).not.toHaveBeenCalled();
  });
});
