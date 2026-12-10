/**
 * desktop-apps.test.ts: the .desktop launcher census on Linux. Fixtures are real entries copied
 * unmodified from /usr/share/applications and the system Flatpak exports.
 */

import { chmod, copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseDesktopEntry, takeDesktopCensusIn } from '../src/main/platform/desktop-apps.js';
import { diffBrokenShortcuts } from '../src/main/shortcuts.js';

const fixtureDir = join(import.meta.dirname, 'fixtures', 'desktop');
const fixture = (name: string): string => readFileSync(join(fixtureDir, name), 'utf8');

const temps: string[] = [];
async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dlutf-desktop-'));
  temps.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('parseDesktopEntry', () => {
  it('prefers TryExec', () => {
    expect(parseDesktopEntry(fixture('org.gnome.baobab.desktop'))).toEqual({ name: 'Disk Usage Analyzer', program: 'baobab' });
  });

  it('reads only the main group, not the Desktop Action groups after it', () => {
    expect(parseDesktopEntry(fixture('com.mitchellh.ghostty.desktop'))).toEqual({ name: 'Ghostty', program: 'ghostty' });
  });

  it('takes the first word of a Flatpak export Exec line', () => {
    expect(parseDesktopEntry(fixture('com.discordapp.Discord.desktop'))).toEqual({ name: 'Discord', program: '/usr/bin/flatpak' });
  });

  it('still counts NoDisplay entries', () => {
    expect(parseDesktopEntry(fixture('gcr-viewer.desktop'))?.program).toBe('/usr/bin/gcr-viewer');
  });

  it('skips Hidden=true entries', () => {
    expect(parseDesktopEntry(fixture('wine-mime-msi.desktop'))).toBeNull();
  });

  it('skips a leading env and its assignments, and field codes', () => {
    const text = '[Desktop Entry]\nName=X\nExec=env GDK_BACKEND=x11 FOO="a b" /opt/x/bin/x %U\n';
    expect(parseDesktopEntry(text)).toEqual({ name: 'X', program: '/opt/x/bin/x' });
    expect(parseDesktopEntry('[Desktop Entry]\nName=Y\nExec="/opt/My App/run" %f\n')?.program).toBe('/opt/My App/run');
  });

  it('returns null with no Exec', () => {
    expect(parseDesktopEntry('[Desktop Entry]\nName=Z\nType=Directory\n')).toBeNull();
  });
});

// The census reads executable bits and absolute POSIX paths; Windows has neither, and its own census.
describe.skipIf(process.platform === 'win32')('takeDesktopCensusIn', () => {
  it('marks an entry unhealthy when its program is gone, and diffBrokenShortcuts names exactly it', async () => {
    const apps = await temp();
    const bin = await temp();
    await copyFile(join(fixtureDir, 'org.gnome.baobab.desktop'), join(apps, 'org.gnome.baobab.desktop'));
    await copyFile(join(fixtureDir, 'com.mitchellh.ghostty.desktop'), join(apps, 'com.mitchellh.ghostty.desktop'));
    await copyFile(join(fixtureDir, 'wine-mime-msi.desktop'), join(apps, 'wine-mime-msi.desktop'));
    await writeFile(join(apps, 'notes.txt'), 'not a launcher');
    for (const exe of ['baobab', 'ghostty']) {
      await writeFile(join(bin, exe), '#!/bin/sh\n');
      await chmod(join(bin, exe), 0o755);
    }

    const before = await takeDesktopCensusIn([apps, join(apps, 'missing-dir')], [bin]);
    expect(before.size).toBe(2);
    expect([...before.values()].every((r) => r.ok)).toBe(true);

    await rm(join(bin, 'baobab'));
    const after = await takeDesktopCensusIn([apps], [bin]);
    expect(diffBrokenShortcuts(before, after)).toEqual([
      { shortcut: join(apps, 'org.gnome.baobab.desktop'), name: 'Disk Usage Analyzer', target: 'baobab' },
    ]);
  });

  it('treats a non-executable file and an absolute missing path as unhealthy', async () => {
    const apps = await temp();
    const bin = await temp();
    await writeFile(join(bin, 'baobab'), 'data');
    await chmod(join(bin, 'baobab'), 0o644);
    await copyFile(join(fixtureDir, 'org.gnome.baobab.desktop'), join(apps, 'a.desktop'));
    await writeFile(join(apps, 'b.desktop'), `[Desktop Entry]\nName=Gone\nExec=${join(apps, 'gone')} %U\n`);
    const census = await takeDesktopCensusIn([apps], [bin]);
    expect([...census.values()].map((r) => r.ok)).toEqual([false, false]);
  });

  it('skips unreadable entries without losing the rest', async () => {
    const apps = await temp();
    await mkdir(join(apps, 'dir.desktop'));
    await copyFile(join(fixtureDir, 'org.gnome.baobab.desktop'), join(apps, 'a.desktop'));
    expect((await takeDesktopCensusIn([apps], [])).size).toBe(1);
  });
});
