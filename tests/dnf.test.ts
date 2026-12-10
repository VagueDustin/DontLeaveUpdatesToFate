/**
 * dnf.test.ts: the dnf5 provider on Fedora, against output captured from dnf5 5.4.9 with LC_ALL=C.
 *
 * Fixtures: `dnf5-check-upgrade-keys.txt`, `dnf5-repo-info.txt`, `dnf5-version.txt` and
 * `dnf5-needs-restarting-none.txt` come from the development machine, as the user with stdin closed.
 * The rest come from a registry.fedoraproject.org/fedora:45 container, as root, after downgrading a few
 * packages to the release repository (two of them in both x86_64 and i686) and removing the Fedora
 * key from the rpm keyring: `dnf5-check-upgrade.txt`, `dnf5-list-installed.txt`, two hand-answered
 * `dnf5 upgrade` transcripts (`-key-declined`: yes to the transaction, no to the key; `-key-accepted`:
 * yes to both), and `dnf5-needs-restarting-reboot.txt` (a container booted with systemd).
 *
 * No real dnf runs here: runCommand is replaced, and pkexec is the stubbed polkit model.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  dnfAnswer,
  dnfProvider,
  parseDnfKeyImports,
  parseDnfUpgrades,
  probeDnf,
  type DnfProbeChecks,
} from '../src/main/providers/dnf.js';
import {
  dnfNeedsReboot,
  parseDnfFailedRepos,
  parseDnfInstalled,
  parseDnfRepoKeys,
} from '../src/main/providers/dnf-parse.js';
import { buildItem, firstVersionLike } from '../src/main/providers/util.js';
import { __test } from '../src/main/session.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const readFixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const FATE_FINGERPRINT = '5E78FD802EB3DDCCAB6F10268B2F82F6B2F71B42';
const FEDORA_FINGERPRINT = '4F50A6114CD5C6976A7F1179655A4B02F577861E';

describe('parseDnfUpgrades', () => {
  const rows = parseDnfUpgrades(readFixture('dnf5-check-upgrade.txt'));

  it('reads every row of the Upgrades table, first and last exactly', () => {
    expect(rows).toHaveLength(17);
    expect(rows[0]).toEqual({ name: 'curl', arch: 'x86_64', available: '8.21.0-12.fc45', repo: 'updates' });
    expect(rows.at(-1)).toEqual({ name: 'pcre2-syntax', arch: 'noarch', available: '10.49-1.fc45', repo: 'updates' });
  });

  it('keeps one row per architecture', () => {
    expect(rows.filter((row) => row.name === 'glibc').map((row) => row.arch)).toEqual(['i686', 'x86_64']);
  });

  it('reads nothing from the header, the repository progress lines or blank lines', () => {
    for (const row of rows) expect(row.name).not.toMatch(/Updating|Repositories|Fedora|Upgrades/);
    expect(parseDnfUpgrades(readFixture('dnf5-check-upgrade-keys.txt'))).toEqual([]);
    expect(parseDnfUpgrades('')).toEqual([]);
  });
});

describe('parseDnfInstalled', () => {
  it('reads the installed version of each package and architecture', () => {
    const rows = parseDnfInstalled(readFixture('dnf5-list-installed.txt'));
    expect(rows).toHaveLength(17);
    expect(rows[0]).toEqual({ name: 'curl', arch: 'x86_64', version: '8.21.0-6.fc45' });
    expect(rows.find((row) => row.name === 'pcre2' && row.arch === 'i686')?.version).toBe('10.47-1.fc45.2');
  });
});

describe('parseDnfKeyImports', () => {
  it('reads the key prompts a scan meets for signed repository metadata', () => {
    const keys = parseDnfKeyImports(readFixture('dnf5-check-upgrade-keys.txt'));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual({
      id: '0xB2F71B42',
      fingerprint: FATE_FINGERPRINT,
      user: 'FATE Package Signing <enterprises@vaguedustin.com>',
      from: 'https://github.com/VagueDustin/FATE/releases/download/repodata/fate-archive-keyring.asc',
    });
    // The second header shares a line with the first, unanswered, prompt.
    expect(keys[1]!.id).toBe('0xB912E0F1');
  });

  it('reads the key prompt inside a transaction', () => {
    expect(parseDnfKeyImports(readFixture('dnf5-upgrade-key-declined.txt'))).toEqual([
      {
        id: '0xF577861E',
        fingerprint: FEDORA_FINGERPRINT,
        user: 'Fedora (45) <fedora-45-primary@fedoraproject.org>',
        from: 'file:///usr/share/pki/rpm-gpg/RPM-GPG-KEY-fedora-45-x86_64',
      },
    ]);
  });

  it('finds nothing in a listing without a prompt', () => {
    expect(parseDnfKeyImports(readFixture('dnf5-check-upgrade.txt'))).toEqual([]);
  });
});

describe('tracing a key to its repositories', () => {
  it('maps each key location to the repositories that use it', () => {
    const byKey = parseDnfRepoKeys(readFixture('dnf5-repo-info.txt'));
    expect(byKey.get('https://github.com/VagueDustin/FATE/releases/download/repodata/fate-archive-keyring.asc')).toEqual(['fate']);
    expect(byKey.get('file:///usr/share/pki/rpm-gpg/RPM-GPG-KEY-fedora-45-x86_64')).toEqual([
      'fedora',
      'fedora-cisco-openh264',
      'updates',
    ]);
  });

  it('reads the repository a failed signature check names', () => {
    expect(parseDnfFailedRepos(readFixture('dnf5-upgrade-key-declined.txt'))).toEqual(['updates']);
    expect(parseDnfFailedRepos(readFixture('dnf5-upgrade-key-accepted.txt'))).toEqual([]);
  });
});

describe('dnfNeedsReboot', () => {
  it('reads both answers', () => {
    expect(dnfNeedsReboot(1, readFixture('dnf5-needs-restarting-reboot.txt'))).toBe(true);
    expect(dnfNeedsReboot(0, readFixture('dnf5-needs-restarting-none.txt'))).toBe(false);
  });

  it('treats an unknown command or an error as no answer', () => {
    expect(dnfNeedsReboot(2, 'Unknown argument "needs-restarting" for command "dnf5".')).toBe(false);
    expect(dnfNeedsReboot(null, '')).toBe(false);
  });
});

/**
 * Feed a captured transcript through an answerer the way runCommand does: each `Is this ok [y/N]: `
 * is a tail, `recent` is the last 20 complete lines, and the answered prompt is recorded as a line.
 */
function replay(text: string, answer: (tail: string, recent: string[]) => string | null): string[] {
  const replies: string[] = [];
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    let rest = raw;
    let at: number;
    while ((at = rest.indexOf('Is this ok [y/N]: ')) !== -1) {
      const before = rest.slice(0, at);
      if (before.trim()) lines.push(before);
      const reply = answer('Is this ok [y/N]:', lines.slice(-20)) ?? '(none)';
      replies.push(reply);
      lines.push(`Is this ok [y/N]: ${reply.trim()}`);
      rest = rest.slice(at + 'Is this ok [y/N]: '.length);
    }
    if (rest.trim()) lines.push(rest);
  }
  return replies;
}

describe('dnfAnswer', () => {
  const keyLines = [
    'Running transaction',
    'Importing OpenPGP key 0xF577861E:',
    ' UserID     : "Fedora (45) <fedora-45-primary@fedoraproject.org>"',
    ` Fingerprint: ${FEDORA_FINGERPRINT}`,
    ' From       : file:///usr/share/pki/rpm-gpg/RPM-GPG-KEY-fedora-45-x86_64',
  ];
  const summaryLines = [
    'Transaction Summary:',
    ' Upgrading:         17 packages',
    ' Replacing:         17 packages',
    'Total size of inbound packages is 11 MiB. Need to download 11 MiB.',
    'After this operation, 141 KiB extra will be used (install 36 MiB, remove 36 MiB).',
  ];

  it('refuse: says no to a key and yes to the transaction', () => {
    expect(dnfAnswer('refuse')('Is this ok [y/N]: ', keyLines)).toBe('n\n');
    expect(dnfAnswer('refuse')('Is this ok [y/N]: ', summaryLines)).toBe('y\n');
  });

  it('accept: says yes to both', () => {
    expect(dnfAnswer('accept')('Is this ok [y/N]: ', keyLines)).toBe('y\n');
    expect(dnfAnswer('accept')('Is this ok [y/N]: ', summaryLines)).toBe('y\n');
  });

  it('says no to any question it does not recognise, in both modes (Review Focus 1)', () => {
    for (const mode of ['refuse', 'accept'] as const) {
      expect(dnfAnswer(mode)('Remove the protected package anyway? [y/N]: ', ['Problem: something'])).toBe('n\n');
      expect(dnfAnswer(mode)('Ist das in Ordnung? [j/N]: ', summaryLines)).toBe('n\n');
      expect(dnfAnswer(mode)('Is this ok [y/N]: ', ['Something else entirely'])).toBe('n\n');
    }
  });

  it('accept: says no to a key question that is not an import, such as removing an expired key', () => {
    const expired = ['The following OpenPGP key 0xF577861E has expired:', ` Fingerprint: ${FEDORA_FINGERPRINT}`];
    expect(dnfAnswer('accept')('Is this ok [y/N]:', expired)).toBe('n\n');
  });

  it('writes nothing for output that is not a question', () => {
    const answer = dnfAnswer('refuse');
    expect(answer('[ 3/17] libcurl-0:8.21.0-12.fc45.x86_64 100% |   1.4 MiB/s | 483.6 KiB |  00m00s', [])).toBeNull();
    expect(answer('Running transaction', [])).toBeNull();
  });

  it('answers the transaction question once, so a later question cannot borrow its summary', () => {
    const answer = dnfAnswer('refuse');
    expect(answer('Is this ok [y/N]:', summaryLines)).toBe('y\n');
    expect(answer('Is this ok [y/N]:', summaryLines)).toBe('n\n');
  });

  it('reads a key question as one even with the transaction summary still in view', () => {
    const recent = [...summaryLines, 'Is this ok [y/N]: y', ...keyLines];
    expect(dnfAnswer('refuse')('Is this ok [y/N]:', recent)).toBe('n\n');
  });

  it('replays the captured transcripts: yes then no when refusing, yes then yes when accepting', () => {
    expect(replay(readFixture('dnf5-upgrade-key-declined.txt'), dnfAnswer('refuse'))).toEqual(['y\n', 'n\n']);
    expect(replay(readFixture('dnf5-upgrade-key-accepted.txt'), dnfAnswer('accept'))).toEqual(['y\n', 'y\n']);
    expect(replay(readFixture('dnf5-upgrade-key-accepted.txt'), dnfAnswer('refuse'))).toEqual(['y\n', 'n\n']);
  });

  it('replays the repository-metadata key prompts too: both declined when refusing', () => {
    expect(replay(readFixture('dnf5-check-upgrade-keys.txt'), dnfAnswer('refuse'))).toEqual(['n\n', 'n\n']);
    expect(replay(readFixture('dnf5-check-upgrade-keys.txt'), dnfAnswer('accept'))).toEqual(['y\n', 'y\n']);
  });
});

describe('probeDnf (Review Focus 4)', () => {
  const healthy: DnfProbeChecks = {
    ostreeBooted: async () => false,
    findDnf5: async () => '/usr/bin/dnf5',
    findDnf4: async () => '/usr/bin/dnf4',
    rpmManages: async () => true,
    version: async () => '5.4.9.0',
  };

  it('is available on a Fedora with dnf5 owned by the rpm database', async () => {
    const probe = await probeDnf(healthy);
    expect(probe).toMatchObject({ available: true, binary: '/usr/bin/dnf5', version: '5.4.9.0', unavailable: null });
  });

  it('is unavailable on an image-based (ostree) system', async () => {
    const probe = await probeDnf({ ...healthy, ostreeBooted: async () => true });
    expect(probe.available).toBe(false);
    expect(probe.unavailable).toBe('incapable');
    expect(probe.unavailableDetail).toMatch(/rpm-ostree|image-based/i);
  });

  it('is unavailable when only dnf 4 is installed', async () => {
    const probe = await probeDnf({ ...healthy, findDnf5: async () => null });
    expect(probe.available).toBe(false);
    expect(probe.unavailable).toBe('incapable');
    expect(probe.unavailableDetail).toMatch(/dnf 4/i);
  });

  it('is unavailable when the rpm database is empty or absent, as with a stray dnf5 on Arch', async () => {
    const probe = await probeDnf({ ...healthy, findDnf4: async () => null, rpmManages: async () => false });
    expect(probe.available).toBe(false);
    expect(probe.unavailable).toBe('incapable');
    expect(probe.unavailableDetail).toMatch(/rpm database/i);
  });

  it('reads the version dnf5 --version prints first', () => {
    expect(firstVersionLike(readFixture('dnf5-version.txt'))).toBe('5.4.9.0');
  });

  it('is missing when there is no dnf at all', async () => {
    const probe = await probeDnf({ ...healthy, findDnf5: async () => null, findDnf4: async () => null });
    expect(probe.unavailable).toBe('missing');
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
  id: 'dnf',
  label: 'DNF',
  command: 'dnf5',
  kind: 'system',
  blurb: '',
  available: true,
  binary: '/usr/bin/dnf5',
  version: '5.4.9.0',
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

/** Route each command to a canned result by its first dnf argument. */
function route(results: Record<string, CommandResult>): RunOptions[] {
  const calls: RunOptions[] = [];
  runCommandMock.mockImplementation(async (options: RunOptions) => {
    calls.push(options);
    const args = options.file === '/usr/bin/pkexec' ? options.args.slice(1) : options.args;
    const key = args[0] === 'list' ? 'list' : args[0] === 'repo' ? 'repo' : args[0]!;
    return results[key] ?? commandResult({ code: 2, stderr: `no stub for ${key}` });
  });
  return calls;
}

describe('dnf scan', () => {
  beforeEach(() => {
    runCommandMock.mockReset();
  });

  it('lists each update with its installed version and repository, keyed name.arch when several arches are installed', async () => {
    const calls = route({
      'check-upgrade': fromFixture('dnf5-check-upgrade.txt', 100),
      list: fromFixture('dnf5-list-installed.txt', 0),
    });
    const { rt } = harness();
    const items = await dnfProvider.scan(info, rt);

    expect(items).toHaveLength(17);
    expect(items[0]).toMatchObject({
      key: 'dnf:-:curl',
      id: 'curl',
      currentVersion: '8.21.0-6.fc45',
      availableVersion: '8.21.0-12.fc45',
      source: 'updates',
    });
    expect(items.map((item) => item.id)).toEqual(
      expect.arrayContaining(['glibc.i686', 'glibc.x86_64', 'pcre2.i686', 'pcre2.x86_64', 'pcre2-syntax', 'libtirpc']),
    );
    expect(items.find((item) => item.id === 'pcre2.i686')?.currentVersion).toBe('10.47-1.fc45.2');

    // Scans run with stdin closed (no answerer, no input) and in the C locale.
    for (const call of calls) {
      expect(call.answer).toBeUndefined();
      expect(call.input).toBeUndefined();
      expect(call.extraEnv?.LC_ALL).toBe('C');
    }
    expect(calls[1]!.args.slice(0, 2)).toEqual(['list', '--installed']);
  });

  it('names the repository and key behind a scan-time key prompt, and imports nothing', async () => {
    route({
      'check-upgrade': fromFixture('dnf5-check-upgrade-keys.txt', 0),
      repo: fromFixture('dnf5-repo-info.txt', 0),
    });
    const { rt, logged } = harness('accept');
    expect(await dnfProvider.scan(info, rt)).toEqual([]);
    const warnings = logged.filter((line) => line.level === 'warn').map((line) => line.text);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('fate');
    expect(warnings[0]).toContain('0xB2F71B42');
    expect(warnings[0]).toContain(FATE_FINGERPRINT);
    expect(warnings[1]).toContain('claude-desktop-unofficial');
  });
});

const dnfItem = (id: string, source = 'updates'): UpdateItem => ({
  key: `dnf:-:${id}`,
  provider: 'dnf',
  environment: null,
  id,
  name: id,
  currentVersion: '1-1',
  availableVersion: '2-1',
  source,
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
});

describe('dnf upgradeMany', () => {
  beforeEach(() => {
    runCommandMock.mockReset();
  });

  it('runs one pkexec dnf5 upgrade for every name, without -y, in the C locale, never interrupted', async () => {
    const calls = route({ upgrade: commandResult(), 'needs-restarting': fromFixture('dnf5-needs-restarting-none.txt', 0) });
    const { rt } = harness();
    const result = await dnfProvider.upgradeMany!([dnfItem('curl'), dnfItem('pcre2.i686')], info, rt);

    const upgrade = calls[0]!;
    expect(upgrade.file).toBe('/usr/bin/pkexec');
    // assumeyes=True in dnf.conf would otherwise accept a signing key before dnfAnswer is asked.
    expect(upgrade.args).toEqual(['/usr/bin/dnf5', 'upgrade', '--setopt=assumeyes=False', 'curl', 'pcre2.i686']);
    expect(upgrade.args).not.toContain('-y');
    expect(upgrade.extraEnv?.LC_ALL).toBe('C');
    expect(upgrade.uninterruptible).toBe(true);
    expect(typeof upgrade.answer).toBe('function');
    expect(result.viaPkexec).toBe(true);
    expect(result.restartPending).toBeFalsy();
  });

  it('answers the transaction with the setting in force', async () => {
    const calls = route({ upgrade: commandResult() });
    await dnfProvider.upgradeMany!([dnfItem('curl')], info, harness('refuse').rt);
    const keyQuestion = ['Importing OpenPGP key 0xF577861E:', ` Fingerprint: ${FEDORA_FINGERPRINT}`];
    expect(calls[0]!.answer!('Is this ok [y/N]:', keyQuestion)).toBe('n\n');
  });

  it('refuse: a declined key fails the batch, naming the key and repository and the terminal command', async () => {
    route({ upgrade: fromFixture('dnf5-upgrade-key-declined.txt', 1) });
    const { rt } = harness('refuse');
    const result = await dnfProvider.upgradeMany!([dnfItem('curl')], info, rt);

    expect(result.failureDetail).toContain('0xF577861E');
    expect(result.failureDetail).toContain(FEDORA_FINGERPRINT);
    expect(result.failureDetail).toContain('updates');
    expect(result.failureDetail).toContain('Accept it once in a terminal with: sudo dnf upgrade');

    const verdict = __test.classify('dnf', result);
    expect(verdict.status).toBe('failed');
    expect(verdict.detail).toContain('Accept it once in a terminal with: sudo dnf upgrade');
    expect(verdict.retryable).toBe(false);
  });

  it('accept: every imported key is logged at warn level with id, fingerprint and repository', async () => {
    route({
      upgrade: fromFixture('dnf5-upgrade-key-accepted.txt', 0),
      repo: fromFixture('dnf5-repo-info.txt', 0),
      'needs-restarting': fromFixture('dnf5-needs-restarting-none.txt', 0),
    });
    const { rt, logged } = harness('accept');
    const result = await dnfProvider.upgradeMany!([dnfItem('curl')], info, rt);

    const warnings = logged.filter((line) => line.level === 'warn').map((line) => line.text);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('0xF577861E');
    expect(warnings[0]).toContain(FEDORA_FINGERPRINT);
    // The key serves three repositories; this transaction's packages came from one of them.
    expect(warnings[0]).toContain('updates');
    expect(warnings[0]).not.toContain('openh264');
    expect(result.keysAccepted).toBe(1);
    expect(__test.classify('dnf', result).status).toBe('success');
  });

  it('accept: a key dnf did not confirm importing is neither logged as accepted nor counted', async () => {
    route({ upgrade: fromFixture('dnf5-upgrade-key-declined.txt', 1) });
    const { rt, logged } = harness('accept');
    const result = await dnfProvider.upgradeMany!([dnfItem('curl')], info, rt);
    expect(logged.some((line) => line.text.startsWith('Accepted'))).toBe(false);
    expect(result.keysAccepted).toBeUndefined();
  });

  it('refuse: an unrelated failure with only repository-metadata keys declined keeps dnf\'s own message', async () => {
    // The captured scan-time key prompts, then a failure that has nothing to do with them.
    const failure = fromFixture('dnf5-check-upgrade-keys.txt', 1);
    const extra = ['Error: Failed to download packages:', '  Curl error (28): Timeout was reached'];
    const result0 = { ...failure, lines: [...failure.lines, ...extra], stdout: `${failure.stdout}${extra.join('\n')}\n` };
    route({ upgrade: result0, repo: fromFixture('dnf5-repo-info.txt', 0) });
    const { rt, logged } = harness('refuse');
    const result = await dnfProvider.upgradeMany!([dnfItem('curl')], info, rt);

    expect(result.failureDetail).toBeUndefined();
    const warnings = logged.filter((line) => line.level === 'warn').map((line) => line.text);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^Declined signing key 0xB2F71B42/);
    const verdict = __test.classify('dnf', result);
    expect(verdict.status).toBe('failed');
    expect(verdict.detail).not.toMatch(/signing key/);
    expect(verdict.retryable).toBe(true);
  });

  it('marks the batch restart-pending when needs-restarting asks for a reboot', async () => {
    route({ upgrade: commandResult(), 'needs-restarting': fromFixture('dnf5-needs-restarting-reboot.txt', 1) });
    const result = await dnfProvider.upgradeMany!([dnfItem('glibc')], info, harness().rt);
    expect(result.restartPending).toBe(true);
    const verdict = __test.classify('dnf', result);
    expect(verdict).toMatchObject({ status: 'success', restartPending: true });
    expect(verdict.detail).toMatch(/restart/i);
  });

  it('skips the restart check quietly when needs-restarting is not available', async () => {
    route({ upgrade: commandResult(), 'needs-restarting': commandResult({ code: 2, stderr: 'Unknown argument' }) });
    const { rt, logged } = harness();
    const result = await dnfProvider.upgradeMany!([dnfItem('glibc')], info, rt);
    expect(result.restartPending).toBeFalsy();
    expect(logged.filter((line) => line.level === 'error' || line.level === 'warn')).toEqual([]);
    expect(__test.classify('dnf', result).status).toBe('success');
  });
});

describe('dnf in the session', () => {
  it('counts dnf among the managers that can change app launchers', () => {
    expect(__test.touchesShortcuts([dnfItem('firefox')])).toBe(true);
  });
});

describe('buildItem trustNewer', () => {
  it('keeps an upgrade the manager vouches for even when the generic comparison disagrees (rpm tilde)', () => {
    const base = { provider: 'dnf' as const, id: 'foo', current: '1.0~rc1-1', available: '1.0-1' };
    expect(buildItem(base)).toBeNull();
    expect(buildItem({ ...base, trustNewer: true })).toMatchObject({ currentVersion: '1.0~rc1-1', uncertain: false });
  });
});
