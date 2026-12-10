/**
 * self-update-linux.test.ts: how a Linux copy decides its channel, which asset it is offered, and the
 * helper that swaps an AppImage in place.
 *
 * The swap test runs the real script in a temp directory, under a path with spaces and an apostrophe on
 * purpose: the product name is "Don't Leave Updates To Fate", so a quoting mistake would only ever show
 * up on a real update.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CommandResult } from '../src/main/exec.js';
import {
  appImageLocationWritable,
  installCommandFor,
  linuxChannel,
  packageOwnerOf,
  type AppImageSwapRequest,
} from '../src/main/platform/linux-update.js';
import { assetFor, pruneDownloads, type Asset } from '../src/main/release.js';
import { SelfUpdater } from '../src/main/self-update.js';

const linux = process.platform === 'linux';

const assets: Asset[] = [
  { name: 'DontLeaveUpdatesToFate-1.9.0-setup.exe', size: 1, url: 'https://github.com/a' },
  { name: 'DontLeaveUpdatesToFate-1.9.0-arm64.dmg', size: 1, url: 'https://github.com/b' },
  { name: 'DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage', size: 1, url: 'https://github.com/c' },
  { name: 'DontLeaveUpdatesToFate-1.9.0-x86_64.rpm', size: 1, url: 'https://github.com/d' },
  { name: 'DontLeaveUpdatesToFate-1.9.0-x86_64.pacman', size: 1, url: 'https://github.com/e' },
  { name: 'SHA256SUMS-1.9.0.txt', size: 1, url: 'https://github.com/f' },
];

describe('linuxChannel', () => {
  it('an AppImage announces itself through APPIMAGE', () => {
    expect(linuxChannel({ APPIMAGE: '/x/a.AppImage' }, null)).toBe('appimage');
  });

  it('a system-installed copy follows the package manager that owns it', () => {
    expect(linuxChannel({}, 'rpm')).toBe('rpm');
    expect(linuxChannel({}, 'pacman')).toBe('pacman');
  });

  it('a copy unpacked by hand is treated like a development run', () => {
    expect(linuxChannel({}, null)).toBe('dev');
  });
});

describe('assetFor on Linux', () => {
  it('picks the right one of the three Linux assets per channel', () => {
    expect(assetFor(assets, 'appimage', 'linux')?.name).toBe('DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage');
    expect(assetFor(assets, 'rpm', 'linux')?.name).toBe('DontLeaveUpdatesToFate-1.9.0-x86_64.rpm');
    expect(assetFor(assets, 'pacman', 'linux')?.name).toBe('DontLeaveUpdatesToFate-1.9.0-x86_64.pacman');
  });

  it('offers nothing to a dev build', () => {
    expect(assetFor(assets, 'dev', 'linux')).toBeNull();
  });

  it('offers nothing when the release lacks that format', () => {
    expect(assetFor(assets.filter((a) => !a.name.endsWith('.rpm')), 'rpm', 'linux')).toBeNull();
  });
});

describe('installCommandFor', () => {
  it('names the one command that installs the package', () => {
    expect(installCommandFor('rpm', '/home/dev/Downloads/DontLeaveUpdatesToFate-1.9.0-x86_64.rpm')).toBe(
      'sudo dnf install /home/dev/Downloads/DontLeaveUpdatesToFate-1.9.0-x86_64.rpm',
    );
    expect(installCommandFor('pacman', '/home/dev/Downloads/DontLeaveUpdatesToFate-1.9.0-x86_64.pacman')).toBe(
      'sudo pacman -U /home/dev/Downloads/DontLeaveUpdatesToFate-1.9.0-x86_64.pacman',
    );
  });

  it('quotes a path that needs it', () => {
    expect(installCommandFor('rpm', "/home/d e v/it's/a.rpm")).toBe(`sudo dnf install '/home/d e v/it'\\''s/a.rpm'`);
  });
});

describe('packageOwnerOf', () => {
  const answer = (code: number | null): CommandResult =>
    ({ code, stdout: '', stderr: '', lines: [], timedOut: false, cancelled: false, spawnFailed: false, durationMs: 0, display: '' }) satisfies CommandResult;

  it('asks rpm first and trusts exit 0', async () => {
    const asked: string[][] = [];
    const owner = await packageOwnerOf(
      '/opt/app/dont-leave-updates-to-fate',
      async (o) => (asked.push([o.file, ...o.args]), answer(0)),
      async (c) => `/usr/bin/${c}`,
    );
    expect(owner).toBe('rpm');
    expect(asked).toEqual([['/usr/bin/rpm', '-qf', '/opt/app/dont-leave-updates-to-fate']]);
  });

  it('falls through to pacman, and to nobody', async () => {
    const run = async (o: { file: string }): Promise<CommandResult> => answer(o.file.endsWith('pacman') ? 0 : 1);
    const resolve = async (c: string): Promise<string | null> => `/usr/bin/${c}`;
    expect(await packageOwnerOf('/x', run, resolve)).toBe('pacman');
    expect(await packageOwnerOf('/x', async () => answer(1), resolve)).toBeNull();
    expect(await packageOwnerOf('/x', async () => answer(0), async () => null)).toBeNull();
  });
});

describe('pruneDownloads', () => {
  it('cleans up old Linux packages, and nothing else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dlutf-dl-'));
    const ours = [
      'DontLeaveUpdatesToFate-1.8.0-x86_64.AppImage',
      'DontLeaveUpdatesToFate-1.8.0-x86_64.rpm',
      'DontLeaveUpdatesToFate-1.8.0-x86_64.pacman',
    ];
    for (const n of [...ours, 'holiday.rpm', 'other-1.0-x86_64.AppImage']) writeFileSync(join(dir, n), 'x');
    await pruneDownloads(dir);
    for (const n of ours) expect(existsSync(join(dir, n))).toBe(false);
    expect(existsSync(join(dir, 'holiday.rpm'))).toBe(true);
    expect(existsSync(join(dir, 'other-1.0-x86_64.AppImage'))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe.skipIf(!linux)('appImageLocationWritable', () => {
  it('accepts a folder this user can write and refuses one they cannot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dlutf-app-'));
    expect(await appImageLocationWritable(join(dir, 'a.AppImage'))).toBe(true);
    chmodSync(dir, 0o555);
    // root ignores the mode, so this half only means something for an ordinary user.
    if (process.getuid?.() !== 0) expect(await appImageLocationWritable(join(dir, 'a.AppImage'))).toBe(false);
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe.skipIf(!linux)('swap-appimage.sh', () => {
  const script = join(import.meta.dirname, '..', 'resources', 'linux', 'swap-appimage.sh');
  const name = "Don't Leave Updates To Fate.AppImage";
  let root: string;

  const run = (env: Record<string, string>) =>
    spawnSync(script, [], {
      // 2147483646 is a pid that does not exist, standing for an app that has already exited.
      env: { ...process.env, SWAP_PID: '2147483646', SWAP_RELAUNCH: '/bin/true', ...env },
      encoding: 'utf8',
      timeout: 30_000,
    });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "dlutf swap's "));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('ships executable', () => {
    expect(statSync(script).mode & 0o111).not.toBe(0);
  });

  it('replaces the target, makes it executable, and logs it', () => {
    const apps = join(root, 'Apps one');
    mkdirSync(apps);
    const target = join(apps, name);
    const downloaded = join(root, "DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage");
    writeFileSync(target, 'old', { mode: 0o755 });
    writeFileSync(downloaded, 'new', { mode: 0o644 });
    const log = join(root, 'swap.log');

    const result = run({ SWAP_DOWNLOADED: downloaded, SWAP_TARGET: target, SWAP_LOG: log });

    expect(result.status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(statSync(target).mode & 0o111).not.toBe(0);
    expect(existsSync(join(apps, '.dlutf-staged.AppImage'))).toBe(false);
    expect(existsSync(downloaded)).toBe(false);
    expect(readFileSync(log, 'utf8')).toMatch(/swapped/);
  });

  it('leaves the target untouched when the downloaded file is missing', () => {
    const apps = join(root, 'Apps two');
    mkdirSync(apps);
    const target = join(apps, name);
    writeFileSync(target, 'old', { mode: 0o755 });
    const log = join(root, 'swap2.log');

    const result = run({ SWAP_DOWNLOADED: join(root, 'missing.AppImage'), SWAP_TARGET: target, SWAP_LOG: log });

    expect(result.status).not.toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(readFileSync(log, 'utf8')).toMatch(/could not/i);
  });
});

describe('SelfUpdater on Linux', () => {
  const base = {
    currentVersion: '1.8.1',
    downloadDir: tmpdir(),
    workDir: tmpdir(),
    log: () => undefined,
  };
  const ready = (updater: SelfUpdater, downloaded: string): void => {
    Object.assign(updater as unknown as { state: object }, {
      state: { ...updater.snapshot, stage: 'ready', downloaded, verified: true },
    });
  };

  it('on an AppImage, hands the verified file and the target to the swap helper', () => {
    const requests: AppImageSwapRequest[] = [];
    const updater = new SelfUpdater({
      ...base,
      channel: 'appimage',
      targetExe: "/home/dev/Apps/Don't Leave.AppImage",
      onState: () => undefined,
      linux: { helper: '/x/swap-appimage.sh', blocked: null, swap: (r) => (requests.push(r), true) },
    });
    ready(updater, '/home/dev/Downloads/DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage');

    expect(updater.install()).toBe(true);
    expect(requests).toEqual([
      {
        helper: '/x/swap-appimage.sh',
        downloaded: '/home/dev/Downloads/DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage',
        target: "/home/dev/Apps/Don't Leave.AppImage",
        log: join(tmpdir(), 'handover.log'),
        pid: process.pid,
      },
    ]);
  });

  it('on an AppImage in a folder it cannot write, says why and never starts the helper', () => {
    let started = false;
    const reason = 'Move the AppImage to a folder you can write to, to update it here.';
    const updater = new SelfUpdater({
      ...base,
      channel: 'appimage',
      targetExe: '/opt/a.AppImage',
      onState: () => undefined,
      linux: { helper: '/x/swap-appimage.sh', blocked: reason, swap: () => (started = true) },
    });
    expect(updater.snapshot.blocked).toBe(reason);
    ready(updater, '/x.AppImage');
    expect(updater.install()).toBe(false);
    expect(started).toBe(false);
  });

  it.each([
    ['rpm', 'DontLeaveUpdatesToFate-1.9.0-x86_64.rpm', 'sudo dnf install'],
    ['pacman', 'DontLeaveUpdatesToFate-1.9.0-x86_64.pacman', 'sudo pacman -U'],
  ] as const)('on %s, verifies the download and shows the command without spawning anything', async (channel, file, command) => {
    const dir = mkdtempSync(join(tmpdir(), 'dlutf-pkg-'));
    const body = Buffer.from('package bytes');
    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256').update(body).digest('hex');
    const release = {
      tag_name: 'v1.9.0',
      assets: [
        { name: file, size: body.length, browser_download_url: `https://github.com/x/${file}` },
        { name: 'SHA256SUMS-1.9.0.txt', size: 1, browser_download_url: 'https://github.com/x/SHA256SUMS-1.9.0.txt' },
      ],
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/releases/latest')) return Response.json(release);
      if (u.endsWith('.txt')) return new Response(`${digest}  ${file}\n`);
      return new Response(body, { headers: { 'content-length': String(body.length) } });
    }) as typeof fetch;

    let swapped = false;
    const states: Array<{ installCommand: string | null }> = [];
    try {
      const updater = new SelfUpdater({
        ...base,
        downloadDir: dir,
        channel,
        targetExe: '/usr/lib/dont-leave-updates-to-fate/dont-leave-updates-to-fate',
        onState: (s) => states.push(s),
        linux: { helper: '/x/swap-appimage.sh', blocked: null, swap: () => (swapped = true) },
      });
      await updater.check();
      const state = await updater.download();

      expect(state.stage).toBe('ready');
      expect(state.verified).toBe(true);
      expect(state.installCommand).toBe(`${command} ${join(dir, file)}`);
      expect(updater.install()).toBe(false);
      expect(swapped).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
