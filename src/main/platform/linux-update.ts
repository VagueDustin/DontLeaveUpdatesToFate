/**
 * linux-update.ts: how a Linux copy of this app updates itself, which depends on how it was installed.
 *
 *   AppImage     replaces itself: a shipped helper (`resources/linux/swap-appimage.sh`) waits for this
 *                process to exit, swaps the file, marks it executable and relaunches.
 *   rpm, pacman  the system package manager owns the files, and this app is never root, so it
 *                downloads and verifies the package, shows it, and prints the one command that installs it.
 *   neither      unpacked by hand: it can check, it cannot install, the same as a development run.
 *
 * Every path goes to the helper through its environment, not its arguments. The product name carries
 * an apostrophe, which the argument filter rightly refuses, and an environment variable is never parsed.
 */

import { spawn } from 'node:child_process';
import { constants as FS } from 'node:fs';
import { chmodSync, copyFileSync, mkdirSync, realpathSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { UpdateChannel } from '../../shared/types.js';
import { resolveBinary, runCommand } from '../exec.js';

/** Which package manager owns the running executable, or null when none does. */
export type PackageOwner = 'rpm' | 'pacman' | null;

/**
 * The update channel of a Linux copy. `APPIMAGE` wins: an AppImage is never owned by a package manager,
 * and the variable is set by the AppImage runtime itself. With no owner either, the copy was unpacked by
 * hand and is treated like a development run: it can check but cannot install.
 */
export function linuxChannel(env: NodeJS.ProcessEnv, owner: PackageOwner): UpdateChannel {
  if (env.APPIMAGE) return 'appimage';
  if (owner === 'rpm') return 'rpm';
  if (owner === 'pacman') return 'pacman';
  return 'dev';
}

/** The one command that installs a downloaded package. The path is quoted when it needs it. */
export function installCommandFor(channel: 'rpm' | 'pacman', file: string): string {
  const quoted = /^[A-Za-z0-9_@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, `'\\''`)}'`;
  return channel === 'rpm' ? `sudo dnf install ${quoted}` : `sudo pacman -U ${quoted}`;
}

/** The package name both the rpm and the Arch package carry (`name` in package.json). */
export const PACKAGE_NAME = 'dont-leave-updates-to-fate';

/**
 * Ask rpm, then pacman, which of them installed this executable.
 *
 * Asked by package NAME, never by path: the rpm installs under `/opt/Don't Leave Updates To Fate/`, and an
 * apostrophe is (rightly) refused as an argument. So `rpm -q <name>` says whether the package is
 * installed at all, and its file list (`rpm -ql`, `pacman -Ql`, the latter as `<pkg> <path>` lines) says
 * whether THIS executable belongs to it. Never through a shell. A failure to ask is reported through
 * `log`, not swallowed: a silent miss reads as "unpacked by hand" and withdraws the update path.
 */
export async function packageOwnerOf(
  executable: string,
  run: typeof runCommand = runCommand,
  resolve: typeof resolveBinary = resolveBinary,
  log: (text: string) => void = () => undefined,
): Promise<PackageOwner> {
  const asks: Array<{ owner: 'rpm' | 'pacman'; command: string; installed: string[]; files: string[] }> = [
    { owner: 'rpm', command: 'rpm', installed: ['-q', PACKAGE_NAME], files: ['-ql', PACKAGE_NAME] },
    { owner: 'pacman', command: 'pacman', installed: ['-Q', PACKAGE_NAME], files: ['-Ql', PACKAGE_NAME] },
  ];
  const wanted = new Set([executable]);
  try {
    wanted.add(realpathSync(executable));
  } catch {
    /* the plain path is all there is */
  }
  for (const ask of asks) {
    const file = await resolve(ask.command);
    if (!file) continue;
    try {
      const installed = await run({ file, args: ask.installed, timeoutMs: 10_000 });
      if (installed.code !== 0) continue;
      const listing = await run({ file, args: ask.files, timeoutMs: 20_000 });
      if (listing.code !== 0) {
        log(`Could not list the files of ${PACKAGE_NAME} with ${ask.command}: exit ${String(listing.code)}.`);
        continue;
      }
      for (const line of listing.stdout.split('\n')) {
        const path = ask.owner === 'pacman' ? line.slice(line.indexOf(' ') + 1) : line;
        if (wanted.has(path.trimEnd())) return ask.owner;
      }
    } catch (error) {
      log(`Could not ask ${ask.command} which package owns this app: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return null;
}

/**
 * The AppImage file this process runs from, or null when it is not an AppImage.
 *
 * `APPIMAGE` alone is not proof: children inherit it, so an rpm copy started from a terminal inside
 * another AppImage would otherwise "be" that AppImage and overwrite it. The AppImage runtime also sets
 * `APPDIR` to its mount, and our own executable must live under it. The target must be a real file;
 * its name is not checked, people rename AppImages.
 */
export async function appImageTarget(env: NodeJS.ProcessEnv, executable: string): Promise<string | null> {
  const image = env.APPIMAGE;
  const dir = env.APPDIR;
  if (!image || !dir) return null;
  try {
    const mount = await realpath(dir);
    const exe = await realpath(executable);
    if (!exe.startsWith(mount.endsWith(sep) ? mount : mount + sep)) return null;
    return (await stat(image)).isFile() ? image : null;
  } catch {
    return null;
  }
}

/** False for a file in a folder this user cannot write, where a swap would fail after the app closed. */
export async function appImageLocationWritable(appImagePath: string): Promise<boolean> {
  try {
    await access(dirname(appImagePath), FS.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** A file shipped in the app's `linux` resources folder. In development it is read from the repo. */
export function linuxResource(
  name: string,
  packaged: boolean,
  resourcesPath: string,
  appPath: string,
): string {
  return join(packaged ? resourcesPath : join(appPath, 'resources'), 'linux', name);
}

export interface AppImageSwapRequest {
  helper: string;
  downloaded: string;
  /** The SHA-256 the helper re-checks on the staged copy just before it replaces the target. */
  sha256: string;
  target: string;
  log: string;
  /** Where the helper is copied to run from (the app's update work directory). */
  workDir: string;
  pid: number;
}

/**
 * Start the swap helper so it outlives this process. True when it started.
 *
 * In a packaged AppImage the shipped helper sits on the FUSE mount, which disappears when the app
 * exits, exactly when the helper has to do its work. So it runs from a private copy (0700) in the work
 * directory. Test-only knobs are never handed on: the environment is the app's own plus the four inputs.
 */
export function startAppImageSwap(request: AppImageSwapRequest): boolean {
  try {
    mkdirSync(request.workDir, { recursive: true, mode: 0o700 });
    const copy = join(request.workDir, 'swap-appimage.sh');
    copyFileSync(request.helper, copy);
    chmodSync(copy, 0o700);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SWAP_DOWNLOADED: request.downloaded,
      SWAP_SHA256: request.sha256,
      SWAP_TARGET: request.target,
      SWAP_LOG: request.log,
      SWAP_PID: String(request.pid),
    };
    const child = spawn(copy, [], { detached: true, stdio: 'ignore', env });
    child.unref();
    return typeof child.pid === 'number';
  } catch {
    return false;
  }
}
