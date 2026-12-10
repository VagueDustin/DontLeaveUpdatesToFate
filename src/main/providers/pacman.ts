/**
 * providers/pacman.ts: Arch Linux, CachyOS and their relatives, through pacman.
 *
 * pacman supports only whole-system upgrades; upgrading single packages, or syncing the databases
 * without upgrading, leaves a partly upgraded system that can break. So the scan offers one row, "Full
 * system upgrade", that carries the package list, and the upgrade is one `pkexec pacman -Syu`.
 *
 * The scan never syncs pacman's own databases. It runs `checkupdates` (pacman-contrib), which syncs a
 * private copy, or does the same itself: `fakeroot pacman -Sy --dbpath <private dir>`, then
 * `pacman -Qu --dbpath <private dir>`. It runs as the user with stdin closed, and the user cannot write
 * the keyring, so it never imports a key.
 *
 * The upgrade runs without `--noconfirm`: `pacmanAnswer` answers each question, so whether a new
 * signing key is imported follows the setting (5.4a). The transaction runs as root and is never
 * interrupted.
 *
 * The parsers and the answerer live in pacman-parse.ts.
 */

import { lstat, mkdir, readdir, readlink, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UpdateItem } from '../../shared/types.js';
import type { CommandResult } from '../exec.js';
import { platform } from '../platform/index.js';
import { PKEXEC_UNAVAILABLE } from '../platform/polkit.js';
import {
  PACMAN_ENV,
  pacmanAnswer,
  pacmanNeedsRestart,
  pacmanQueryArgs,
  pacmanSkipToken,
  pacmanStateToken,
  pacmanSyncArgs,
  pacmanUpgradeArgs,
  parseCheckupdates,
  parsePacmanChanged,
  parsePacmanKeyQuestions,
  parsePacmanUnknownKeys,
  type PacmanKeyQuestion,
  type PacmanUpdate,
} from './pacman-parse.js';
import { buildItem, locate, probeVersion, run, scanFailed } from './util.js';
import { NOT_FOUND, type ProbeResult, type Provider, type ProviderRuntime } from './types.js';

export { pacmanAnswer, parseCheckupdates } from './pacman-parse.js';

/** pacman's local database: what is installed. Its sync databases are never touched by a scan. */
const LOCAL_DB = '/var/lib/pacman/local';

/** What the terminal command is, in every message that tells the user to accept a key themselves. */
const ACCEPT_IN_TERMINAL = 'Accept it once in a terminal with: sudo pacman -Syu';

/** Both scan routes need fakeroot: pacman refuses `-Sy` to an unprivileged user, even into a private copy. */
const NEEDS_TOOLS = 'Install pacman-contrib and fakeroot to list updates safely.';

// ── probe ───────────────────────────────────────────────────────────────────────────────────────

/** The facts the probe decides on, injectable so each refusal can be tested. */
export interface PacmanProbeChecks {
  findPacman(): Promise<string | null>;
  /** Does `/var/lib/pacman/local` exist and list at least one package? */
  localDbPopulated(): Promise<boolean>;
  findCheckupdates(): Promise<string | null>;
  findFakeroot(): Promise<string | null>;
  version(binary: string): Promise<string | null>;
}

const incapable = (binary: string | null, detail: string): ProbeResult => ({
  available: false,
  binary,
  version: null,
  unavailable: 'incapable',
  unavailableDetail: detail,
  environments: [],
});

/**
 * pacman is offered only where it manages the system: its local database populated (a stray pacman on
 * Fedora, installable as an ordinary package, has none), and a way to list updates without touching
 * that database.
 */
export async function probePacman(checks: PacmanProbeChecks): Promise<ProbeResult> {
  const binary = await checks.findPacman();
  if (!binary) return NOT_FOUND('pacman');
  if (!(await checks.localDbPopulated())) {
    return incapable(binary, `pacman is installed, but its database (${LOCAL_DB}) is empty or missing, so pacman does not manage this system.`);
  }
  if (!(await checks.findFakeroot())) {
    return incapable(
      binary,
      (await checks.findCheckupdates())
        ? 'checkupdates needs fakeroot to read updates without touching pacman\'s own database. Install fakeroot to list updates safely.'
        : NEEDS_TOOLS,
    );
  }
  const version = await checks.version(binary);
  return { available: true, binary, version, unavailable: null, unavailableDetail: null, environments: [] };
}

function systemChecks(timeoutMs: number): PacmanProbeChecks {
  return {
    findPacman: () => locate('pacman'),
    async localDbPopulated() {
      try {
        return (await readdir(LOCAL_DB)).some((entry) => entry !== 'ALPM_DB_VERSION');
      } catch {
        return false;
      }
    },
    findCheckupdates: () => locate('checkupdates'),
    findFakeroot: () => locate('fakeroot'),
    version: (binary) => probeVersion(binary, ['--version'], timeoutMs),
  };
}

// ── the private database copy ───────────────────────────────────────────────────────────────────

/**
 * The directory the scan syncs into: `<base>/fate-pacman-db-<uid>`, made private to this user, with
 * `local` linked to pacman's local database. Reused between scans so each sync downloads only what
 * changed. Refuses, touching nothing inside, a directory that is not this user's own private directory
 * (another user's, one others can reach, or a link in its place).
 */
export async function preparePrivateDbDir(base: string, uid: number, localDb = LOCAL_DB): Promise<string> {
  const dir = join(base, `fate-pacman-db-${uid}`);
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stats = await lstat(dir);
  if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory of this user, so updates cannot be listed safely. Remove it and scan again.`);
  }
  const local = join(dir, 'local');
  let target: string | null = null;
  try {
    target = await readlink(local);
  } catch (error) {
    // ENOENT: not there yet. Anything else (a real directory in its place) is left alone, and refused.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`${local} is not a link to pacman's database, so updates cannot be listed safely. Remove it and scan again.`);
    }
  }
  if (target !== localDb) {
    if (target !== null) await unlink(local);
    await symlink(localDb, local);
  }
  return dir;
}

/** pacman leaves its lock behind when a sync is stopped; checkupdates removes it the same way. */
async function releaseLock(dir: string): Promise<void> {
  await unlink(join(dir, 'db.lck')).catch(() => undefined);
}

// ── scan ────────────────────────────────────────────────────────────────────────────────────────

/** The helpers a scan uses, injectable so both routes can be tested. */
export interface PacmanScanTools {
  checkupdates: string | null;
  fakeroot: string | null;
  /** Make (or reuse) the private database directory; see `preparePrivateDbDir`. */
  prepareDbDir(): Promise<string>;
}

/** A scan failure that names the repository and key pacman lacks, or pacman's own words. */
function syncFailure(result: CommandResult): string {
  const keys = parsePacmanUnknownKeys(`${result.stdout}\n${result.stderr}\n${result.lines.join('\n')}`);
  if (keys.length > 0) {
    const named = keys.map((key) => `repository ${key.repo} is signed with key ${key.id}`).join(', and ');
    return `Updates cannot be listed: ${named}, which this system has not accepted. A scan never accepts a key. ${ACCEPT_IN_TERMINAL}`;
  }
  return scanFailed(result, 0) ?? 'pacman could not sync its databases.';
}

/** The route without pacman-contrib: what checkupdates does, done here so its errors can be read. */
async function listDirect(binary: string, fakeroot: string, rt: ProviderRuntime, tools: PacmanScanTools): Promise<PacmanUpdate[] | null> {
  const dir = await tools.prepareDbDir();
  // A lock left by a scan that was stopped would fail every later one. The directory is this user's
  // own and the app runs one instance, so no other sync of ours can be holding it.
  await releaseLock(dir);
  try {
    const sync = await run(rt, fakeroot, pacmanSyncArgs(binary, dir), { extraEnv: PACMAN_ENV });
    if (sync.cancelled) return null;
    if (sync.code !== 0) throw new Error(syncFailure(sync));
    // Exit 1 with no output is "nothing to upgrade"; exit 1 with an error line is a failure.
    const query = await run(rt, binary, pacmanQueryArgs(dir), { extraEnv: PACMAN_ENV, echoOutput: false, okCodes: [0, 1] });
    if (query.cancelled) return null;
    const rows = parseCheckupdates(query.stdout);
    if (query.code !== 0 && rows.length === 0 && (query.code !== 1 || /^error:/m.test(query.stderr))) {
      throw new Error(syncFailure(query));
    }
    return rows;
  } finally {
    await releaseLock(dir);
  }
}

/** List what `-Syu` would upgrade, without touching pacman's own databases. Null when cancelled. */
async function listUpdates(binary: string, rt: ProviderRuntime, tools: PacmanScanTools): Promise<PacmanUpdate[] | null> {
  if (!tools.fakeroot) throw new Error(NEEDS_TOOLS);
  if (tools.checkupdates) {
    // Exit 0: updates listed. Exit 2: none. Exit 1: "Cannot fetch updates", with the reason hidden.
    const listing = await run(rt, tools.checkupdates, [], { extraEnv: PACMAN_ENV, echoOutput: false, okCodes: [0, 2] });
    if (listing.cancelled) return null;
    if (listing.code === 0 || listing.code === 2) return parseCheckupdates(listing.stdout);
    rt.emit('checkupdates could not fetch updates. Asking pacman directly, to see why.', 'system');
  }
  return listDirect(binary, tools.fakeroot, rt, tools);
}

export async function scanPacman(binary: string, rt: ProviderRuntime, tools: PacmanScanTools): Promise<UpdateItem[]> {
  const rows = await listUpdates(binary, rt, tools);
  if (!rows || rows.length === 0) return [];

  // The listing itself was not echoed; this is it, one line per package, as pacman prints it.
  for (const row of rows) rt.emit(`${row.name} ${row.current} -> ${row.available}`, 'system');

  const item = buildItem({
    provider: 'pacman',
    id: 'system-upgrade',
    name: 'Full system upgrade',
    current: 'Installed',
    available: `${rows.length} packages`,
    // Neither side is a version; pacman decided what is newer.
    trustNewer: true,
  });
  if (!item) return [];
  // "Installed" and "N packages" are not versions: skips and the post-run check use these digests.
  return [{ ...item, contents: rows, skipToken: pacmanSkipToken(rows), stateToken: pacmanStateToken(rows) }];
}

// ── upgrade ─────────────────────────────────────────────────────────────────────────────────────

const describeKey = (key: PacmanKeyQuestion): string =>
  `signing key ${key.id}${key.user ? ` (${key.user})` : ''}`;

const describeSource = (key: PacmanKeyQuestion): string =>
  key.repo ? `repository ${key.repo}` : 'a package in this upgrade';

async function upgradePacman(items: UpdateItem[], binary: string, rt: ProviderRuntime): Promise<CommandResult> {
  const elevation = platform.elevation;
  if (elevation.kind !== 'polkit' || !(await elevation.available())) throw new Error(PKEXEC_UNAVAILABLE);

  const mode = rt.options.signingKeys;
  // Whatever rows were chosen, the command is the same full upgrade: never a package name.
  const wrapped = elevation.wrap(binary, pacmanUpgradeArgs());
  const ran = await run(rt, wrapped.file, wrapped.args, {
    extraEnv: PACMAN_ENV,
    uninterruptible: true,
    answer: pacmanAnswer(mode),
  });
  const result: CommandResult = { ...ran, viaPkexec: true };

  const transcript = result.lines.join('\n');
  const keys = parsePacmanKeyQuestions(transcript);
  const imported = keys.filter((key) => key.imported);
  if (imported.length > 0) {
    // Only an import pacman did not report failing is logged as accepted, and counted for the summary.
    for (const key of imported) {
      rt.emit(`Accepted ${describeKey(key)} for ${describeSource(key)}, as Settings allow.`, 'warn');
    }
    result.keysAccepted = imported.length;
  }
  const declined = keys.filter((key) => key.answer === 'no');
  if (declined.length > 0) {
    if (result.code !== 0 && result.code !== null && !result.cancelled) {
      // A declined key stops pacman before anything is installed: in the sync, or at "checking keyring".
      result.failureDetail =
        `Nothing was installed: ${declined.map((key) => `${describeSource(key)} needs ${describeKey(key)}`).join(', and ')}, ` +
        `and Settings refuse new signing keys. ${ACCEPT_IN_TERMINAL}`;
    } else {
      for (const key of declined) {
        rt.emit(`Declined ${describeKey(key)} for ${describeSource(key)}. ${ACCEPT_IN_TERMINAL}`, 'warn');
      }
    }
  }

  if (result.code === 0 && !result.cancelled) {
    const listed = items.flatMap((item) => (item.contents ?? []).map((row) => row.name));
    if (pacmanNeedsRestart([...listed, ...parsePacmanChanged(transcript)])) result.restartPending = true;
  }
  return result;
}

export const pacmanProvider: Provider = {
  id: 'pacman',
  label: 'pacman',
  command: 'pacman',
  kind: 'system',
  blurb: 'Arch and CachyOS system packages, upgraded together as one full system upgrade. Asks for your administrator password once per run.',
  // Root comes from polkit per command, not from an elevated app.
  needsElevation: false,

  probe: (timeoutMs) => probePacman(systemChecks(timeoutMs)),

  async scan(info, rt) {
    if (!info.binary) return [];
    const uid = process.getuid?.() ?? 0;
    return scanPacman(info.binary, rt, {
      checkupdates: await locate('checkupdates'),
      fakeroot: await locate('fakeroot'),
      prepareDbDir: () => preparePrivateDbDir(tmpdir(), uid),
    });
  },

  upgrade: (item, info, rt) => upgradePacman([item], info.binary!, rt),

  upgradeMany: (items, info, rt) => upgradePacman(items, info.binary!, rt),
};
