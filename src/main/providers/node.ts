/**
 * npm and pnpm global packages.
 *
 * Both print the same shape from `outdated --json` (an object keyed by package name) so they share
 * one parser and live in one file rather than duplicating it.
 *
 * Two quirks are handled here:
 *  - `outdated` exits 1 when it finds something. That is success, not failure; `scanFailed` only
 *    reports an error when nothing was parsed.
 *  - npm sometimes gives an ARRAY as the value when several versions of a package are installed in
 *    different places. Taking the first entry is correct for `-g`, where there is only one root.
 */

import { access, constants } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ProviderId, UpdateItem } from '../../shared/types.js';
import { assertSafeArg, type CommandResult } from '../exec.js';
import { isAbsolutePath, safeJoin } from '../paths.js';
import { notListedLine, systemManager } from '../platform/distro.js';
import { platform } from '../platform/index.js';
import { PKEXEC_UNAVAILABLE } from '../platform/polkit.js';
import { parseLooseJson } from '../text.js';
import { buildItem, locate, probeVersion, run, runQuiet, scanFailed } from './util.js';
import { NOT_FOUND, type ProbeResult, type Provider, type ProviderRuntime } from './types.js';

interface OutdatedEntry {
  current?: string;
  wanted?: string;
  latest?: string;
  location?: string;
}

type OutdatedReport = Record<string, OutdatedEntry | OutdatedEntry[]>;

/**
 * `globalRoot` is the fallback for the `location` field.
 *
 * npm fills `location` in itself (it is the one manager that hands over the answer for free) but
 * pnpm's `outdated --json` has no such field, so the global store root is queried once and the
 * package name appended. A scoped name (`@scope/pkg`) is split so the two path segments are validated
 * separately.
 */
function parseOutdated(
  provider: ProviderId,
  stdout: string,
  globalRoot: string | null = null,
): UpdateItem[] {
  const report = parseLooseJson<OutdatedReport>(stdout);
  if (!report || typeof report !== 'object') return [];

  const items: UpdateItem[] = [];

  for (const [name, raw] of Object.entries(report)) {
    const entry = Array.isArray(raw) ? raw[0] : raw;
    if (!entry) continue;

    // `latest` is the real target; `wanted` is range-constrained and meaningless for a global install.
    const available = entry.latest ?? entry.wanted;
    if (!available) continue;

    const reported = entry.location?.trim();
    const location =
      reported && isAbsolutePath(reported)
        ? reported
        : globalRoot
          ? safeJoin(globalRoot, ...name.split('/'))
          : null;

    const item = buildItem({
      provider,
      id: name,
      current: entry.current ?? '',
      available,
      source: 'global',
      location,
    });
    if (item) items.push(item);
  }
  return items;
}

/** Where the distro installs Node modules; what lives here is its package manager's to update. */
const DISTRO_NODE_MODULES = '/usr/lib/node_modules/';

/**
 * On Linux, leave out the rows whose package sits in the distro's own module directory: its package
 * manager updates them, so listing them would only offer what the app must not do. Says how many.
 */
async function dropDistroPackages(items: UpdateItem[], rt: ProviderRuntime): Promise<UpdateItem[]> {
  if (platform.id !== 'linux') return items;
  const own = items.filter((i) => !i.location?.startsWith(DISTRO_NODE_MODULES));
  const dropped = items.length - own.length;
  if (dropped > 0) rt.emit(notListedLine(dropped, await systemManager()), 'system');
  return own;
}

/** Can this user create files in `dir` (or, when it does not exist yet, in the folder above it)? */
async function writableDir(dir: string): Promise<boolean> {
  for (const candidate of [dir, dirname(dir)]) {
    try {
      await access(candidate, constants.W_OK);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return false;
}

/**
 * `npm install --global`, through pkexec when the global prefix is not the user's to write.
 *
 * Writable (nvm, a prefix in the home folder): the command is unchanged. Not writable (`/usr/local`):
 * root runs it, with the prefix spelled out because root reads no `~/.npmrc` of the user's and would
 * otherwise pick its own, and with node's folder on PATH (see `rootPathFor`). Windows relaunches the whole app elevated and macOS has its own path, so
 * neither is touched.
 */
async function installGlobal(item: UpdateItem, binary: string, rt: ProviderRuntime): Promise<CommandResult> {
  const args = ['install', '--global', `${item.id}@latest`];
  if (platform.id !== 'linux') return run(rt, binary, args);

  const [root, prefix] = await Promise.all([
    globalRootOf(rt, binary, ['root', '--global']),
    globalRootOf(rt, binary, ['prefix', '--global']),
  ]);
  if (root === null || prefix === null || (await writableDir(root))) return run(rt, binary, args);

  const elevation = platform.elevation;
  if (elevation.kind !== 'polkit' || !(await elevation.available())) throw new Error(PKEXEC_UNAVAILABLE);
  const npmArgs = ['install', '--global', '--prefix', prefix, `${item.id}@latest`];
  const path = await rootPathFor(rt);
  const wrapped = path
    ? elevation.wrap(ENV, [`PATH=${path}`, binary, ...npmArgs])
    : elevation.wrap(binary, npmArgs);
  const ran = await run(rt, wrapped.file, wrapped.args, { uninterruptible: true });
  return { ...ran, viaPkexec: true };
}

const ENV = '/usr/bin/env';
const ROOT_PATH_TAIL = '/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * The PATH npm needs when root runs it. pkexec resets PATH, and npm starts with `#!/usr/bin/env node`,
 * so with Node in /usr/local/bin (or anywhere off pkexec's own PATH) env cannot find node and exits 127,
 * which reads as "no password dialog". So the command runs as `env PATH=<node's folder>:... npm ...`.
 * Null, with a log line, when node is not found or its folder holds a character no argument may carry;
 * npm then runs as it did before, which works whenever node is on pkexec's PATH anyway.
 */
async function rootPathFor(rt: ProviderRuntime): Promise<string | null> {
  const node = await locate('node');
  if (!node) {
    rt.emit('node was not found on PATH, so npm runs as root with the system PATH only.', 'warn');
    return null;
  }
  const path = `${dirname(node)}:${ROOT_PATH_TAIL}`;
  try {
    assertSafeArg(`PATH=${path}`);
  } catch {
    rt.emit(
      `The folder node is in (${dirname(node)}) cannot be passed on as PATH, so npm runs as root with the system PATH only.`,
      'warn',
    );
    return null;
  }
  return path;
}

async function probeNodeManager(command: string, timeoutMs: number): Promise<ProbeResult> {
  const binary = await locate(command);
  if (!binary) return NOT_FOUND(command);

  const version = await probeVersion(binary, ['--version'], timeoutMs);
  if (version === null) {
    return {
      available: false,
      binary,
      version: null,
      unavailable: 'incapable',
      unavailableDetail: `${command} is on PATH but did not report a version.`,
      environments: [],
    };
  }
  return {
    available: true,
    binary,
    version,
    unavailable: null,
    unavailableDetail: null,
    environments: [],
  };
}

export const npmProvider: Provider = {
  id: 'npm',
  label: 'npm (global)',
  command: 'npm',
  kind: 'language',
  blurb: 'Globally installed Node packages and CLI tools.',
  needsElevation: false,

  probe: (timeoutMs) => probeNodeManager('npm', timeoutMs),

  async scan(info, rt): Promise<UpdateItem[]> {
    if (!info.binary) return [];

    const [result, root] = await Promise.all([
      run(rt, info.binary, ['outdated', '--global', '--json'], { echoOutput: false, okCodes: [0, 1] }),
      globalRootOf(rt, info.binary, ['root', '--global']),
    ]);
    const items = parseOutdated('npm', result.stdout, root);

    const failure = scanFailed(result, items.length);
    if (failure) throw new Error(failure);
    return dropDistroPackages(items, rt);
  },

  async upgrade(item, info, rt): Promise<CommandResult> {
    // `npm update -g` refuses to cross a major boundary; an explicit @latest install does not.
    return installGlobal(item, info.binary!, rt);
  },
};

export const pnpmProvider: Provider = {
  id: 'pnpm',
  label: 'pnpm (global)',
  command: 'pnpm',
  kind: 'language',
  blurb: 'Globally installed packages in the pnpm store.',
  needsElevation: false,

  probe: (timeoutMs) => probeNodeManager('pnpm', timeoutMs),

  async scan(info, rt): Promise<UpdateItem[]> {
    if (!info.binary) return [];

    const [result, root] = await Promise.all([
      run(rt, info.binary, ['outdated', '--global', '--json'], { echoOutput: false, okCodes: [0, 1] }),
      globalRootOf(rt, info.binary, ['root', '--global']),
    ]);
    const items = parseOutdated('pnpm', result.stdout, root);

    const failure = scanFailed(result, items.length);
    if (failure) throw new Error(failure);
    return dropDistroPackages(items, rt);
  },

  async upgrade(item, info, rt): Promise<CommandResult> {
    return run(rt, info.binary!, ['add', '--global', `${item.id}@latest`]);
  },
};

/**
 * Ask a Node package manager where its global `node_modules` is.
 *
 * Quiet and failure-tolerant: this is decoration on the row, and a manager that will not answer must
 * cost nothing. The check that the reply is an absolute path matters because both tools print advisory
 * text on the same stream when something is misconfigured.
 */
async function globalRootOf(
  rt: ProviderRuntime,
  binary: string,
  args: string[],
): Promise<string | null> {
  try {
    const result = await runQuiet(rt, binary, args, Math.min(rt.timeoutMs, 20_000));
    if (result.code !== 0) return null;
    const line = result.stdout.trim().split('\n')[0]?.trim() ?? '';
    return line.length > 0 && isAbsolutePath(line) ? line : null;
  } catch {
    return null;
  }
}

/** Exported for unit tests against captured real output. */
export const __test = { parseOutdated };

export type { ProviderRuntime };
