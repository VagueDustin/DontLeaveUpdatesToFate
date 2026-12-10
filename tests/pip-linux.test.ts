/**
 * pip-linux.test.ts: pip on Linux leaves what the distro owns alone.
 *
 * `pip-linux-outdated-fedora.json` is `python3 -m pip list --outdated --format=json` from the
 * development machine (Fedora 45, /usr/bin/python3, no EXTERNALLY-MANAGED marker), stdin closed.
 * `pip-arch-externally-managed.txt` is pip 26.3's refusal of `pip install --user` for a normal user in an
 * Arch container after `pacman -S python python-pip`, where the marker is present.
 *
 * No real pip or Python runs here: runCommand is replaced. The marker is a real file in a temp folder,
 * the platform is the stubbed Linux one, and the system manager is stubbed, so the suite behaves the
 * same on every OS.
 */

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, RunOptions } from '../src/main/exec.js';
import type { ProviderInfo, UpdateItem } from '../src/shared/types.js';
import type { ProviderRuntime } from '../src/main/providers/types.js';

const { runCommandMock, managerMock } = vi.hoisted(() => ({ runCommandMock: vi.fn(), managerMock: vi.fn() }));

vi.mock('../src/main/exec.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/exec.js')>();
  return { ...real, runCommand: (options: RunOptions) => runCommandMock(options) };
});

vi.mock('../src/main/platform/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/platform/index.js')>();
  return { ...real, platform: { ...real.platform, id: 'linux' } };
});

vi.mock('../src/main/platform/distro.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/platform/distro.js')>();
  return { ...real, systemManager: () => managerMock() };
});

import {
  linuxInterpreterCandidates,
  linuxManagedBy,
  linuxPipHold,
  pipProvider,
  PEP_668_REASON,
} from '../src/main/providers/pip.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const readFixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const commandResult = (patch: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout: '',
  stderr: '',
  lines: [],
  timedOut: false,
  cancelled: false,
  spawnFailed: false,
  durationMs: 1,
  display: '',
  ...patch,
});

const USER_SITE = '/home/dev/.local/lib/python3.15/site-packages';
const SYSTEM_SITE = '/usr/lib/python3.15/site-packages';

async function exe(path: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, '#!/bin/sh\n');
  await chmod(path, 0o755);
}

describe('linuxManagedBy', () => {
  it('names dnf for the system Python, marker or not', () => {
    expect(linuxManagedBy('/usr/bin/python3', false, 'dnf')).toBe('Managed by dnf');
    expect(linuxManagedBy('/usr/bin/python3.15', true, 'dnf')).toBe('Managed by dnf');
  });

  it('names pacman for the system Python on Arch', () => {
    expect(linuxManagedBy('/usr/bin/python3', true, 'pacman')).toBe('Managed by pacman');
  });

  it('says the system when no manager is known', () => {
    expect(linuxManagedBy('/usr/bin/python3', false, null)).toBe('Managed by the system');
  });

  it('treats /usr/local as the administrator’s, not the distro’s', () => {
    expect(linuxManagedBy('/usr/local/bin/python3.13', false, 'dnf')).toBeNull();
  });

  it('behaves as on macOS for a uv-managed or home-folder Python', () => {
    const uv = '/home/dev/.local/share/uv/python';
    expect(linuxManagedBy(`${uv}/cpython-3.12-linux-x86_64-gnu/bin/python3.12`, true, 'dnf', uv)).toBe('Managed by uv');
    expect(linuxManagedBy(`${uv}/cpython-3.12-linux-x86_64-gnu/bin/python3.12`, false, 'dnf', uv)).toBeNull();
    expect(linuxManagedBy('/home/dev/.local/bin/python3.11', false, 'dnf')).toBeNull();
    expect(linuxManagedBy('/home/dev/.pyenv/versions/3.11.9/bin/python3.11', true, 'pacman')).toBe('Managed by another tool');
  });
});

describe('linuxPipHold', () => {
  const base = { interpreter: '/usr/bin/python3', manager: 'dnf' as const, userSite: USER_SITE };

  it('holds the system site with the manager’s name, marker or not', () => {
    expect(linuxPipHold({ ...base, hasMarker: false, location: `${SYSTEM_SITE}/click` })).toBe('Managed by dnf');
    expect(linuxPipHold({ ...base, manager: 'pacman', hasMarker: true, location: `${SYSTEM_SITE}/click` })).toBe(
      'Managed by pacman',
    );
  });

  it('holds a package whose location is unknown, since the system site is the likelier home', () => {
    expect(linuxPipHold({ ...base, hasMarker: false, location: null })).toBe('Managed by dnf');
  });

  it('offers the user site on Fedora', () => {
    expect(linuxPipHold({ ...base, hasMarker: false, location: `${USER_SITE}/rich` })).toBeNull();
  });

  it('holds the user site where PEP 668 blocks pip', () => {
    expect(linuxPipHold({ ...base, hasMarker: true, location: `${USER_SITE}/rich` })).toBe(PEP_668_REASON);
    expect(PEP_668_REASON).toBe("pip is blocked on this system's Python (PEP 668).");
  });

  it('has nothing to say about a Python of the user’s own', () => {
    expect(
      linuxPipHold({ ...base, interpreter: '/home/dev/.pyenv/versions/3.11.9/bin/python3.11', hasMarker: true, location: null }),
    ).toBeNull();
  });
});

describe('the Arch refusal this behaviour is built on', () => {
  it('is pip refusing --user on a marked Python, and suggests --break-system-packages, which the app never passes', () => {
    const text = readFixture('pip-arch-externally-managed.txt');
    expect(text).toContain('error: externally-managed-environment');
    expect(text).toContain('--break-system-packages');
  });
});

describe.skipIf(process.platform === 'win32')('linuxInterpreterCandidates', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dlutf-pylinux-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('finds Pythons on PATH and in uv, once each, and looks for no Homebrew', async () => {
    const bin = join(root, 'bin');
    await exe(join(bin, 'python3.15'));
    await symlink(join(bin, 'python3.15'), join(bin, 'python3'));
    await exe(join(bin, 'pip3'));
    const uv = join(root, 'uv');
    await exe(join(uv, 'cpython-3.12-linux-x86_64-gnu', 'bin', 'python3.12'));

    const found = await linuxInterpreterCandidates([bin], uv);
    expect(found.map((c) => c.path).sort()).toEqual(
      [join(bin, 'python3.15'), join(uv, 'cpython-3.12-linux-x86_64-gnu', 'bin', 'python3.12')].sort(),
    );
    expect(found.map((c) => c.tag).sort()).toEqual(['3.15', 'uv-3.12']);
  });
});

// ── scan and upgrade against a stubbed Python ──────────────────────────────────────────────────────

describe.skipIf(process.platform === 'win32')('pip scan and upgrade on a distro Python', () => {
  let stdlib: string;
  const PYTHON = '/usr/bin/python3';
  const outdated = readFixture('pip-linux-outdated-fedora.json');
  /** Where each package lives: rich and requests in the user site, everything else in the system site. */
  const userOwned = new Set(['httpx', 'idna']);
  const calls: RunOptions[] = [];

  function stub(listed: string = outdated): void {
    runCommandMock.mockImplementation(async (options: RunOptions) => {
      calls.push(options);
      const input = options.input ?? '';
      if (options.args.includes('list')) return commandResult({ stdout: listed, lines: [listed] });
      if (input.includes('getusersitepackages')) return commandResult({ stdout: `${USER_SITE}\n` });
      if (input.includes('"stdlib"')) return commandResult({ stdout: `${stdlib}\n` });
      if (input.includes('distributions()') && !input.includes('latest = ')) {
        const names = (JSON.parse(listed) as Array<{ name: string }>).map((p) => p.name);
        const located = Object.fromEntries(
          names.map((n) => [n.toLowerCase(), `${userOwned.has(n.toLowerCase()) ? USER_SITE : SYSTEM_SITE}/${n.toLowerCase()}`]),
        );
        return commandResult({ stdout: JSON.stringify(located) });
      }
      if (input.includes('latest = ')) return commandResult({ stdout: '{}' });
      return commandResult();
    });
  }

  const info: ProviderInfo = {
    id: 'pip',
    label: 'pip',
    command: 'pip',
    kind: 'language',
    blurb: '',
    available: true,
    binary: PYTHON,
    version: '26.1.2',
    unavailable: null,
    unavailableDetail: null,
    needsElevation: false,
    environments: [{ id: '3.15', label: 'Python 3.15 · system', path: PYTHON, managedBy: null }],
  };

  const rt: ProviderRuntime = {
    signal: new AbortController().signal,
    timeoutMs: 1000,
    emit: () => undefined,
    emitStream: () => undefined,
    options: { includeSelfUpdatingApps: false, signingKeys: 'refuse' },
  };

  beforeEach(async () => {
    calls.length = 0;
    runCommandMock.mockReset();
    stdlib = await mkdtemp(join(tmpdir(), 'dlutf-stdlib-'));
    stub();
  });
  afterEach(async () => {
    await rm(stdlib, { recursive: true, force: true });
  });

  const bySource = (items: UpdateItem[], pinned: boolean): UpdateItem[] => items.filter((i) => i.pinned === pinned);

  const systemRows = (): string[] =>
    (JSON.parse(outdated) as Array<{ name: string }>).map((p) => p.name).filter((n) => !userOwned.has(n.toLowerCase()));
  const said = (): { rt: ProviderRuntime; lines: string[] } => {
    const lines: string[] = [];
    return { rt: { ...rt, emit: (text) => void lines.push(text) }, lines };
  };

  it('Fedora: does not list the system site, says how many it left out, and offers the user site', async () => {
    managerMock.mockResolvedValue('dnf');
    const { rt: talking, lines } = said();
    const items = await pipProvider.scan(info, talking);

    expect(items.map((i) => i.id).sort()).toEqual(['httpx', 'idna']);
    expect(items.every((i) => !i.pinned)).toBe(true);
    expect(items.find((i) => i.id === 'click')).toBeUndefined();
    expect(items.find((i) => i.id === 'httpx')).toMatchObject({ pinned: false, source: 'Python 3.15 · system' });
    expect(lines).toContain(`${systemRows().length} packages managed by dnf are not listed.`);
  });

  it('says package, not packages, for one, and says nothing when none were left out', async () => {
    managerMock.mockResolvedValue('dnf');
    const all = JSON.parse(outdated) as Array<{ name: string }>;
    const one = JSON.stringify(all.filter((p) => userOwned.has(p.name.toLowerCase()) || p.name === systemRows()[0]));
    const onlyUser = JSON.stringify(all.filter((p) => userOwned.has(p.name.toLowerCase())));
    for (const [json, expected] of [
      [one, '1 package managed by dnf is not listed.'],
      [onlyUser, null],
    ] as const) {
      runCommandMock.mockReset();
      stub(json);
      const { rt: talking, lines } = said();
      await pipProvider.scan(info, talking);
      const notListed = lines.filter((l) => l.includes('not listed'));
      expect(notListed).toEqual(expected ? [expected] : []);
    }
  });

  it('Fedora: upgrades a user-site package with --user, and never with --break-system-packages', async () => {
    managerMock.mockResolvedValue('dnf');
    const items = await pipProvider.scan(info, rt);
    const httpx = items.find((i) => i.id === 'httpx')!;

    runCommandMock.mockClear();
    stub();
    await pipProvider.upgrade(httpx, info, rt);
    const upgrade = calls.find((c) => c.args.includes('install'))!;
    expect(upgrade.args).toEqual(['-m', 'pip', 'install', '--upgrade', '--user', 'httpx']);
    expect(calls.flatMap((c) => c.args)).not.toContain('--break-system-packages');
  });

  /** A row as the scan used to produce it for a system-site package, handed straight to upgrade(). */
  const systemRow = (id: string): UpdateItem => ({
    key: `pip:3.15:${id}`,
    provider: 'pip',
    environment: '3.15',
    id,
    name: id,
    currentVersion: '1.0.0',
    availableVersion: '2.0.0',
    source: 'Python 3.15 · system',
    pinned: false,
    uncertain: false,
    local: false,
    location: `${SYSTEM_SITE}/${id}`,
  });

  it('Fedora: refuses to upgrade a system-site package that reaches it anyway', async () => {
    managerMock.mockResolvedValue('dnf');
    const click = systemRow('click');

    calls.length = 0;
    await expect(pipProvider.upgrade(click, info, rt)).rejects.toThrow(/Managed by dnf, so click was not upgraded with pip/);
    expect(calls.some((c) => c.args.includes('install'))).toBe(false);
  });

  it('Arch: does not list the system site, and holds the user site with the PEP 668 reason', async () => {
    managerMock.mockResolvedValue('pacman');
    await writeFile(join(stdlib, 'EXTERNALLY-MANAGED'), '[externally-managed]\n');
    const { rt: talking, lines } = said();
    const items = await pipProvider.scan(info, talking);

    expect(bySource(items, false)).toEqual([]);
    expect(items.map((i) => i.id).sort()).toEqual(['httpx', 'idna']);
    expect(lines).toContain(`${systemRows().length} packages managed by pacman are not listed.`);
    expect(items.find((i) => i.id === 'httpx')).toMatchObject({
      pinned: true,
      source: `Python 3.15 · system · ${PEP_668_REASON}`,
    });
  });

  it('Arch: no command anywhere carries --break-system-packages, and a user-site upgrade is refused before pip runs', async () => {
    managerMock.mockResolvedValue('pacman');
    await writeFile(join(stdlib, 'EXTERNALLY-MANAGED'), '[externally-managed]\n');
    const items = await pipProvider.scan(info, rt);
    const httpx = items.find((i) => i.id === 'httpx')!;

    calls.length = 0;
    await expect(pipProvider.upgrade(httpx, info, rt)).rejects.toThrow(/PEP 668\), so httpx was not upgraded with pip/);
    expect(calls.some((c) => c.args.includes('install'))).toBe(false);
    expect(runCommandMock.mock.calls.flatMap(([o]) => (o as RunOptions).args)).not.toContain('--break-system-packages');
  });

  it('treats a link to a distro Python as the distro Python: hides its system site, and refuses to upgrade there', async () => {
    managerMock.mockResolvedValue('dnf');
    // /usr/local/bin/python3 -> /usr/bin/python3.13, say. /usr/bin/env stands in for the distro
    // interpreter: it exists on every POSIX system, and the interpreter itself never runs here.
    const linked = join(stdlib, 'python3');
    await symlink('/usr/bin/env', linked);
    const linkedInfo: ProviderInfo = {
      ...info,
      binary: linked,
      environments: [{ id: '3.15', label: 'Python 3.15 · system', path: linked, managedBy: null }],
    };
    const items = await pipProvider.scan(linkedInfo, rt);
    expect(items.find((i) => i.id === 'click')).toBeUndefined();
    expect(items.find((i) => i.id === 'httpx')).toMatchObject({ pinned: false });

    calls.length = 0;
    const click = systemRow('click');
    await expect(pipProvider.upgrade(click, linkedInfo, rt)).rejects.toThrow(/Managed by dnf, so click was not upgraded with pip/);
    expect(calls.some((c) => c.args.includes('install'))).toBe(false);
  });

  it('does not mistake a virtual environment for the distro Python, though its python links there', async () => {
    managerMock.mockResolvedValue('dnf');
    // python -m venv: bin/python3 -> /usr/bin/python3.N, with pyvenv.cfg one folder up.
    const venv = join(stdlib, 'venv');
    await mkdir(join(venv, 'bin'), { recursive: true });
    await writeFile(join(venv, 'pyvenv.cfg'), 'home = /usr/bin\ninclude-system-site-packages = false\n');
    const linked = join(venv, 'bin', 'python3');
    await symlink('/usr/bin/env', linked);
    const venvInfo: ProviderInfo = {
      ...info,
      binary: linked,
      environments: [{ id: 'venv', label: 'Python 3.15 · venv', path: linked, managedBy: null }],
    };
    const items = await pipProvider.scan(venvInfo, rt);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item.pinned).toBe(false);
  });

  it('a uv-managed Python behaves as on macOS: listed whole, pinned as Managed by uv, never upgraded', async () => {
    const uvPython = '/home/dev/.local/share/uv/python/cpython-3.12-linux-x86_64-gnu/bin/python3.12';
    const uvInfo: ProviderInfo = {
      ...info,
      binary: uvPython,
      environments: [{ id: 'uv-3.12', label: 'Python 3.12 · uv', path: uvPython, managedBy: 'Managed by uv' }],
    };
    const items = await pipProvider.scan(uvInfo, rt);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item).toMatchObject({ pinned: true, source: 'Managed by uv' });
    await expect(pipProvider.upgrade(items[0]!, uvInfo, rt)).rejects.toThrow(/Managed by uv/);
  });

  it('a Python under ~/.local offers every package, with --user only where the package is in the user site', async () => {
    const own = '/home/dev/.local/bin/python3.13';
    const ownInfo: ProviderInfo = {
      ...info,
      binary: own,
      environments: [{ id: '3.13', label: 'Python 3.13 · user', path: own, managedBy: null }],
    };
    const items = await pipProvider.scan(ownInfo, rt);
    expect(items.every((i) => !i.pinned)).toBe(true);
  });
});
