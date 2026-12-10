/**
 * self-update-linux.test.ts: how a Linux copy decides its channel, which asset it is offered, and the
 * helper that swaps an AppImage in place.
 *
 * The swap test runs the real script in a temp directory, under a path with spaces and an apostrophe on
 * purpose: the product name is "Don't Leave Updates To Fate", so a quoting mistake would only ever show
 * up on a real update.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assertSafeArg, type CommandResult } from '../src/main/exec.js';
import {
  appImageLocationWritable,
  appImageTarget,
  installCommandFor,
  linuxChannel,
  packageOwnerOf,
  startAppImageSwap,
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
  const answer = (code: number | null, stdout = ''): CommandResult =>
    ({ code, stdout, stderr: '', lines: [], timedOut: false, cancelled: false, spawnFailed: false, durationMs: 0, display: '' }) satisfies CommandResult;
  const exe = "/opt/Don't Leave Updates To Fate/dont-leave-updates-to-fate";
  const resolve = async (c: string): Promise<string | null> => `/usr/bin/${c}`;

  /** A runner that applies the real argument filter first, as runCommand does, then answers. */
  const filtered =
    (reply: (file: string, args: string[]) => CommandResult, asked: string[][] = []) =>
    async (o: { file: string; args: string[] }): Promise<CommandResult> => {
      for (const arg of o.args) assertSafeArg(arg, 'linux');
      asked.push([o.file, ...o.args]);
      return reply(o.file, o.args);
    };

  it('asks by package name, so the apostrophe in the install path never reaches an argument', async () => {
    const asked: string[][] = [];
    const owner = await packageOwnerOf(
      exe,
      filtered((_f, args) => answer(0, args[0] === '-ql' ? `/opt/Don't Leave Updates To Fate\n${exe}\n` : 'x'), asked),
      resolve,
    );
    expect(owner).toBe('rpm');
    expect(asked).toEqual([
      ['/usr/bin/rpm', '-q', 'dont-leave-updates-to-fate'],
      ['/usr/bin/rpm', '-ql', 'dont-leave-updates-to-fate'],
    ]);
  });

  it('reads pacman -Ql lines, which are "<pkg> <path>"', async () => {
    const run = filtered((f, args) => {
      if (f.endsWith('rpm')) return answer(1);
      return answer(
        0,
        args[0] === '-Ql'
          ? `dont-leave-updates-to-fate /usr/\ndont-leave-updates-to-fate ${exe}\n`
          : 'dont-leave-updates-to-fate 1.8.1-1',
      );
    });
    expect(await packageOwnerOf(exe, run, resolve)).toBe('pacman');
  });

  it('is not fooled by an installed package whose files do not include this executable', async () => {
    const run = filtered(() => answer(0, '/opt/elsewhere/dont-leave-updates-to-fate\n'));
    expect(await packageOwnerOf(exe, run, resolve)).toBeNull();
  });

  it('is null when neither package is installed or neither tool exists', async () => {
    expect(await packageOwnerOf(exe, filtered(() => answer(1)), resolve)).toBeNull();
    expect(await packageOwnerOf(exe, filtered(() => answer(0)), async () => null)).toBeNull();
  });

  it('logs a failure to ask instead of swallowing it', async () => {
    const lines: string[] = [];
    const run = async (): Promise<CommandResult> => {
      throw new Error('boom');
    };
    expect(await packageOwnerOf(exe, run, resolve, (t) => lines.push(t))).toBeNull();
    expect(lines.join('\n')).toMatch(/boom/);
  });
});

describe.skipIf(!linux)('appImageTarget', () => {
  const make = () => {
    const root = mkdtempSync(join(tmpdir(), 'dlutf-ai-'));
    const mount = join(root, 'mount');
    mkdirSync(mount);
    writeFileSync(join(mount, 'app'), 'x');
    const image = join(root, 'Renamed app');
    writeFileSync(image, 'x');
    return { root, mount, image, exe: join(mount, 'app') };
  };

  it('accepts APPIMAGE and APPDIR with the executable under the mount, whatever the file is called', async () => {
    const t = make();
    expect(await appImageTarget({ APPIMAGE: t.image, APPDIR: t.mount }, t.exe)).toBe(t.image);
    rmSync(t.root, { recursive: true, force: true });
  });

  it('refuses an inherited APPIMAGE: the executable is not under APPDIR', async () => {
    const t = make();
    const other = join(t.root, 'installed');
    writeFileSync(other, 'x');
    expect(await appImageTarget({ APPIMAGE: t.image, APPDIR: t.mount }, other)).toBeNull();
    rmSync(t.root, { recursive: true, force: true });
  });

  it('refuses an APPDIR that merely shares a name prefix with the executable folder', async () => {
    const t = make();
    const sibling = `${t.mount}-two`;
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'app'), 'x');
    expect(await appImageTarget({ APPIMAGE: t.image, APPDIR: t.mount }, join(sibling, 'app'))).toBeNull();
    rmSync(t.root, { recursive: true, force: true });
  });

  it('refuses without APPDIR, and when the target is not a regular file', async () => {
    const t = make();
    expect(await appImageTarget({ APPIMAGE: t.image }, t.exe)).toBeNull();
    expect(await appImageTarget({ APPDIR: t.mount }, t.exe)).toBeNull();
    expect(await appImageTarget({ APPIMAGE: t.mount, APPDIR: t.mount }, t.exe)).toBeNull();
    expect(await appImageTarget({ APPIMAGE: join(t.root, 'gone'), APPDIR: t.mount }, t.exe)).toBeNull();
    rmSync(t.root, { recursive: true, force: true });
  });

  it('follows a symlinked executable to its real place', async () => {
    const t = make();
    const link = join(t.root, 'link');
    symlinkSync(t.exe, link);
    expect(await appImageTarget({ APPIMAGE: t.image, APPDIR: t.mount }, link)).toBe(t.image);
    rmSync(t.root, { recursive: true, force: true });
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
  // Real executables, because the helper relaunches the target. The marker line is what assertions read.
  const image = (marker: string): string => `#!/bin/sh\n# ${marker}\nexit 0\n`;
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  let root: string;

  const run = (env: Record<string, string>) =>
    spawnSync(script, [], {
      // 2147483646 is a pid that does not exist, standing for an app that has already exited.
      env: { ...process.env, SWAP_PID: '2147483646', ...env },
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
    const downloaded = join(root, 'DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage');
    writeFileSync(target, image('old'), { mode: 0o755 });
    writeFileSync(downloaded, image('new'), { mode: 0o644 });
    const log = join(root, 'swap.log');

    const result = run({ SWAP_DOWNLOADED: downloaded, SWAP_SHA256: sha(image('new')), SWAP_TARGET: target, SWAP_LOG: log });

    expect(result.status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(image('new'));
    expect(statSync(target).mode & 0o111).not.toBe(0);
    expect(existsSync(join(apps, '.dlutf-staged.AppImage'))).toBe(false);
    expect(existsSync(downloaded)).toBe(false);
    expect(readFileSync(log, 'utf8')).toMatch(/swapped/);
  });

  it('leaves the target untouched when the downloaded file is missing', () => {
    const apps = join(root, 'Apps two');
    mkdirSync(apps);
    const target = join(apps, name);
    writeFileSync(target, image('old'), { mode: 0o755 });
    const log = join(root, 'swap2.log');

    const result = run({ SWAP_DOWNLOADED: join(root, 'missing.AppImage'), SWAP_SHA256: sha('x'), SWAP_TARGET: target, SWAP_LOG: log });

    expect(result.status).not.toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(image('old'));
    expect(readFileSync(log, 'utf8')).toMatch(/could not/i);
  });

  it('keeps the old file when the staged copy does not match the expected checksum', () => {
    const apps = join(root, 'Apps three');
    mkdirSync(apps);
    const target = join(apps, name);
    const downloaded = join(root, 'tampered.AppImage');
    writeFileSync(target, image('old'), { mode: 0o755 });
    writeFileSync(downloaded, image('tampered'));
    const log = join(root, 'swap3.log');

    const result = run({ SWAP_DOWNLOADED: downloaded, SWAP_SHA256: sha(image('new')), SWAP_TARGET: target, SWAP_LOG: log });

    expect(result.status).not.toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(image('old'));
    expect(existsSync(join(apps, '.dlutf-staged.AppImage'))).toBe(false);
    expect(readFileSync(log, 'utf8')).toMatch(/checksum/i);
  });

  it('refuses to swap when no checksum was handed over', () => {
    const apps = join(root, 'Apps four');
    mkdirSync(apps);
    const target = join(apps, name);
    const downloaded = join(root, 'nosum.AppImage');
    writeFileSync(target, image('old'), { mode: 0o755 });
    writeFileSync(downloaded, image('new'));
    const result = run({ SWAP_DOWNLOADED: downloaded, SWAP_SHA256: '', SWAP_TARGET: target, SWAP_LOG: join(root, 'swap4.log') });
    expect(result.status).not.toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(image('old'));
  });

  it('keeps the old file when the copy fails partway, and never moves the partial copy over it', () => {
    const apps = join(root, 'Apps six');
    mkdirSync(apps);
    const target = join(apps, name);
    writeFileSync(target, image('old'), { mode: 0o755 });
    const log = join(root, 'swap6.log');

    // Reading /proc/self/mem at offset 0 fails with EIO after cp has already created the destination,
    // which is exactly a copy that leaves a truncated staged file behind.
    const result = run({ SWAP_DOWNLOADED: '/proc/self/mem', SWAP_SHA256: sha(image('new')), SWAP_TARGET: target, SWAP_LOG: log });

    expect(result.status).not.toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(image('old'));
    expect(statSync(target).mode & 0o111).not.toBe(0);
    expect(existsSync(join(apps, '.dlutf-staged.AppImage'))).toBe(false);
    expect(readFileSync(log, 'utf8')).toMatch(/could not copy/i);
  });

  it('startAppImageSwap runs a private 0700 copy of the helper, so it survives the original going away', async () => {
    const apps = join(root, "Apps five's");
    const work = join(root, 'work dir');
    mkdirSync(apps);
    const target = join(apps, name);
    const downloaded = join(root, 'five.AppImage');
    writeFileSync(target, image('old'), { mode: 0o755 });
    writeFileSync(downloaded, image('new'));
    const log = join(work, 'handover.log');
    // Stands for the helper on the FUSE mount, which vanishes when the app exits.
    const mounted = join(root, 'mounted-swap.sh');
    writeFileSync(mounted, readFileSync(script), { mode: 0o755 });

    const started = startAppImageSwap({
      helper: mounted,
      downloaded,
      sha256: sha(image('new')),
      target,
      log,
      workDir: work,
      pid: 2147483646,
    });
    rmSync(mounted);

    expect(started).toBe(true);
    expect(statSync(join(work, 'swap-appimage.sh')).mode & 0o777).toBe(0o700);
    expect(statSync(work).mode & 0o777).toBe(0o700);
    for (let i = 0; i < 100 && !(existsSync(log) && /swapped/.test(readFileSync(log, 'utf8'))); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(readFileSync(target, 'utf8')).toBe(image('new'));
  });

  it('keeps test-only knobs out of the helper and of what it is handed', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'main', 'platform', 'linux-update.ts'), 'utf8');
    expect(src).not.toMatch(/SWAP_RELAUNCH/);
    expect(readFileSync(script, 'utf8')).not.toMatch(/SWAP_RELAUNCH/);
  });
});

describe('SelfUpdater on Linux', () => {
  // Injected, so these run the Linux path on the Windows and macOS runners too.
  const base = {
    platform: 'linux' as const,
    currentVersion: '1.8.1',
    workDir: tmpdir(),
    log: () => undefined,
    onState: () => undefined,
  };
  const body = Buffer.from('package bytes');
  const digest = createHash('sha256').update(body).digest('hex');

  /** Run `fn` against a faked GitHub that serves one asset, with or without a published checksum. */
  const withRelease = async (
    file: string,
    publishSums: boolean,
    fn: (dir: string) => Promise<void>,
    sumsUnreachable = false,
  ): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'dlutf-pkg-'));
    const release = {
      tag_name: 'v1.9.0',
      html_url: 'https://github.com/x/releases/v1.9.0',
      assets: [
        { name: file, size: body.length, browser_download_url: `https://github.com/x/${file}` },
        ...(publishSums
          ? [{ name: 'SHA256SUMS-1.9.0.txt', size: 1, browser_download_url: 'https://github.com/x/SHA256SUMS-1.9.0.txt' }]
          : []),
      ],
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/releases/latest')) return Response.json(release);
      if (u.endsWith('.txt')) {
        if (sumsUnreachable) throw new TypeError('fetch failed');
        return new Response(`${digest}  ${file}\n`);
      }
      return new Response(body, { headers: { 'content-length': String(body.length) } });
    }) as typeof fetch;
    try {
      await fn(dir);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const appImageFile = 'DontLeaveUpdatesToFate-1.9.0-x86_64.AppImage';

  it('on an AppImage, hands the verified file, its digest and the target to the swap helper', async () => {
    await withRelease(appImageFile, true, async (dir) => {
      const requests: AppImageSwapRequest[] = [];
      const updater = new SelfUpdater({
        ...base,
        downloadDir: dir,
        channel: 'appimage',
        targetExe: "/home/dev/Apps/Don't Leave.AppImage",
        linux: { helper: '/x/swap-appimage.sh', blocked: null, swap: (r) => (requests.push(r), true) },
      });
      await updater.check();
      expect((await updater.download()).stage).toBe('ready');

      expect(updater.install()).toBe(true);
      expect(requests).toEqual([
        {
          helper: '/x/swap-appimage.sh',
          downloaded: join(dir, appImageFile),
          sha256: digest,
          target: "/home/dev/Apps/Don't Leave.AppImage",
          log: join(tmpdir(), 'handover.log'),
          workDir: tmpdir(),
          pid: process.pid,
        },
      ]);
    });
  });

  it('on an AppImage in a folder it cannot write, says why and never starts the helper', async () => {
    await withRelease(appImageFile, true, async (dir) => {
      let started = false;
      const reason = 'Move the AppImage to a folder you can write to, to update it here.';
      const updater = new SelfUpdater({
        ...base,
        downloadDir: dir,
        channel: 'appimage',
        targetExe: '/opt/a.AppImage',
        linux: { helper: '/x/swap-appimage.sh', blocked: reason, swap: () => (started = true) },
      });
      expect(updater.snapshot.blocked).toBe(reason);
      await updater.check();
      await updater.download();
      expect(updater.install()).toBe(false);
      expect(started).toBe(false);
    });
  });

  it.each([
    ['rpm', 'DontLeaveUpdatesToFate-1.9.0-x86_64.rpm', 'sudo dnf install'],
    ['pacman', 'DontLeaveUpdatesToFate-1.9.0-x86_64.pacman', 'sudo pacman -U'],
  ] as const)('on %s, verifies the download and shows the command without spawning anything', async (channel, file, command) => {
    await withRelease(file, true, async (dir) => {
      let swapped = false;
      const updater = new SelfUpdater({
        ...base,
        downloadDir: dir,
        channel,
        targetExe: '/usr/lib/dont-leave-updates-to-fate/dont-leave-updates-to-fate',
        linux: { helper: '/x/swap-appimage.sh', blocked: null, swap: () => (swapped = true) },
      });
      await updater.check();
      const state = await updater.download();

      expect(state.stage).toBe('ready');
      expect(state.verified).toBe(true);
      // Built the same way the product builds it: a Windows temp path has backslashes, which get quoted.
      expect(state.installCommand).toBe(installCommandFor(channel, join(dir, file)));
      expect(state.installCommand!.startsWith(`${command} `)).toBe(true);
      expect(updater.install()).toBe(false);
      expect(swapped).toBe(false);
    });
  });

  it.each([
    ['rpm', 'DontLeaveUpdatesToFate-1.9.0-x86_64.rpm'],
    ['pacman', 'DontLeaveUpdatesToFate-1.9.0-x86_64.pacman'],
    ['appimage', appImageFile],
  ] as const)('on %s, refuses an update with no published checksum: no command, no swap', async (channel, file) => {
    await withRelease(file, false, async (dir) => {
      let swapped = false;
      const updater = new SelfUpdater({
        ...base,
        downloadDir: dir,
        channel,
        targetExe: '/opt/a.AppImage',
        linux: { helper: '/x/swap-appimage.sh', blocked: null, swap: () => (swapped = true) },
      });
      await updater.check();
      const state = await updater.download();

      expect(state.stage).toBe('error');
      expect(state.error).toMatch(/no checksum/i);
      expect(state.error).toContain('https://github.com/x/releases/v1.9.0');
      expect(state.installCommand).toBeNull();
      expect(state.downloaded).toBeNull();
      expect(existsSync(join(dir, file))).toBe(false);
      expect(updater.install()).toBe(false);
      expect(swapped).toBe(false);
    });
  });

  it.each([
    ['rpm', 'DontLeaveUpdatesToFate-1.9.0-x86_64.rpm'],
    ['appimage', appImageFile],
  ] as const)('on %s, says the checksum could not be fetched when the network failed, not that none was published', async (channel, file) => {
    await withRelease(
      file,
      true,
      async (dir) => {
        let swapped = false;
        const updater = new SelfUpdater({
          ...base,
          downloadDir: dir,
          channel,
          targetExe: '/opt/a.AppImage',
          linux: { helper: '/x/swap-appimage.sh', blocked: null, swap: () => (swapped = true) },
        });
        await updater.check();
        const state = await updater.download();

        expect(state.stage).toBe('error');
        expect(state.error).toMatch(/could not be fetched/i);
        expect(state.error).toMatch(/try again/i);
        expect(state.error).not.toMatch(/published no checksum/i);
        expect(state.installCommand).toBeNull();
        expect(existsSync(join(dir, file))).toBe(false);
        expect(updater.install()).toBe(false);
        expect(swapped).toBe(false);
      },
      true,
    );
  });
});
