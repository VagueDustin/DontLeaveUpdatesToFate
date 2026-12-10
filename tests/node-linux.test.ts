/**
 * node-linux.test.ts: npm, cargo and rustup on Linux leave what the distro owns alone.
 *
 * `npm-outdated-linux-fedora.json` is `npm outdated -g --json` from the development machine (Fedora 45,
 * where the distro's npm and corepack live under /usr/lib/node_modules), stdin closed.
 *
 * No real manager runs here: runCommand is replaced, the platform is the stubbed Linux one with a stubbed
 * polkit, and the system manager is stubbed. Writability is real: a temp folder, and one with its write
 * bit removed.
 */

import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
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
  return {
    ...real,
    platform: {
      ...real.platform,
      id: 'linux',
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

vi.mock('../src/main/platform/distro.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/platform/distro.js')>();
  return { ...real, systemManager: () => managerMock() };
});

import { npmProvider } from '../src/main/providers/node.js';
import { cargoProvider, rustupProvider } from '../src/main/providers/rust.js';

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

const rt: ProviderRuntime = {
  signal: new AbortController().signal,
  timeoutMs: 1000,
  emit: () => undefined,
  emitStream: () => undefined,
  options: { includeSelfUpdatingApps: false, signingKeys: 'refuse' },
};

function infoFor(id: 'npm' | 'cargo' | 'rustup', binary: string): ProviderInfo {
  return {
    id,
    label: id,
    command: id,
    kind: 'language',
    blurb: '',
    available: true,
    binary,
    version: '1',
    unavailable: null,
    unavailableDetail: null,
    needsElevation: false,
    environments: [],
  };
}

const item = (id: string): UpdateItem => ({
  key: `npm:-:${id}`,
  provider: 'npm',
  environment: null,
  id,
  name: id,
  currentVersion: '1.0.0',
  availableVersion: '2.0.0',
  source: 'global',
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
});

describe('npm scan', () => {
  beforeEach(() => {
    runCommandMock.mockReset();
  });

  it('holds packages under /usr/lib/node_modules as Managed by dnf', async () => {
    managerMock.mockResolvedValue('dnf');
    const outdated = readFixture('npm-outdated-linux-fedora.json');
    runCommandMock.mockImplementation(async (o: RunOptions) =>
      o.args[0] === 'outdated'
        ? commandResult({ code: 1, stdout: outdated, lines: outdated.split('\n') })
        : commandResult({ stdout: '/usr/lib/node_modules\n' }),
    );
    const items = await npmProvider.scan(infoFor('npm', '/usr/bin/npm'), rt);
    expect(items.map((i) => i.id).sort()).toEqual(['corepack', 'npm']);
    for (const row of items) expect(row).toMatchObject({ pinned: true, source: 'Managed by dnf' });
  });

  it('says pacman on Arch, and leaves a package in the user’s own prefix offered', async () => {
    managerMock.mockResolvedValue('pacman');
    const outdated = JSON.stringify({
      typescript: { current: '5.0.0', wanted: '5.9.0', latest: '5.9.0', location: '/home/dev/.nvm/versions/node/v22/lib/node_modules/typescript' },
      npm: { current: '10.0.0', wanted: '11.0.0', latest: '11.0.0', location: '/usr/lib/node_modules/npm' },
    });
    runCommandMock.mockImplementation(async (o: RunOptions) =>
      o.args[0] === 'outdated' ? commandResult({ code: 1, stdout: outdated, lines: [outdated] }) : commandResult({ stdout: '/x\n' }),
    );
    const items = await npmProvider.scan(infoFor('npm', '/usr/bin/npm'), rt);
    expect(items.find((i) => i.id === 'npm')).toMatchObject({ pinned: true, source: 'Managed by pacman' });
    expect(items.find((i) => i.id === 'typescript')).toMatchObject({ pinned: false, source: 'global' });
  });
});

describe.skipIf(process.platform === 'win32' || (process.getuid?.() ?? 1) === 0)('npm upgrade', () => {
  let dir: string;
  const NPM = '/opt/node/bin/npm';
  const calls: RunOptions[] = [];

  /** `npm root -g` and `npm prefix -g` answer from `prefix`; everything else succeeds. */
  function stub(prefix: string): void {
    runCommandMock.mockImplementation(async (o: RunOptions) => {
      calls.push(o);
      if (o.args[0] === 'root') return commandResult({ stdout: `${prefix}/lib/node_modules\n` });
      if (o.args[0] === 'prefix') return commandResult({ stdout: `${prefix}\n` });
      return commandResult();
    });
  }

  beforeEach(async () => {
    calls.length = 0;
    runCommandMock.mockReset();
    dir = await mkdtemp(join(tmpdir(), 'dlutf-npm-'));
  });
  afterEach(async () => {
    await chmod(join(dir, 'locked'), 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it('leaves the command unchanged when the prefix is writable', async () => {
    await mkdir(join(dir, 'lib', 'node_modules'), { recursive: true });
    stub(dir);
    const result = await npmProvider.upgrade(item('typescript'), infoFor('npm', NPM), rt);
    const install = calls.find((c) => c.args.includes('install'))!;
    expect(install.file).toBe(NPM);
    expect(install.args).toEqual(['install', '--global', 'typescript@latest']);
    expect(install.uninterruptible).toBeUndefined();
    expect(result.viaPkexec).toBeUndefined();
  });

  it('treats a prefix whose modules folder does not exist yet as writable when its parent is', async () => {
    await mkdir(join(dir, 'lib'), { recursive: true });
    stub(dir);
    await npmProvider.upgrade(item('typescript'), infoFor('npm', NPM), rt);
    expect(calls.find((c) => c.args.includes('install'))!.file).toBe(NPM);
  });

  it('goes through pkexec, uninterruptible, with the absolute npm and the prefix, when the prefix is not writable', async () => {
    const locked = join(dir, 'locked');
    await mkdir(join(locked, 'lib', 'node_modules'), { recursive: true });
    await chmod(join(locked, 'lib', 'node_modules'), 0o555);
    stub(locked);
    const result = await npmProvider.upgrade(item('typescript'), infoFor('npm', NPM), rt);
    const install = calls.find((c) => c.file === '/usr/bin/pkexec')!;
    expect(install.file).toBe('/usr/bin/pkexec');
    expect(install.args).toEqual([NPM, 'install', '--global', '--prefix', locked, 'typescript@latest']);
    expect(install.uninterruptible).toBe(true);
    expect(result.viaPkexec).toBe(true);
    await chmod(join(locked, 'lib', 'node_modules'), 0o755);
  });
});

describe('cargo and rustup', () => {
  /** Verbatim `rustup check` (captured on the Windows build machine; the format is the same everywhere). */
  const RUSTUP_CHECK = readFixture('rustup-check.txt').trimEnd();

  beforeEach(() => {
    runCommandMock.mockReset();
    managerMock.mockResolvedValue('dnf');
  });

  it('holds a rustup that lives under /usr as Managed by dnf', async () => {
    runCommandMock.mockResolvedValue(commandResult({ stdout: RUSTUP_CHECK, lines: RUSTUP_CHECK.split('\n') }));
    const items = await rustupProvider.scan(infoFor('rustup', '/usr/bin/rustup'), rt);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ pinned: true, source: 'Managed by dnf' });
  });

  it('offers a rustup in ~/.cargo/bin as before', async () => {
    runCommandMock.mockResolvedValue(commandResult({ stdout: RUSTUP_CHECK, lines: RUSTUP_CHECK.split('\n') }));
    const items = await rustupProvider.scan(infoFor('rustup', '/home/dev/.cargo/bin/rustup'), rt);
    expect(items[0]).toMatchObject({ pinned: false, source: 'toolchain' });
  });

  it('holds what a cargo under /usr reports, and offers what a cargo of the user’s own reports', async () => {
    // No cargo-update on the development machine to capture: the table is written to match its columns.
    const table = [
      'Package   Installed  Latest   Needs update',
      'ripgrep   v14.0.0    v14.1.0  Yes',
    ];
    runCommandMock.mockResolvedValue(commandResult({ stdout: table.join('\n'), lines: table }));
    const distro = await cargoProvider.scan(infoFor('cargo', '/usr/bin/cargo'), rt);
    expect(distro[0]).toMatchObject({ id: 'ripgrep', pinned: true, source: 'Managed by dnf' });
    const own = await cargoProvider.scan(infoFor('cargo', '/home/dev/.cargo/bin/cargo'), rt);
    expect(own[0]).toMatchObject({ id: 'ripgrep', pinned: false, source: 'crates.io' });
  });

  it('says pacman when pacman owns /usr', async () => {
    managerMock.mockResolvedValue('pacman');
    runCommandMock.mockResolvedValue(commandResult({ stdout: RUSTUP_CHECK, lines: RUSTUP_CHECK.split('\n') }));
    const items = await rustupProvider.scan(infoFor('rustup', '/usr/bin/rustup'), rt);
    expect(items[0]!.source).toBe('Managed by pacman');
  });
});
