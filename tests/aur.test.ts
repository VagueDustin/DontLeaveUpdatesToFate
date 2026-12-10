/**
 * aur.test.ts: the AUR provider, through paru 2.2.1 or yay 13.1.0, against output captured with LC_ALL=C
 * in a rootless CachyOS container (libalpm 16.0.1, pacman 7.1.0), as a normal user.
 *
 * Fixtures:
 * - `aur-paru-qua.txt`, `aur-yay-qua.txt`: `-Qua` with pfetch 1.10.0-1 built from an old commit of its
 *   AUR repository, an empty stub package built locally as `spotify` 1:1.2.0.1165-1 (an epoch; the AUR
 *   has 1:1.3.12.2781-1), and a stub `ufetch-git` whose commit in paru's devel database was set back
 *   (paru reports `latest-commit`; yay keeps its own development database, which had no entry for it).
 * - `aur-*-qua-arch.txt`, `aur-*-version-arch.txt`: the same pfetch on Arch Linux, with paru-bin and
 *   yay-bin built from the AUR.
 * - `aur-*-qua-ignored.txt`: the same with `IgnorePkg = pfetch`.
 * - `aur-*-qua-offline-stderr.txt`: `-Qua` with no network (exit 1; stdout empty).
 * - `aur-*-version.txt`, and each helper's `--help`, named for the flags read from it.
 * - `aur-<helper>-upgrade.txt`, `-refuse-pacman-key.txt`, `-refuse-source-key.txt`, `-accept.txt`: the
 *   provider's own upgrade command lines run through the real runCommand by
 *   `scripts/check-aur-keys.mjs`, with sudo in place of pkexec, so each is the lines the app logs. The
 *   image lacks the packager key that signs cowsay (which cowsay-cthulhu depends on), and neofetch's
 *   source is a git commit signed by a key the user does not have.
 *
 * No real helper runs here: runCommand is replaced, and pkexec is the stubbed polkit model.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, RunOptions } from '../src/main/exec.js';
import type { ProviderInfo, UpdateItem } from '../src/shared/types.js';
import type { ProviderRuntime } from '../src/main/providers/types.js';

const { runCommandMock, polkit } = vi.hoisted(() => ({ runCommandMock: vi.fn(), polkit: { available: true } }));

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
        available: async () => polkit.available,
        wrap: (file: string, args: string[]) => ({ file: '/usr/bin/pkexec', args: [file, ...args] }),
        stats: () => ({ shown: 0, declined: 0 }),
        recordPrompt: () => undefined,
      },
    },
  };
});

import { assertSafeArg, isSafePackageId } from '../src/main/exec.js';
import {
  AUR_MISSING,
  aurAnswer,
  aurProvider,
  aurBatchTimeoutMs,
  aurUpgradeArgs,
  helperOf,
  parseAurOutdated,
  probeAur,
  type AurProbeChecks,
} from '../src/main/providers/aur.js';
import {
  AUR_PASSWORD_NOTE,
  parseAurImportedSourceKeys,
  parseAurMissingSourceKeys,
  parseAurPacmanKeys,
} from '../src/main/providers/aur-parse.js';
import { PKEXEC_UNAVAILABLE } from '../src/main/platform/polkit.js';
import { firstVersionLike } from '../src/main/providers/util.js';
import { __test } from '../src/main/session.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const readFixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

/** The key that signs cowsay (T.J. Townsend), as pacman names it: the signing key's id. */
const PACKAGER_KEY = 'F296BDE50368C6CE';
/** neofetch's validpgpkeys entry (Dylan Araps), as makepkg and gpg name it. */
const SOURCE_KEY = '46D62DD9F1DE636E';
/** Its full fingerprint, as both helpers list it before importing. */
const SOURCE_FINGERPRINT = '7C20ADCD35D9797789B6BCC046D62DD9F1DE636E';

const HELPERS = { paru: '/usr/bin/paru', yay: '/usr/bin/yay' } as const;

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

/** A transcript fixture, as runCommand reported it: the logged lines, both streams. */
const transcript = (name: string, code: number): CommandResult => {
  const text = readFixture(name);
  return commandResult({ code, stdout: text, lines: text.split('\n').filter((line) => line.trim().length > 0) });
};

const infoFor = (helper: keyof typeof HELPERS): ProviderInfo => ({
  id: 'aur',
  label: 'AUR',
  command: 'paru or yay',
  kind: 'system',
  blurb: '',
  available: true,
  binary: HELPERS[helper],
  version: null,
  unavailable: null,
  unavailableDetail: null,
  environments: [],
  needsElevation: false,
});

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

/** Every command returns `result`; the calls are recorded. */
function stub(result: CommandResult): RunOptions[] {
  const calls: RunOptions[] = [];
  runCommandMock.mockImplementation(async (options: RunOptions) => {
    calls.push(options);
    return result;
  });
  return calls;
}

const row = (id: string): UpdateItem => ({
  key: `aur:-:${id}`,
  provider: 'aur',
  environment: null,
  id,
  name: id,
  currentVersion: '1',
  availableVersion: '2',
  source: 'AUR',
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
  deliberate: true,
});

describe('parseAurOutdated', () => {
  it('reads paru -Qua exactly: an epoch kept, and a development package at latest-commit', () => {
    expect(parseAurOutdated(readFixture('aur-paru-qua.txt'))).toEqual([
      { name: 'pfetch', current: '1.10.0-1', available: '1.11.0-1' },
      { name: 'spotify', current: '1:1.2.0.1165-1', available: '1:1.3.12.2781-1' },
      { name: 'ufetch-git', current: '0.3.r0.g12b68fa-1', available: 'latest-commit' },
    ]);
  });

  it("reads yay -Qua exactly, dropping yay's age of the AUR change", () => {
    expect(readFixture('aur-yay-qua.txt')).toContain('[183d4h]');
    expect(parseAurOutdated(readFixture('aur-yay-qua.txt'))).toEqual([
      { name: 'spotify', current: '1:1.2.0.1165-1', available: '1:1.3.12.2781-1' },
      { name: 'pfetch', current: '1.10.0-1', available: '1.11.0-1' },
    ]);
  });

  it('leaves out what paru marks [ignored]; yay leaves an ignored package out itself', () => {
    expect(readFixture('aur-paru-qua-ignored.txt')).toContain('pfetch 1.10.0-1 -> 1.11.0-1 [ignored]');
    expect(parseAurOutdated(readFixture('aur-paru-qua-ignored.txt')).map((r) => r.name)).toEqual(['spotify', 'ufetch-git']);
    expect(parseAurOutdated(readFixture('aur-yay-qua-ignored.txt')).map((r) => r.name)).toEqual(['spotify']);
  });

  it('reads the same listing from the helpers built from the AUR on Arch Linux', () => {
    const pfetch = [{ name: 'pfetch', current: '1.10.0-1', available: '1.11.0-1' }];
    expect(parseAurOutdated(readFixture('aur-paru-qua-arch.txt'))).toEqual(pfetch);
    expect(parseAurOutdated(readFixture('aur-yay-qua-arch.txt'))).toEqual(pfetch);
  });

  it('reads nothing from empty output or error lines', () => {
    expect(parseAurOutdated('')).toEqual([]);
    expect(parseAurOutdated(readFixture('aur-paru-qua-offline-stderr.txt'))).toEqual([]);
    expect(parseAurOutdated(readFixture('aur-yay-qua-offline-stderr.txt'))).toEqual([]);
  });
});

describe('probeAur', () => {
  const checks = (found: Array<'paru' | 'yay'>): AurProbeChecks => ({
    find: async (command) => (found.includes(command) ? HELPERS[command] : null),
    version: async () => '1.0',
  });

  it('prefers paru when both are installed', async () => {
    expect(await probeAur(checks(['paru', 'yay']))).toMatchObject({ available: true, binary: '/usr/bin/paru' });
  });

  it('falls back to yay', async () => {
    expect(await probeAur(checks(['yay']))).toMatchObject({ available: true, binary: '/usr/bin/yay' });
  });

  it('is missing, saying what to install, when neither is there', async () => {
    expect(await probeAur(checks([]))).toEqual({
      available: false,
      binary: null,
      version: null,
      unavailable: 'missing',
      unavailableDetail: 'Install paru or yay to see AUR updates.',
      environments: [],
    });
    expect(AUR_MISSING).toBe('Install paru or yay to see AUR updates.');
  });

  it('reads each helper version from what --version prints', () => {
    expect(firstVersionLike(readFixture('aur-paru-version.txt'))).toBe('2.2.1');
    expect(firstVersionLike(readFixture('aur-yay-version.txt'))).toBe('13.1.0');
    expect(firstVersionLike(readFixture('aur-paru-version-arch.txt'))).toBe('2.2.1');
    expect(firstVersionLike(readFixture('aur-yay-version-arch.txt'))).toBe('13.1.0');
  });

  it('drives a binary named yay as yay, anything else as paru', () => {
    expect(helperOf('/usr/bin/yay')).toBe('yay');
    expect(helperOf('/usr/bin/paru')).toBe('paru');
  });
});

describe('AUR scan', () => {
  beforeEach(() => runCommandMock.mockReset());

  it('runs <helper> -Qua as the user, stdin closed, in the C locale', async () => {
    const calls = stub(commandResult({ stdout: readFixture('aur-paru-qua.txt') }));
    await aurProvider.scan(infoFor('paru'), harness().rt);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe('/usr/bin/paru');
    expect(calls[0]!.args).toEqual(['-Qua']);
    expect(calls[0]!.extraEnv?.LC_ALL).toBe('C');
    expect(calls[0]!.answer).toBeUndefined();
    expect(calls[0]!.input).toBeUndefined();
  });

  it('makes every row deliberate, sourced AUR, keeping updates the generic comparison would doubt', async () => {
    stub(commandResult({ stdout: readFixture('aur-paru-qua.txt') }));
    const items = await aurProvider.scan(infoFor('paru'), harness().rt);
    expect(items.map((item) => [item.id, item.currentVersion, item.availableVersion])).toEqual([
      ['pfetch', '1.10.0-1', '1.11.0-1'],
      ['spotify', '1:1.2.0.1165-1', '1:1.3.12.2781-1'],
      ['ufetch-git', '0.3.r0.g12b68fa-1', 'latest-commit'],
    ]);
    for (const item of items) {
      expect(item.provider).toBe('aur');
      expect(item.deliberate).toBe(true);
      expect(item.source).toBe('AUR');
      expect(item.pinned).toBe(false);
      expect(isSafePackageId(item.id)).toBe(true);
    }
  });

  it('reads yay the same way', async () => {
    stub(commandResult({ stdout: readFixture('aur-yay-qua.txt') }));
    const items = await aurProvider.scan(infoFor('yay'), harness().rt);
    expect(items.map((item) => item.id)).toEqual(['spotify', 'pfetch']);
    expect(items.every((item) => item.deliberate && item.source === 'AUR')).toBe(true);
  });

  it('returns nothing when the helper finds nothing (exit 1, no output)', async () => {
    stub(commandResult({ code: 1 }));
    expect(await aurProvider.scan(infoFor('yay'), harness().rt)).toEqual([]);
  });

  it("reports a failure in the helper's own words, not as nothing to upgrade", async () => {
    stub(commandResult({ code: 1, stderr: readFixture('aur-paru-qua-offline-stderr.txt') }));
    await expect(aurProvider.scan(infoFor('paru'), harness().rt)).rejects.toThrow(/^AUR updates cannot be listed: error sending request/);
    stub(commandResult({ code: 1, stderr: readFixture('aur-yay-qua-offline-stderr.txt') }));
    await expect(aurProvider.scan(infoFor('yay'), harness().rt)).rejects.toThrow(/^AUR updates cannot be listed: request failed/);
  });
});

describe('aurUpgradeArgs', () => {
  it('paru, refuse: AUR-only, the named packages, --noconfirm, pkexec for sudo, no key fetched or imported', () => {
    expect(aurUpgradeArgs('paru', 'refuse', '/usr/bin/pkexec', ['pfetch', 'spotify'])).toEqual([
      '-S', '--aur', '--needed', '--noconfirm', '--skipreview', '--nosudoloop', '--ask=64', '--nopgpfetch',
      '--sudo', '/usr/bin/pkexec', '--', 'pfetch', 'spotify',
    ]);
  });

  it('paru, accept: --pgpfetch, and pacman left to its own default', () => {
    const args = aurUpgradeArgs('paru', 'accept', '/usr/bin/pkexec', ['pfetch']);
    expect(args).toEqual(['-S', '--aur', '--needed', '--noconfirm', '--skipreview', '--nosudoloop', '--pgpfetch', '--sudo', '/usr/bin/pkexec', '--', 'pfetch']);
  });

  it('yay, refuse: no --noconfirm (yay would import a source key under it), pacman told to decline keys', () => {
    const args = aurUpgradeArgs('yay', 'refuse', '/usr/bin/pkexec', ['pfetch']);
    expect(args).toEqual([
      '-S', '--aur', '--needed', '--ask=64',
      '--answerclean', 'None', '--answerdiff', 'None', '--answeredit', 'None', '--sudoloop=false',
      '--sudo', '/usr/bin/pkexec', '--', 'aur/pfetch',
    ]);
    expect(args).not.toContain('--noconfirm');
    expect(args).not.toContain('--pgpfetch');
  });

  it('yay, accept: --noconfirm and --pgpfetch', () => {
    const args = aurUpgradeArgs('yay', 'accept', '/usr/bin/pkexec', ['pfetch']);
    expect(args.slice(0, 5)).toEqual(['-S', '--aur', '--needed', '--noconfirm', '--pgpfetch']);
    expect(args).not.toContain('--ask=64');
  });

  it("spells every helper option as that helper's --help does, and passes the argument check", () => {
    const helps = { paru: readFixture('aur-paru-help-sudo-pgpfetch-nopgpfetch.txt'), yay: readFixture('aur-yay-help-sudo-pgpfetch.txt') };
    // pacman's own options, passed through by the helper (see aur-parse.ts).
    const pacmanOptions = new Set(['-S', '--needed', '--noconfirm', '--ask=64', '--']);
    for (const helper of ['paru', 'yay'] as const) {
      for (const mode of ['refuse', 'accept'] as const) {
        const args = aurUpgradeArgs(helper, mode, '/usr/bin/pkexec', ['pfetch']);
        for (const arg of args) assertSafeArg(arg, 'linux');
        for (const arg of args.filter((a) => a.startsWith('-') && !pacmanOptions.has(a))) {
          const name = arg.replace(/=.*$/, '').replace(/^--no(?=pgpfetch|sudoloop)/, '--');
          const spelled = helps[helper].includes(name) || (name.startsWith('--') && helps[helper].includes(`--[no]${name.slice(2)}`));
          expect(spelled, `${helper} ${arg}`).toBe(true);
        }
      }
    }
  });
});

describe('aurAnswer (yay, refuse mode)', () => {
  const refuse = aurAnswer();

  it("says no to yay's source-key import", () => {
    expect(refuse(':: Import? [Y/n]', [' -> 7C20ADCD35D9797789B6BCC046D62DD9F1DE636E, required by: neofetch'])).toBe('n\n');
    expect(refuse('Import? [Y/n]', [])).toBe('n\n');
  });

  it('says no to any other question about a key, however it is worded', () => {
    expect(refuse(':: Import PGP key F296BDE50368C6CE, "T.J. Townsend <blakkheim@archlinux.org>"? [Y/n]', [])).toBe('n\n');
    expect(refuse('Trust signing key 46D62DD9F1DE636E? [y/N]', [])).toBe('n\n');
  });

  it("takes the default for yay's own questions, recognised by their text", () => {
    expect(refuse(':: Remove make dependencies after install? [y/N]', [])).toBe('\n');
    expect(refuse(':: Proceed with install? [Y/n]', [])).toBe('\n');
    expect(refuse(':: Try to build them anyway? [Y/n]', [])).toBe('\n');
  });

  it("takes the default at yay's input line only after a line yay prints for it", () => {
    expect(refuse('==>', ['Enter a number (default=1):'])).toBe('\n');
    expect(refuse('==>', ['==> Packages to exclude (eg: "1 2 3", "1-3", "^4"):'])).toBe('\n');
    expect(refuse('==>', ['==> [N]one [A]ll [Ab]ort [I]nstalled [No]tInstalled or (1 2 3, 1-3, ^4)'])).toBe('\n');
    expect(refuse('==>', ['==> Starting build()...'])).toBeNull();
  });

  it('writes nothing for an unrecognised question, so no newline can wait in the pipe for Import?', () => {
    // A build script's own question, and pacman's (pacman never reads under --ask).
    expect(refuse('Overwrite existing configuration? [Y/n]', [])).toBeNull();
    expect(refuse('==> Continue building anyway? [Y/n]', [])).toBeNull();
    expect(refuse(':: Proceed with installation? [Y/n]', [])).toBeNull();
    expect(refuse(':: Replace foo with extra/bar? [Y/n]', [])).toBeNull();
  });

  it('writes nothing for output that is not a question', () => {
    expect(refuse('==> Making package: pfetch 1.11.0-1', [])).toBeNull();
    expect(refuse(' cowsay-3.8.4-1-any downloading...', [])).toBeNull();
  });

  it('replays every prompt in the captured yay transcripts with the answer that was given, or none', () => {
    for (const name of ['aur-yay-upgrade.txt', 'aur-yay-refuse-pacman-key.txt', 'aur-yay-refuse-source-key.txt']) {
      const lines = readFixture(name).split('\n');
      let prompts = 0;
      lines.forEach((line, index) => {
        // runCommand records an answered prompt as "<tail> <reply>"; pacman's own questions end the line.
        const match = /^(.*\[[Yy]\/[Nn]\]:?)(?: (\S+))?$/.exec(line.trim());
        if (!match) return;
        prompts++;
        const expected = match[2] === undefined ? null : `${match[2]}\n`;
        // pacman's key question is refused by --ask=64 and printed with no reply; the answerer would say no too.
        if (/Import PGP key/.test(match[1]!)) expect(refuse(match[1]!, lines.slice(0, index)), line).toBe('n\n');
        else expect(refuse(match[1]!, lines.slice(0, index)), `${name}: ${line}`).toBe(expected);
      });
      expect(prompts, name).toBeGreaterThan(0);
    }
    expect(readFixture('aur-yay-refuse-source-key.txt')).toContain(':: Import? [Y/n] n');
  });
});

describe('AUR upgradeMany', () => {
  beforeEach(() => {
    runCommandMock.mockReset();
    polkit.available = true;
  });

  it('runs the helper itself as the user, never through pkexec, and tells it to use pkexec', async () => {
    const calls = stub(transcript('aur-paru-upgrade.txt', 0));
    const result = await aurProvider.upgradeMany!([row('pfetch'), row('spotify')], infoFor('paru'), harness().rt);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.file).toBe('/usr/bin/paru');
    expect(call.args).toEqual(aurUpgradeArgs('paru', 'refuse', '/usr/bin/pkexec', ['pfetch', 'spotify']));
    expect(call.args[call.args.indexOf('--sudo') + 1]).toBe('/usr/bin/pkexec');
    expect(call.args).toContain('--noconfirm');
    expect(call.args.slice(-3)).toEqual(['--', 'pfetch', 'spotify']);
    expect(call.extraEnv?.LC_ALL).toBe('C');
    // A build as the user can be cancelled; nothing here is pkexec's own exit code.
    expect(call.uninterruptible).toBeFalsy();
    // But the helper starts its own pkexec install steps, so quitting the app waits for the batch.
    expect(call.holdsQuit).toBe(true);
    expect(call.answer).toBeUndefined();
    expect(result.viaPkexec).toBeFalsy();
    expect(__test.classify('aur', result).status).toBe('success');
  });

  it('gives the batch one timeout per package, and never less than an hour', async () => {
    expect(aurBatchTimeoutMs(900_000, 5)).toBe(4_500_000);
    expect(aurBatchTimeoutMs(900_000, 1)).toBe(3_600_000);
    expect(aurBatchTimeoutMs(60_000, 2)).toBe(3_600_000);
    expect(aurBatchTimeoutMs(1_800_000, 3)).toBe(5_400_000);

    const calls = stub(commandResult());
    const { rt } = harness();
    await aurProvider.upgradeMany!([row('a'), row('b'), row('c')], infoFor('paru'), { ...rt, timeoutMs: 1_500_000 });
    expect(calls[0]!.timeoutMs).toBe(4_500_000);
  });

  it('says in the log, before the command, that there may be more than one password prompt', async () => {
    stub(commandResult());
    const { rt, logged } = harness();
    await aurProvider.upgradeMany!([row('pfetch')], infoFor('yay'), rt);
    const note = logged.findIndex((line) => line.text === 'AUR installs may ask for your password more than once.');
    const command = logged.findIndex((line) => line.level === 'command');
    expect(AUR_PASSWORD_NOTE).toBe('AUR installs may ask for your password more than once.');
    expect(note).toBeGreaterThanOrEqual(0);
    expect(note).toBeLessThan(command);
  });

  it('upgrade (one row) runs the same command for that name', async () => {
    const calls = stub(commandResult());
    await aurProvider.upgrade(row('pfetch'), infoFor('paru'), harness().rt);
    expect(calls[0]!.args.slice(-2)).toEqual(['--', 'pfetch']);
  });

  it('passes the no-PGP-fetch flag in refuse mode and the PGP-fetch flag in accept mode', async () => {
    const refusing = stub(commandResult());
    await aurProvider.upgradeMany!([row('pfetch')], infoFor('paru'), harness('refuse').rt);
    expect(refusing[0]!.args).toContain('--nopgpfetch');
    expect(refusing[0]!.args).not.toContain('--pgpfetch');
    const accepting = stub(commandResult());
    await aurProvider.upgradeMany!([row('pfetch')], infoFor('paru'), harness('accept').rt);
    expect(accepting[0]!.args).toContain('--pgpfetch');
    expect(accepting[0]!.args).not.toContain('--nopgpfetch');
  });

  it('yay in refuse mode answers its questions one by one instead of --noconfirm', async () => {
    const calls = stub(commandResult());
    await aurProvider.upgradeMany!([row('pfetch')], infoFor('yay'), harness('refuse').rt);
    expect(calls[0]!.args).not.toContain('--noconfirm');
    expect(calls[0]!.answer!(':: Import? [Y/n]', [])).toBe('n\n');
    const accepting = stub(commandResult());
    await aurProvider.upgradeMany!([row('pfetch')], infoFor('yay'), harness('accept').rt);
    expect(accepting[0]!.args).toContain('--noconfirm');
    expect(accepting[0]!.answer).toBeUndefined();
  });

  it('needs a password dialog, as every install step goes through pkexec', async () => {
    polkit.available = false;
    const calls = stub(commandResult());
    await expect(aurProvider.upgradeMany!([row('pfetch')], infoFor('paru'), harness().rt)).rejects.toThrow(PKEXEC_UNAVAILABLE);
    expect(calls).toHaveLength(0);
  });

  for (const helper of ['paru', 'yay'] as const) {
    it(`${helper}, refuse: a declined repository key fails the run, naming the key and how to accept it`, async () => {
      const result = transcript(`aur-${helper}-refuse-pacman-key.txt`, 1);
      stub(result);
      const { rt, logged } = harness('refuse');
      const outcome = await aurProvider.upgradeMany!([row('cowsay-cthulhu')], infoFor(helper), rt);

      expect(outcome.failureDetail).toContain(PACKAGER_KEY);
      expect(outcome.failureDetail).toContain('T.J. Townsend <blakkheim@archlinux.org>');
      // yay resolves a bare name against the repositories, so its command names the AUR package itself.
      const command = helper === 'yay' ? 'yay -S aur/cowsay-cthulhu' : 'paru -S --aur cowsay-cthulhu';
      expect(outcome.failureDetail).toContain(`Accept it once in a terminal with: ${command}`);
      expect(outcome.failureDetail).not.toMatch(/-S cowsay-cthulhu/);
      expect(outcome.keysAccepted).toBeUndefined();
      expect(logged.some((line) => line.text.startsWith('Accepted'))).toBe(false);
      expect(__test.classify('aur', outcome)).toMatchObject({ status: 'failed', retryable: false });
    });

    it(`${helper}, refuse: a source key not in the user's keyring fails the run, naming the package and key`, async () => {
      stub(transcript(`aur-${helper}-refuse-source-key.txt`, 1));
      const outcome = await aurProvider.upgradeMany!([row('neofetch')], infoFor(helper), harness('refuse').rt);
      expect(outcome.failureDetail).toContain(`neofetch's sources are signed with key ${SOURCE_KEY}`);
      expect(outcome.keysAccepted).toBeUndefined();
    });

    it(`${helper}, accept: both keys are logged at warn level and counted`, async () => {
      stub(transcript(`aur-${helper}-accept.txt`, 0));
      const { rt, logged } = harness('accept');
      const outcome = await aurProvider.upgradeMany!([row('cowsay-cthulhu'), row('neofetch')], infoFor(helper), rt);
      const accepted = logged.filter((line) => line.level === 'warn' && line.text.startsWith('Accepted')).map((line) => line.text);
      expect(accepted).toHaveLength(2);
      // Id and user always; the repository for a pacman key, the full fingerprint and package for a source key.
      const pacmanLine = accepted.find((text) => text.includes(PACKAGER_KEY))!;
      expect(pacmanLine).toContain('T.J. Townsend <blakkheim@archlinux.org>');
      expect(pacmanLine).toContain('repository extra');
      const sourceLine = accepted.find((text) => text.includes(SOURCE_KEY))!;
      expect(sourceLine).toContain(`fingerprint ${SOURCE_FINGERPRINT}`);
      expect(sourceLine).toContain('AUR package neofetch');
      expect(outcome.keysAccepted).toBe(2);
      expect(outcome.failureDetail).toBeUndefined();
      expect(__test.classify('aur', outcome).status).toBe('success');
    });
  }

  it('reads the captured transcripts: keys declined, missing, or imported', () => {
    for (const helper of ['paru', 'yay'] as const) {
      expect(parseAurPacmanKeys(readFixture(`aur-${helper}-refuse-pacman-key.txt`), 'refuse')).toMatchObject([
        { id: PACKAGER_KEY, answer: 'no', imported: false },
      ]);
      expect(parseAurMissingSourceKeys(readFixture(`aur-${helper}-refuse-source-key.txt`))).toEqual([
        { id: SOURCE_KEY, fingerprint: null, user: '', pkg: 'neofetch' },
      ]);
      expect(parseAurImportedSourceKeys(readFixture(`aur-${helper}-refuse-source-key.txt`))).toEqual([]);
      const accept = readFixture(`aur-${helper}-accept.txt`);
      expect(parseAurPacmanKeys(accept, 'accept')).toMatchObject([{ id: PACKAGER_KEY, imported: true }]);
      expect(parseAurImportedSourceKeys(accept)).toEqual([
        { id: SOURCE_KEY, fingerprint: SOURCE_FINGERPRINT, user: 'Dylan Araps <dylan.araps@gmail.com>', pkg: helper === 'paru' ? 'neofetch-7.1.0-2' : 'neofetch' },
      ]);
      expect(parseAurPacmanKeys(accept, 'accept')).toMatchObject([{ id: PACKAGER_KEY, repos: ['extra'] }]);
    }
  });
});

describe('AUR in the session', () => {
  it('counts AUR among the managers that can change app launchers', () => {
    expect(__test.touchesShortcuts([row('pfetch')])).toBe(true);
  });
});
