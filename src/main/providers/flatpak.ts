/**
 * providers/flatpak.ts: Flatpak apps and runtimes, once per installation.
 *
 * Flatpak keeps a per-user installation and a system one, and an app can live in either. Each is an
 * environment, offered only when it exists. Nothing here uses pkexec: `flatpak update --system` asks
 * polkit itself, through its own helper, so the app never runs anything as root.
 *
 * `remote-ls --updates` has no installation column (1.18.6 rejects it), so each installation is asked
 * with `--user` or `--system`. The listing says what Flathub has; `flatpak list` says what is
 * installed, so the row can show both versions.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderEnvironment, UpdateItem } from '../../shared/types.js';
import type { CommandResult } from '../exec.js';
import { pathExists } from '../paths.js';
import { buildItem, locate, probeVersion, run, scanFailed } from './util.js';
import { NOT_FOUND, type ProbeResult, type Provider } from './types.js';

/** English column headers and "Nothing to update." are what the parsers expect. */
const FLATPAK_ENV = { LC_ALL: 'C' };

/** One `--columns=` flag per column: a comma is refused in an argument, and flatpak takes the flag repeatedly. */
const columns = (...names: string[]): string[] => names.map((name) => `--columns=${name}`);

const UPDATE_COLUMNS = columns('name', 'application', 'version', 'branch', 'origin', 'ref', 'commit');
const LIST_COLUMNS = columns('application', 'version', 'branch', 'active');

export interface FlatpakUpdate {
  /** The application or runtime id, e.g. `com.discordapp.Discord`. */
  ref: string;
  name: string;
  version: string;
  branch: string;
  origin: string;
  /** A runtime or extension rather than an app: its full ref starts with `runtime/`. */
  runtime: boolean;
  /** The available commit, short form. Some runtimes publish no version, so this is what tells them apart. */
  commit: string;
}

export interface FlatpakInstalled {
  application: string;
  version: string;
  branch: string;
  commit: string;
}

/** Tab-separated rows, as flatpak prints them when stdout is not a terminal. */
function rows(text: string, width: number): string[][] {
  return text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.includes('\t'))
    .map((line) => line.split('\t').map((cell) => cell.trim()))
    .filter((cells) => cells.length >= width);
}

/** The rows of `flatpak remote-ls --updates` with the columns in UPDATE_COLUMNS. */
export function parseFlatpakUpdates(text: string): FlatpakUpdate[] {
  return rows(text, 7).map(([name, application, version, branch, origin, ref, commit]) => ({
    ref: application!,
    name: name!,
    version: version!,
    branch: branch!,
    origin: origin!,
    runtime: ref!.startsWith('runtime/'),
    commit: commit!,
  }));
}

/** The rows of `flatpak list` with the columns in LIST_COLUMNS. */
export function parseFlatpakInstalled(text: string): FlatpakInstalled[] {
  return rows(text, 4).map(([application, version, branch, commit]) => ({
    application: application!,
    version: version!,
    branch: branch!,
    commit: commit!,
  }));
}

/** The arguments that update one ref in one installation. */
export function flatpakUpgradeArgs(environment: 'user' | 'system', id: string): string[] {
  return ['update', '--noninteractive', '-y', `--${environment}`, id];
}

// ── probe ───────────────────────────────────────────────────────────────────────────────────────

/** Where each installation keeps its repository. The environment variables are flatpak's own. */
function installationDirs(): Array<{ id: 'user' | 'system'; label: string; path: string }> {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return [
    { id: 'user', label: 'User installation', path: process.env.FLATPAK_USER_DIR || join(data, 'flatpak') },
    { id: 'system', label: 'System installation', path: process.env.FLATPAK_SYSTEM_DIR || '/var/lib/flatpak' },
  ];
}

async function installations(): Promise<ProviderEnvironment[]> {
  const found: ProviderEnvironment[] = [];
  for (const dir of installationDirs()) {
    if (await pathExists(join(dir.path, 'repo'))) found.push({ id: dir.id, label: dir.label, path: dir.path });
  }
  return found;
}

// ── scan ────────────────────────────────────────────────────────────────────────────────────────

/** Shown when two sides of a row have the same version, so the row still says what changes. */
const withCommit = (version: string, commit: string): string => (commit ? `${version} (${commit})` : version);

async function scanInstallation(binary: string, env: ProviderEnvironment, rt: Parameters<Provider['scan']>[1]): Promise<{
  items: UpdateItem[];
  failure: string | null;
}> {
  const flag = `--${env.id}`;
  const listing = await run(rt, binary, ['remote-ls', '--updates', flag, ...UPDATE_COLUMNS], { extraEnv: FLATPAK_ENV });
  const updates = parseFlatpakUpdates(listing.stdout);
  const items: UpdateItem[] = [];

  if (updates.length > 0) {
    const installed = parseFlatpakInstalled(
      (await run(rt, binary, ['list', flag, ...LIST_COLUMNS], { quiet: true, extraEnv: FLATPAK_ENV })).stdout,
    );
    const branches = new Map<string, number>();
    for (const row of installed) branches.set(row.application, (branches.get(row.application) ?? 0) + 1);

    const seen = new Set<string>();
    for (const row of updates) {
      // Another branch of the same id is a different ref, so it is named in the id.
      const id = (branches.get(row.ref) ?? 0) > 1 ? `${row.ref}//${row.branch}` : row.ref;
      const now = installed.find((entry) => entry.application === row.ref && entry.branch === row.branch);

      let current = now?.version || now?.commit || '';
      let available = row.version || row.commit;
      if (now?.version && row.version && now.version === row.version) {
        current = withCommit(now.version, now.commit);
        available = withCommit(row.version, row.commit);
      }

      const item = buildItem({
        provider: 'flatpak',
        environment: env.id,
        id,
        name: row.name || row.ref,
        current,
        available,
        source: row.origin,
        // flatpak decides what is newer by commit, which no version comparison here can follow.
        trustNewer: true,
      });
      if (item && !seen.has(item.key)) {
        seen.add(item.key);
        items.push(item);
      }
    }
  }
  return { items, failure: scanFailed(listing, items.length) };
}

// ── provider ────────────────────────────────────────────────────────────────────────────────────

export const flatpakProvider: Provider = {
  id: 'flatpak',
  label: 'Flatpak',
  command: 'flatpak',
  kind: 'system',
  blurb: 'Flatpak apps and runtimes, in your user installation and the system one.',
  needsElevation: false,

  async probe(timeoutMs): Promise<ProbeResult> {
    const binary = await locate('flatpak');
    if (!binary) return NOT_FOUND('flatpak');
    const version = await probeVersion(binary, ['--version'], timeoutMs);
    const environments = await installations();
    if (environments.length === 0) {
      return {
        available: false,
        binary,
        version,
        unavailable: 'incapable',
        unavailableDetail: 'Flatpak is installed, but neither a user nor a system installation exists yet.',
        environments: [],
      };
    }
    return { available: true, binary, version, unavailable: null, unavailableDetail: null, environments };
  },

  async scan(info, rt): Promise<UpdateItem[]> {
    if (!info.binary || info.environments.length === 0) return [];
    const items: UpdateItem[] = [];
    const failures: string[] = [];

    for (const env of info.environments) {
      if (rt.signal.aborted) break;
      rt.emit(`Reading ${env.label}`, 'system');
      const result = await scanInstallation(info.binary, env, rt);
      items.push(...result.items);
      if (result.failure) failures.push(`${env.label}: ${result.failure}`);
    }

    // Only a total failure is an error: one unreachable remote should not hide the other installation.
    if (items.length === 0 && failures.length > 0) throw new Error(failures.join(' · '));
    for (const failure of failures) rt.emit(failure, 'warn');
    return items;
  },

  async upgrade(item, info, rt): Promise<CommandResult> {
    const env = info.environments.find((e) => e.id === item.environment);
    // Never fall back to the other installation: that would update a different copy of the app.
    if (!env || (env.id !== 'user' && env.id !== 'system')) {
      throw new Error(
        `${item.environment === 'user' ? 'The user' : 'The system'} Flatpak installation is no longer there, ` +
          `so ${item.id} was not updated anywhere else. Scan again to refresh the list.`,
      );
    }
    return run(rt, info.binary!, flatpakUpgradeArgs(env.id, item.id), { extraEnv: FLATPAK_ENV });
  },
};
