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
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

/** Ask rpm, then pacman, which of them owns this executable. Never through a shell. */
export async function packageOwnerOf(
  executable: string,
  run: typeof runCommand = runCommand,
  resolve: typeof resolveBinary = resolveBinary,
): Promise<PackageOwner> {
  const asks: Array<{ owner: 'rpm' | 'pacman'; command: string; args: string[] }> = [
    { owner: 'rpm', command: 'rpm', args: ['-qf', executable] },
    { owner: 'pacman', command: 'pacman', args: ['-Qo', executable] },
  ];
  for (const ask of asks) {
    const file = await resolve(ask.command);
    if (!file) continue;
    try {
      const result = await run({ file, args: ask.args, timeoutMs: 10_000 });
      if (result.code === 0) return ask.owner;
    } catch {
      /* a tool that will not answer owns nothing as far as we can tell */
    }
  }
  return null;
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
  target: string;
  log: string;
  pid: number;
}

/** Start the swap helper so it outlives this process. True when it started. */
export function startAppImageSwap(request: AppImageSwapRequest): boolean {
  try {
    const child = spawn(request.helper, [], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        SWAP_DOWNLOADED: request.downloaded,
        SWAP_TARGET: request.target,
        SWAP_LOG: request.log,
        SWAP_PID: String(request.pid),
      },
    });
    child.unref();
    return typeof child.pid === 'number';
  } catch {
    return false;
  }
}
