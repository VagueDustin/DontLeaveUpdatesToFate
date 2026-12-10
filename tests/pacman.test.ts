/**
 * pacman.test.ts: the pacman provider on Arch and CachyOS, against output captured with LC_ALL=C from
 * pacman 7.1.0 and pacman-contrib 1.13.1 in rootless podman containers.
 *
 * Fixtures:
 * - `pacman-checkupdates-arch.txt`: `checkupdates` as an unprivileged user in
 *   docker.io/library/archlinux:base-20261101.0.620205, against the live mirrors (46 updates).
 * - `pacman-qu-dbpath-ignored.txt`: the temp-database route in the same image (`fakeroot -- pacman -Sy
 *   --disable-sandbox-filesystem --dbpath <dir>`, then `pacman -Qu --dbpath <dir>`) with
 *   `IgnorePkg = zstd`.
 * - `pacman-checkupdates-cachyos.txt`: `checkupdates` in docker.io/cachyos/cachyos:latest, after xz and
 *   zlib-ng were replaced by Arch's older builds so the cachyos repository's builds are pending.
 * - `pacman-sync-dbpath-key-unknown.txt`: the temp-database sync on CachyOS after the CachyOS key was
 *   deleted from the keyring (the cachyos database is signed).
 * - The `pacman-syu-*.txt` and `pacman-sync-key-*.txt` transcripts are `pacman -Syu` run as root through
 *   the real runCommand, so each is the lines the app logs, an answered prompt shown with its reply:
 *   `-cachyos` (every prompt answered with a bare newline), `-key-declined` and `-key-accepted` (Arch,
 *   a packager key deleted; the import answered n, or a bare newline), `pacman-sync-key-declined` and
 *   `-accepted` (CachyOS, the CachyOS key deleted, so the question comes while syncing), and `-lock`
 *   (a leftover db.lck).
 *
 * No real pacman runs here: runCommand is replaced, and pkexec is the stubbed polkit model.
 */

import { chmod, lstat, mkdtemp, readlink, rm, symlink, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, RunOptions } from '../src/main/exec.js';
import type { ProviderInfo, UpdateItem } from '../src/shared/types.js';
import type { ProviderRuntime } from '../src/main/providers/types.js';

const { runCommandMock } = vi.hoisted(() => ({ runCommandMock: vi.fn() }));

vi.mock('../src/main/exec.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/exec.js')>();
  return { ...real, runCommand: (options: RunOptions) => runCommandMock(options) };
});

vi.mock('../src/main/platform/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/platform/index.js')>();
  return {
    ...real,
    platform: {
      ...real.platform,
      elevation: {
        kind: 'polkit',
        available: async () => true,
        wrap: (file: string, args: string[]) => ({ file: '/usr/bin/pkexec', args: [file, ...args] }),
        stats: () => ({ shown: 0, declined: 0 }),
        recordPrompt: () => undefined,
      },
    },
  };
});

import {
  pacmanAnswer,
  pacmanProvider,
  parseCheckupdates,
  preparePrivateDbDir,
  probePacman,
  scanPacman,
  type PacmanProbeChecks,
  type PacmanScanTools,
} from '../src/main/providers/pacman.js';
import {
  pacmanNeedsRestart,
  pacmanUpgradeArgs,
  parsePacmanKeyQuestions,
  parsePacmanUnknownKeys,
} from '../src/main/providers/pacman-parse.js';
import { firstVersionLike } from '../src/main/providers/util.js';
import { isSkipped, skipVersionOf, type SkipRule } from '../src/shared/types.js';
import { __test } from '../src/main/session.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const readFixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const CACHYOS_FINGERPRINT = '882DCFE48E2051D48E2562ABF3B607488DB35A47';
const ARCH_PACKAGER_KEY = '7A4E76095D8A52E4';
const ACCEPT_IN_TERMINAL = 'Accept it once in a terminal with: sudo pacman -Syu';

describe('parseCheckupdates', () => {
  it('reads every `name old -> new` row of an Arch listing, first and last exactly', () => {
    const rows = parseCheckupdates(readFixture('pacman-checkupdates-arch.txt'));
    expect(rows).toHaveLength(46);
    expect(rows[0]).toEqual({ name: 'archlinux-keyring', current: '20260909-1', available: '20261204-1' });
    expect(rows.at(-1)).toEqual({ name: 'zstd', current: '1.5.7-3', available: '1.6.0-1' });
    // Epochs and pkgver characters are kept as pacman printed them.
    expect(rows.find((row) => row.name === 'fakeroot')).toEqual({ name: 'fakeroot', current: '1:1.37.2-3', available: '2:1.37.2-1' });
  });

  it('reads a CachyOS listing, including packages from the cachyos repository', () => {
    const rows = parseCheckupdates(readFixture('pacman-checkupdates-cachyos.txt'));
    expect(rows).toHaveLength(7);
    expect(rows[0]).toEqual({ name: 'libgcrypt', current: '1.12.4-1', available: '1.12.5-1' });
    expect(rows.at(-1)).toEqual({ name: 'zlib-ng-compat', current: '2.3.3-1', available: '2.3.3-2' });
    // The upgrade transcript from the same container says where xz comes from.
    expect(readFixture('pacman-syu-cachyos.txt')).toMatch(/^cachyos\/xz\s+5\.8\.5-1\s+5\.8\.5-2/m);
    expect(rows).toContainEqual({ name: 'xz', current: '5.8.5-1', available: '5.8.5-2' });
  });

  it('leaves out what pacman -Qu marks [ignored] (IgnorePkg)', () => {
    const rows = parseCheckupdates(readFixture('pacman-qu-dbpath-ignored.txt'));
    expect(rows).toHaveLength(45);
    expect(rows.map((row) => row.name)).not.toContain('zstd');
  });

  it('reads nothing from empty output or other lines', () => {
    expect(parseCheckupdates('')).toEqual([]);
    expect(parseCheckupdates(readFixture('pacman-sync-dbpath-key-unknown.txt'))).toEqual([]);
  });
});

describe('pacmanNeedsRestart', () => {
  it('asks for a restart after a kernel, systemd, glibc or microcode upgrade', () => {
    for (const name of ['linux', 'linux-lts', 'linux-zen', 'linux-hardened', 'linux-rt', 'linux-rt-lts', 'linux-xanmod', 'linux-xanmod-edge', 'linux-cachyos', 'linux-cachyos-bore', 'linux-cachyos-lts', 'systemd', 'glibc', 'intel-ucode', 'amd-ucode']) {
      expect(pacmanNeedsRestart([name]), name).toBe(true);
    }
  });

  it('does not for anything else, kernel headers and firmware included', () => {
    expect(
      pacmanNeedsRestart(['linux-headers', 'linux-docs', 'linux-cachyos-headers', 'linux-cachyos-bore-headers', 'linux-xanmod-headers', 'linux-firmware', 'systemd-libs', 'xz', 'zlib-ng']),
    ).toBe(false);
    expect(pacmanNeedsRestart([])).toBe(false);
  });
});

describe('parsePacmanKeyQuestions', () => {
  it('reads a packager key asked about inside the transaction, declined', () => {
    expect(parsePacmanKeyQuestions(readFixture('pacman-syu-key-declined.txt'))).toEqual([
      { id: ARCH_PACKAGER_KEY, user: 'Antonio Rojas <arojas@archlinux.org>', repo: null, answer: 'no', imported: false },
    ]);
  });

  it('reads the same key accepted, and confirmed by pacman going on to check the packages', () => {
    expect(parsePacmanKeyQuestions(readFixture('pacman-syu-key-accepted.txt'))).toEqual([
      { id: ARCH_PACKAGER_KEY, user: 'Antonio Rojas <arojas@archlinux.org>', repo: null, answer: 'yes', imported: true },
    ]);
  });

  it('reads a repository key asked about while syncing, naming the repository, once', () => {
    expect(parsePacmanKeyQuestions(readFixture('pacman-sync-key-declined.txt'))).toEqual([
      { id: CACHYOS_FINGERPRINT, user: '', repo: 'cachyos', answer: 'no', imported: false },
    ]);
    expect(parsePacmanKeyQuestions(readFixture('pacman-sync-key-accepted.txt'))).toEqual([
      { id: CACHYOS_FINGERPRINT, user: '', repo: 'cachyos', answer: 'yes', imported: true },
    ]);
  });

  it('does not count a key pacman says it could not import', () => {
    const text = [
      'downloading required keys...',
      ':: Import PGP key 7A4E76095D8A52E4, "Antonio Rojas <arojas@archlinux.org>"? [Y/n]',
      'error: key "Antonio Rojas <arojas@archlinux.org>" could not be imported',
      'error: required key missing from keyring',
    ].join('\n');
    expect(parsePacmanKeyQuestions(text)[0]).toMatchObject({ answer: 'yes', imported: false });
  });

  it('finds nothing in a transcript without a key question', () => {
    expect(parsePacmanKeyQuestions(readFixture('pacman-syu-cachyos.txt'))).toEqual([]);
  });
});

describe('parsePacmanUnknownKeys', () => {
  it('reads which repository is signed with a key the keyring lacks', () => {
    expect(parsePacmanUnknownKeys(readFixture('pacman-sync-dbpath-key-unknown.txt'))).toEqual([
      { repo: 'cachyos', id: CACHYOS_FINGERPRINT },
    ]);
  });
});

/**
 * Feed a captured transcript through an answerer the way runCommand does: each prompt line (which the
 * transcript shows with the reply it got) becomes the tail without that reply, and `recent` is the 20
 * lines before it.
 */
function replay(text: string, answer: (tail: string, recent: string[]) => string | null): string[] {
  const replies: string[] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const prompt = /^(.*(?:\[[Yy]\/[Nn]\]|\(default=[^)]*\):))(?: .*)?$/.exec(line);
    if (!prompt) return;
    replies.push(answer(prompt[1]!, lines.slice(Math.max(0, index - 20), index)) ?? '(none)');
  });
  return replies;
}

describe('pacmanAnswer', () => {
  const importArch = ':: Import PGP key 7A4E76095D8A52E4, "Antonio Rojas <arojas@archlinux.org>"? [Y/n]';
  const importRepo = `:: Import PGP key ${CACHYOS_FINGERPRINT}? [Y/n]`;

  it('refuse: says no to a key import, as runCommand passes it (trimmed) or with its trailing space', () => {
    const answer = pacmanAnswer('refuse');
    expect(answer(importArch, [])).toBe('n\n');
    expect(answer(`${importArch} `, [])).toBe('n\n');
    expect(answer(importRepo, [])).toBe('n\n');
  });

  it("refuse: takes pacman's own default for every other question (Review Focus 1)", () => {
    const answer = pacmanAnswer('refuse');
    expect(answer(':: Proceed with installation? [Y/n]', [])).toBe('\n');
    expect(answer(':: Replace foo with extra/bar? [Y/n] ', [])).toBe('\n');
    expect(answer(':: foo and bar are in conflict. Remove bar? [y/N]', [])).toBe('\n');
    expect(answer('Enter a number (default=1): ', [':: There are 2 providers available for foo:'])).toBe('\n');
    expect(answer('Enter a selection (default=all):', [])).toBe('\n');
  });

  it('refuse: says no to any other question about a key, however it is worded', () => {
    const answer = pacmanAnswer('refuse');
    expect(answer(':: Trust PGP key 7A4E76095D8A52E4 for this repository? [Y/n]', [])).toBe('n\n');
    expect(answer(':: Import GPG key 0xF577861E? [y/N]', [])).toBe('n\n');
  });

  it('accept: takes the default for everything, key imports included', () => {
    const answer = pacmanAnswer('accept');
    expect(answer(importArch, [])).toBe('\n');
    expect(answer(importRepo, [])).toBe('\n');
    expect(answer(':: Proceed with installation? [Y/n]', [])).toBe('\n');
    expect(answer('Enter a number (default=1):', [])).toBe('\n');
  });

  it('writes nothing for output that is not a question, progress redraws included', () => {
    for (const mode of ['refuse', 'accept'] as const) {
      const answer = pacmanAnswer(mode);
      expect(answer(' core downloading...', [])).toBeNull();
      expect(answer('upgrading systemd...', [])).toBeNull();
      expect(answer('( 3/15) Creating iconv module configuration cache...', [])).toBeNull();
      expect(answer('\r extra downloading...', [])).toBeNull();
      expect(answer(':: Synchronizing package databases...', [])).toBeNull();
      expect(answer('Total Download Size:    57.28 MiB', [])).toBeNull();
    }
  });

  it('replays the captured transcripts', () => {
    expect(replay(readFixture('pacman-syu-cachyos.txt'), pacmanAnswer('refuse'))).toEqual(['\n']);
    expect(replay(readFixture('pacman-syu-key-declined.txt'), pacmanAnswer('refuse'))).toEqual(['\n', 'n\n']);
    expect(replay(readFixture('pacman-syu-key-accepted.txt'), pacmanAnswer('refuse'))).toEqual(['\n', 'n\n']);
    expect(replay(readFixture('pacman-syu-key-accepted.txt'), pacmanAnswer('accept'))).toEqual(['\n', '\n']);
    expect(replay(readFixture('pacman-sync-key-declined.txt'), pacmanAnswer('refuse'))).toEqual(['n\n', 'n\n']);
    expect(replay(readFixture('pacman-sync-key-accepted.txt'), pacmanAnswer('accept'))).toEqual(['\n']);
  });
});

describe('probePacman (Review Focus 4)', () => {
  const healthy: PacmanProbeChecks = {
    findPacman: async () => '/usr/bin/pacman',
    localDbPopulated: async () => true,
    findCheckupdates: async () => '/usr/bin/checkupdates',
    findFakeroot: async () => '/usr/bin/fakeroot',
    version: async () => '7.1.0',
  };

  it('is available on an Arch system whose local database is populated', async () => {
    expect(await probePacman(healthy)).toMatchObject({ available: true, binary: '/usr/bin/pacman', version: '7.1.0', unavailable: null });
  });

  it('is available without pacman-contrib, through the temp-database route, when fakeroot is there', async () => {
    expect((await probePacman({ ...healthy, findCheckupdates: async () => null })).available).toBe(true);
  });

  it('is unavailable when /var/lib/pacman/local is missing or empty, as with a stray pacman on Fedora', async () => {
    const probe = await probePacman({ ...healthy, localDbPopulated: async () => false });
    expect(probe).toMatchObject({ available: false, unavailable: 'incapable', binary: '/usr/bin/pacman' });
    expect(probe.unavailableDetail).toMatch(/\/var\/lib\/pacman\/local/);
  });

  it('is unavailable when neither checkupdates nor the temp-database route can work (no fakeroot)', async () => {
    for (const checkupdates of ['/usr/bin/checkupdates', null]) {
      const probe = await probePacman({ ...healthy, findCheckupdates: async () => checkupdates, findFakeroot: async () => null });
      expect(probe).toMatchObject({ available: false, unavailable: 'incapable' });
      expect(probe.unavailableDetail).toMatch(/to list updates safely/);
      expect(probe.unavailableDetail).toMatch(/fakeroot/);
    }
  });

  it('is missing when there is no pacman', async () => {
    expect((await probePacman({ ...healthy, findPacman: async () => null })).unavailable).toBe('missing');
  });

  it('reads the version pacman --version prints', () => {
    expect(firstVersionLike(readFixture('pacman-version.txt'))).toBe('7.1.0');
  });
});

// POSIX modes, uids and symlinks: none of it means the same on Windows, where pacman never runs.
describe.skipIf(process.platform === 'win32')('preparePrivateDbDir', () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'fate-pacman-test-'));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const uid = process.getuid?.() ?? 0;

  it("makes a private directory per user, with `local` pointing at pacman's own local database", async () => {
    const dir = await preparePrivateDbDir(base, uid, '/var/lib/pacman/local');
    expect(dir).toBe(join(base, `fate-pacman-db-${uid}`));
    expect((await lstat(dir)).mode & 0o777).toBe(0o700);
    expect(await readlink(join(dir, 'local'))).toBe('/var/lib/pacman/local');
    // Again: the same directory, reused.
    expect(await preparePrivateDbDir(base, uid, '/var/lib/pacman/local')).toBe(dir);
  });

  it('repoints a `local` link of its own that points elsewhere', async () => {
    const dir = join(base, `fate-pacman-db-${uid}`);
    await mkdir(dir, { mode: 0o700 });
    await symlink('/somewhere/else', join(dir, 'local'));
    await preparePrivateDbDir(base, uid, '/var/lib/pacman/local');
    expect(await readlink(join(dir, 'local'))).toBe('/var/lib/pacman/local');
  });

  it('refuses a directory others can reach, or a link in its place, and changes nothing there', async () => {
    const dir = join(base, `fate-pacman-db-${uid}`);
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o755);
    await expect(preparePrivateDbDir(base, uid, '/var/lib/pacman/local')).rejects.toThrow(/private/);
    await expect(lstat(join(dir, 'local'))).rejects.toThrow();
    await rm(dir, { recursive: true });
    await symlink(base, dir);
    await expect(preparePrivateDbDir(base, uid, '/var/lib/pacman/local')).rejects.toThrow(/private/);
  });
});

// ── scan and upgrade, with runCommand replaced ──────────────────────────────────────────────────────

const commandResult = (patch: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout: '',
  stderr: '',
  lines: [],
  timedOut: false,
  cancelled: false,
  spawnFailed: false,
  durationMs: 1,
  display: 'stub',
  ...patch,
});

/** A result whose output is a fixture, split into lines the way runCommand reports them. */
const fromFixture = (name: string, code: number): CommandResult => {
  const text = readFixture(name);
  return commandResult({ code, stdout: text, lines: text.split('\n').filter((line) => line.trim().length > 0) });
};

const info: ProviderInfo = {
  id: 'pacman',
  label: 'pacman',
  command: 'pacman',
  kind: 'system',
  blurb: '',
  available: true,
  binary: '/usr/bin/pacman',
  version: '7.1.0',
  unavailable: null,
  unavailableDetail: null,
  environments: [],
  needsElevation: false,
};

function harness(signingKeys: 'refuse' | 'accept' = 'refuse'): {
  rt: ProviderRuntime;
  logged: Array<{ text: string; level: string }>;
} {
  const logged: Array<{ text: string; level: string }> = [];
  return {
    logged,
    rt: {
      signal: new AbortController().signal,
      timeoutMs: 60_000,
      emit: (text, level) => logged.push({ text, level }),
      emitStream: () => undefined,
      options: { includeSelfUpdatingApps: false, signingKeys },
    },
  };
}

const DB_DIR = '/tmp/fate-pacman-db-1000';
const tools = (patch: Partial<PacmanScanTools> = {}): PacmanScanTools => ({
  checkupdates: '/usr/bin/checkupdates',
  fakeroot: '/usr/bin/fakeroot',
  prepareDbDir: async () => DB_DIR,
  ...patch,
});

/** Route each command to a canned result: checkupdates, the temp-database sync, -Qu, or the upgrade. */
function route(results: { checkupdates?: CommandResult; sync?: CommandResult; query?: CommandResult; upgrade?: CommandResult }): RunOptions[] {
  const calls: RunOptions[] = [];
  runCommandMock.mockImplementation(async (options: RunOptions) => {
    calls.push(options);
    const key =
      options.file === '/usr/bin/checkupdates'
        ? 'checkupdates'
        : options.file === '/usr/bin/fakeroot'
          ? 'sync'
          : options.file === '/usr/bin/pkexec'
            ? 'upgrade'
            : options.args[0] === '-Qu'
              ? 'query'
              : 'other';
    return results[key as keyof typeof results] ?? commandResult({ code: 1, stderr: `no stub for ${key}` });
  });
  return calls;
}

/** Every argv a scan issued must keep -Sy off the live database. */
function expectNoLiveSync(calls: RunOptions[]): void {
  for (const call of calls) {
    const syncs = call.args.some((arg) => /^-S[a-z]*y/.test(arg));
    if (syncs) expect(call.args, call.args.join(' ')).toContain('--dbpath');
    expect(call.answer).toBeUndefined();
    expect(call.input).toBeUndefined();
    expect(call.extraEnv?.LC_ALL).toBe('C');
  }
}

describe('pacman scan', () => {
  beforeEach(() => {
    runCommandMock.mockReset();
  });

  it('offers one Full system upgrade row carrying every package, and logs each package', async () => {
    const calls = route({ checkupdates: fromFixture('pacman-checkupdates-arch.txt', 0) });
    const { rt, logged } = harness();
    const items = await scanPacman('/usr/bin/pacman', rt, tools());

    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({
      key: 'pacman:-:system-upgrade',
      id: 'system-upgrade',
      name: 'Full system upgrade',
      availableVersion: '46 packages',
      uncertain: false,
      pinned: false,
    });
    expect(item!.deliberate).toBeFalsy();
    expect(item!.contents).toHaveLength(46);
    expect(item!.contents![0]).toEqual({ name: 'archlinux-keyring', current: '20260909-1', available: '20261204-1' });

    const listed = logged.filter((line) => / -> /.test(line.text)).map((line) => line.text);
    expect(listed).toHaveLength(46);
    expect(listed[0]).toBe('archlinux-keyring 20260909-1 -> 20261204-1');
    expect(listed.at(-1)).toBe('zstd 1.5.7-3 -> 1.6.0-1');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe('/usr/bin/checkupdates');
    expectNoLiveSync(calls);
  });

  it('identifies the set by digests: what it would install (skipToken) and what is installed (stateToken)', async () => {
    route({ checkupdates: fromFixture('pacman-checkupdates-arch.txt', 0) });
    const [item] = await scanPacman('/usr/bin/pacman', harness().rt, tools());
    expect(item!.skipToken).toMatch(/^[0-9a-f]{12}$/);
    expect(item!.stateToken).toMatch(/^[0-9a-f]{12}$/);
    expect(item!.skipToken).not.toBe(item!.stateToken);
    // The display strings stay as the design has them.
    expect(item).toMatchObject({ currentVersion: 'Installed', availableVersion: '46 packages' });
  });

  it('a skip hides that exact set again, but never a different set of the same size', async () => {
    const listing = readFixture('pacman-checkupdates-arch.txt');
    const scanOf = async (text: string): Promise<UpdateItem> => {
      route({ checkupdates: commandResult({ code: 0, stdout: text }) });
      return (await scanPacman('/usr/bin/pacman', harness().rt, tools()))[0]!;
    };
    const first = await scanOf(listing);
    const rule: SkipRule = { key: 'pacman:system-upgrade', version: skipVersionOf(first), name: first.name, at: 0 };
    expect(rule.version).toBe(first.skipToken);

    const same = await scanOf(listing.split('\n').reverse().join('\n'));
    expect(isSkipped(same, [rule])).toBe(true);

    // Still 46 packages, but openssl has moved on since: a different upgrade, offered again.
    const different = await scanOf(listing.replace('openssl 3.6.5-1 -> 4.1.1-1', 'openssl 3.6.5-1 -> 4.1.2-1'));
    expect(different.availableVersion).toBe('46 packages');
    expect(isSkipped(different, [rule])).toBe(false);

    // A rule recorded by size alone, as before the digest, matches nothing.
    expect(isSkipped(different, [{ ...rule, version: '46 packages' }])).toBe(false);
  });

  it('returns nothing when checkupdates finds nothing (exit 2)', async () => {
    route({ checkupdates: commandResult({ code: 2 }) });
    expect(await scanPacman('/usr/bin/pacman', harness().rt, tools())).toEqual([]);
  });

  it('without pacman-contrib, syncs a private copy of the databases and queries that', async () => {
    const calls = route({
      sync: commandResult({ lines: [':: Synchronizing package databases...'] }),
      query: fromFixture('pacman-qu-dbpath-ignored.txt', 0),
    });
    const items = await scanPacman('/usr/bin/pacman', harness().rt, tools({ checkupdates: null }));

    expect(calls[0]!.file).toBe('/usr/bin/fakeroot');
    expect(calls[0]!.args).toEqual([
      '--',
      '/usr/bin/pacman',
      '-Sy',
      '--disable-sandbox-filesystem',
      '--dbpath',
      DB_DIR,
      '--logfile',
      '/dev/null',
    ]);
    expect(calls[1]!.file).toBe('/usr/bin/pacman');
    expect(calls[1]!.args).toEqual(['-Qu', '--dbpath', DB_DIR]);
    expectNoLiveSync(calls);

    expect(items).toHaveLength(1);
    expect(items[0]!.availableVersion).toBe('45 packages');
    expect(items[0]!.contents!.map((row) => row.name)).not.toContain('zstd');
  });

  it('returns nothing when the private query finds nothing (-Qu exits 1 with no output)', async () => {
    route({ sync: commandResult(), query: commandResult({ code: 1 }) });
    expect(await scanPacman('/usr/bin/pacman', harness().rt, tools({ checkupdates: null }))).toEqual([]);
  });

  it('reports an error from the private query rather than reading it as "nothing to upgrade"', async () => {
    const line = "error: database 'cachyos' is not valid (invalid or corrupted database (PGP signature))";
    route({ sync: commandResult(), query: commandResult({ code: 1, stderr: `${line}\n`, lines: [line] }) });
    await expect(scanPacman('/usr/bin/pacman', harness().rt, tools({ checkupdates: null }))).rejects.toThrow(/not valid/);
  });

  it('when checkupdates fails, asks pacman directly to learn why: a repository key it lacks is named, never imported', async () => {
    const calls = route({
      checkupdates: commandResult({ code: 1, stderr: '==> ERROR: Cannot fetch updates\n', lines: ['==> ERROR: Cannot fetch updates'] }),
      sync: fromFixture('pacman-sync-dbpath-key-unknown.txt', 1),
    });
    const scan = scanPacman('/usr/bin/pacman', harness('accept').rt, tools());
    await expect(scan).rejects.toThrow(/cachyos/);
    await expect(scanPacman('/usr/bin/pacman', harness('accept').rt, tools())).rejects.toThrow(CACHYOS_FINGERPRINT);
    await expect(scanPacman('/usr/bin/pacman', harness('accept').rt, tools())).rejects.toThrow(ACCEPT_IN_TERMINAL);
    expectNoLiveSync(calls);
  });

  it('reports any other failure with pacman\'s own words', async () => {
    route({
      sync: commandResult({
        code: 1,
        stderr: 'error: failed to synchronize all databases (failed to retrieve some files)\n',
        lines: ['error: failed to synchronize all databases (failed to retrieve some files)'],
      }),
    });
    await expect(scanPacman('/usr/bin/pacman', harness().rt, tools({ checkupdates: null }))).rejects.toThrow(/failed to retrieve some files/);
  });

  it('says what to install when there is no fakeroot', async () => {
    const calls = route({});
    await expect(scanPacman('/usr/bin/pacman', harness().rt, tools({ fakeroot: null }))).rejects.toThrow(/to list updates safely/);
    expect(calls).toEqual([]);
  });
});

const systemUpgrade = (names: string[] = []): UpdateItem => ({
  key: 'pacman:-:system-upgrade',
  provider: 'pacman',
  environment: null,
  id: 'system-upgrade',
  name: 'Full system upgrade',
  currentVersion: 'Installed',
  availableVersion: `${names.length} packages`,
  source: null,
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
  contents: names.map((name) => ({ name, current: '1-1', available: '2-1' })),
});

describe('pacman upgradeMany', () => {
  beforeEach(() => {
    runCommandMock.mockReset();
  });

  it('runs exactly pkexec <pacman> -Syu: no package names, no --noconfirm, C locale, never interrupted', async () => {
    const calls = route({ upgrade: fromFixture('pacman-syu-cachyos.txt', 0) });
    const result = await pacmanProvider.upgradeMany!([systemUpgrade(['xz', 'zlib-ng'])], info, harness().rt);

    expect(calls).toHaveLength(1);
    const upgrade = calls[0]!;
    expect(upgrade.file).toBe('/usr/bin/pkexec');
    expect(upgrade.args[0]).toBe('/usr/bin/pacman');
    // The partial-upgrade rule: one full -Syu, nothing else after the wrapper.
    expect(upgrade.args.slice(1)).toEqual(['-Syu']);
    expect(pacmanUpgradeArgs()).toEqual(['-Syu']);
    expect(upgrade.args).not.toContain('--noconfirm');
    expect(upgrade.extraEnv?.LC_ALL).toBe('C');
    expect(upgrade.uninterruptible).toBe(true);
    expect(typeof upgrade.answer).toBe('function');
    expect(result.viaPkexec).toBe(true);
    expect(result.restartPending).toBeFalsy();
    expect(__test.classify('pacman', result).status).toBe('success');
  });

  it('upgrade (one row) takes the same single -Syu', async () => {
    const calls = route({ upgrade: commandResult() });
    await pacmanProvider.upgrade(systemUpgrade(['xz']), info, harness().rt);
    expect(calls[0]!.args.slice(1)).toEqual(['-Syu']);
  });

  it('answers the transaction with the setting in force', async () => {
    const calls = route({ upgrade: commandResult() });
    await pacmanProvider.upgradeMany!([systemUpgrade()], info, harness('refuse').rt);
    expect(calls[0]!.answer!(':: Import PGP key 7A4E76095D8A52E4, "Antonio Rojas <arojas@archlinux.org>"? [Y/n]', [])).toBe('n\n');
    const accepting = route({ upgrade: commandResult() });
    await pacmanProvider.upgradeMany!([systemUpgrade()], info, harness('accept').rt);
    expect(accepting[0]!.answer!(':: Import PGP key 7A4E76095D8A52E4, "Antonio Rojas <arojas@archlinux.org>"? [Y/n]', [])).toBe('\n');
  });

  it('refuse: a declined packager key fails the run, naming the key and the terminal command', async () => {
    route({ upgrade: fromFixture('pacman-syu-key-declined.txt', 1) });
    const result = await pacmanProvider.upgradeMany!([systemUpgrade()], info, harness('refuse').rt);

    expect(result.failureDetail).toContain('Nothing was installed');
    expect(result.failureDetail).toContain(ARCH_PACKAGER_KEY);
    expect(result.failureDetail).toContain('Antonio Rojas <arojas@archlinux.org>');
    expect(result.failureDetail).toContain(ACCEPT_IN_TERMINAL);
    expect(result.keysAccepted).toBeUndefined();

    const verdict = __test.classify('pacman', result);
    expect(verdict.status).toBe('failed');
    expect(verdict.detail).toContain(ACCEPT_IN_TERMINAL);
    expect(verdict.retryable).toBe(false);
  });

  it('refuse: a declined repository key names the repository', async () => {
    route({ upgrade: fromFixture('pacman-sync-key-declined.txt', 1) });
    const result = await pacmanProvider.upgradeMany!([systemUpgrade()], info, harness('refuse').rt);
    expect(result.failureDetail).toContain('cachyos');
    expect(result.failureDetail).toContain(CACHYOS_FINGERPRINT);
  });

  it('accept: an imported key is logged at warn level and counted, and a glibc or systemd upgrade wants a restart', async () => {
    route({ upgrade: fromFixture('pacman-syu-key-accepted.txt', 0) });
    const { rt, logged } = harness('accept');
    const result = await pacmanProvider.upgradeMany!([systemUpgrade()], info, rt);

    const warnings = logged.filter((line) => line.level === 'warn').map((line) => line.text);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(ARCH_PACKAGER_KEY);
    expect(warnings[0]).toContain('Antonio Rojas <arojas@archlinux.org>');
    expect(result.keysAccepted).toBe(1);
    expect(result.failureDetail).toBeUndefined();
    // The transcript upgrades glibc and systemd, though the row's list here names neither.
    expect(result.restartPending).toBe(true);
    expect(__test.classify('pacman', result)).toMatchObject({ status: 'success', restartPending: true });
  });

  it('accept: a key the transcript shows declined is neither logged as accepted nor counted', async () => {
    route({ upgrade: fromFixture('pacman-syu-key-declined.txt', 1) });
    const { rt, logged } = harness('accept');
    const result = await pacmanProvider.upgradeMany!([systemUpgrade()], info, rt);
    expect(logged.some((line) => line.text.startsWith('Accepted'))).toBe(false);
    expect(result.keysAccepted).toBeUndefined();
  });

  it('marks the run restart-pending when the row lists a kernel', async () => {
    route({ upgrade: commandResult() });
    const result = await pacmanProvider.upgradeMany!([systemUpgrade(['linux-cachyos', 'xz'])], info, harness().rt);
    expect(result.restartPending).toBe(true);
  });

  it('does not after a failed run', async () => {
    route({ upgrade: fromFixture('pacman-syu-key-declined.txt', 1) });
    const result = await pacmanProvider.upgradeMany!([systemUpgrade(['linux'])], info, harness().rt);
    expect(result.restartPending).toBeFalsy();
  });
});

describe('pacman in the session', () => {
  it('reads a held database lock as another package manager running, and retryable', () => {
    const result = { ...fromFixture('pacman-syu-lock.txt', 1), viaPkexec: true };
    expect(result.stdout).toContain('unable to lock database');
    expect(__test.classify('pacman', result)).toMatchObject({
      status: 'failed',
      detail: 'Another package manager is running.',
      retryable: true,
    });
  });

  it('counts pacman among the managers that can change app launchers', () => {
    expect(__test.touchesShortcuts([systemUpgrade(['firefox'])])).toBe(true);
  });
});
