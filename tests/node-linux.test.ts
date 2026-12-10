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

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertSafeArg, clearResolveCache, type CommandResult, type RunOptions } from '../src/main/exec.js';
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

  it('does not list packages under /usr/lib/node_modules, and says how many it left out', async () => {
    managerMock.mockResolvedValue('dnf');
    const outdated = readFixture('npm-outdated-linux-fedora.json');
    runCommandMock.mockImplementation(async (o: RunOptions) =>
      o.args[0] === 'outdated'
        ? commandResult({ code: 1, stdout: outdated, lines: outdated.split('\n') })
        : commandResult({ stdout: '/usr/lib/node_modules\n' }),
    );
    const lines: string[] = [];
    const items = await npmProvider.scan(infoFor('npm', '/usr/bin/npm'), { ...rt, emit: (text) => void lines.push(text) });
    expect(items).toEqual([]);
    expect(lines).toContain('2 packages managed by dnf are not listed.');
  });

  it('says pacman on Arch, says package for one, and leaves a package in the user’s own prefix offered', async () => {
    managerMock.mockResolvedValue('pacman');
    const outdated = JSON.stringify({
      typescript: { current: '5.0.0', wanted: '5.9.0', latest: '5.9.0', location: '/home/dev/.nvm/versions/node/v22/lib/node_modules/typescript' },
      npm: { current: '10.0.0', wanted: '11.0.0', latest: '11.0.0', location: '/usr/lib/node_modules/npm' },
    });
    runCommandMock.mockImplementation(async (o: RunOptions) =>
      o.args[0] === 'outdated' ? commandResult({ code: 1, stdout: outdated, lines: [outdated] }) : commandResult({ stdout: '/x\n' }),
    );
    const lines: string[] = [];
    const items = await npmProvider.scan(infoFor('npm', '/usr/bin/npm'), { ...rt, emit: (text) => void lines.push(text) });
    expect(items.find((i) => i.id === 'npm')).toBeUndefined();
    expect(lines).toContain('1 package managed by pacman is not listed.');
    expect(items.find((i) => i.id === 'typescript')).toMatchObject({ pinned: false, source: 'global' });
  });

  it('says nothing when no package is left out', async () => {
    managerMock.mockResolvedValue('dnf');
    const outdated = JSON.stringify({
      typescript: { current: '5.0.0', wanted: '5.9.0', latest: '5.9.0', location: '/home/dev/.nvm/versions/node/v22/lib/node_modules/typescript' },
    });
    runCommandMock.mockImplementation(async (o: RunOptions) =>
      o.args[0] === 'outdated' ? commandResult({ code: 1, stdout: outdated, lines: [outdated] }) : commandResult({ stdout: '/x\n' }),
    );
    const lines: string[] = [];
    await npmProvider.scan(infoFor('npm', '/usr/bin/npm'), { ...rt, emit: (text) => void lines.push(text) });
    expect(lines.filter((l) => l.includes('not listed'))).toEqual([]);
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

  const savedPath = process.env.PATH;

  beforeEach(async () => {
    calls.length = 0;
    runCommandMock.mockReset();
    dir = await mkdtemp(join(tmpdir(), 'dlutf-npm-'));
  });
  afterEach(async () => {
    process.env.PATH = savedPath;
    clearResolveCache();
    await chmod(join(dir, 'locked', 'lib', 'node_modules'), 0o755).catch(() => undefined);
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

  /** A locked prefix, and a `node` on PATH in `nodeDir`, as `/usr/bin/env node` would find it. */
  async function lockedPrefixWithNodeIn(nodeDir: string): Promise<string> {
    const locked = join(dir, 'locked');
    await mkdir(join(locked, 'lib', 'node_modules'), { recursive: true });
    await chmod(join(locked, 'lib', 'node_modules'), 0o555);
    await mkdir(nodeDir, { recursive: true });
    await writeFile(join(nodeDir, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    process.env.PATH = nodeDir;
    clearResolveCache();
    stub(locked);
    return locked;
  }

  it('goes through pkexec, uninterruptible, running npm under env with node on PATH, when the prefix is not writable', async () => {
    // pkexec resets PATH, and npm is `#!/usr/bin/env node`: without node's folder on PATH, env exits 127.
    const nodeDir = join(dir, 'node home', 'bin');
    const locked = await lockedPrefixWithNodeIn(nodeDir);
    const result = await npmProvider.upgrade(item('typescript'), infoFor('npm', NPM), rt);
    const install = calls.find((c) => c.file === '/usr/bin/pkexec')!;
    expect(install.args).toEqual([
      '/usr/bin/env',
      `PATH=${nodeDir}:/usr/sbin:/usr/bin:/sbin:/bin`,
      NPM,
      'install',
      '--global',
      '--prefix',
      locked,
      'typescript@latest',
    ]);
    for (const arg of install.args) expect(() => assertSafeArg(arg, 'linux')).not.toThrow();
    expect(install.uninterruptible).toBe(true);
    expect(result.viaPkexec).toBe(true);
  });

  it('falls back to running npm directly, and says so, when node\'s folder cannot be passed safely', async () => {
    const said: string[] = [];
    const nodeDir = join(dir, 'node,odd', 'bin');
    const locked = await lockedPrefixWithNodeIn(nodeDir);
    const result = await npmProvider.upgrade(item('typescript'), infoFor('npm', NPM), { ...rt, emit: (text) => void said.push(text) });
    const install = calls.find((c) => c.file === '/usr/bin/pkexec')!;
    expect(install.args).toEqual([NPM, 'install', '--global', '--prefix', locked, 'typescript@latest']);
    expect(install.uninterruptible).toBe(true);
    expect(result.viaPkexec).toBe(true);
    expect(said.some((line) => /PATH/.test(line) && line.includes(nodeDir))).toBe(true);
  });
});

describe('cargo and rustup', () => {
  /** Verbatim `rustup check` (captured on the Windows build machine; the format is the same everywhere). */
  const RUSTUP_CHECK = readFixture('rustup-check.txt').trimEnd();

  beforeEach(() => {
    runCommandMock.mockReset();
    managerMock.mockResolvedValue('dnf');
  });

  /** The fixture plus a rustup self-update row, in the same `<name> - update available: a -> b` format. */
  const WITH_SELF_UPDATE = [...RUSTUP_CHECK.split('\n'), 'rustup - update available: 1.28.2 -> 1.29.0'];

  it('holds only the self-update row of a rustup under /usr, and offers its toolchains', async () => {
    runCommandMock.mockResolvedValue(commandResult({ stdout: WITH_SELF_UPDATE.join('\n'), lines: WITH_SELF_UPDATE }));
    const items = await rustupProvider.scan(infoFor('rustup', '/usr/bin/rustup'), rt);
    expect(items).toHaveLength(2);
    // Toolchains live in ~/.rustup, which no distro package manager ever updates.
    expect(items.find((i) => i.id !== 'rustup')).toMatchObject({ pinned: false, source: 'toolchain' });
    expect(items.find((i) => i.id === 'rustup')).toMatchObject({ pinned: true, source: 'Managed by dnf' });
  });

  it('offers a rustup in ~/.cargo/bin as before', async () => {
    runCommandMock.mockResolvedValue(commandResult({ stdout: RUSTUP_CHECK, lines: RUSTUP_CHECK.split('\n') }));
    const items = await rustupProvider.scan(infoFor('rustup', '/home/dev/.cargo/bin/rustup'), rt);
    expect(items[0]).toMatchObject({ pinned: false, source: 'toolchain' });
  });

  it('offers what a cargo under /usr reports, with the crates where cargo install put them, in ~/.cargo', async () => {
    // No cargo-update on the development machine to capture: the table is written to match its columns.
    const table = [
      'Package   Installed  Latest   Needs update',
      'ripgrep   v14.0.0    v14.1.0  Yes',
    ];
    runCommandMock.mockResolvedValue(commandResult({ stdout: table.join('\n'), lines: table }));
    const home = await mkdtemp(join(tmpdir(), 'dlutf-cargo-home-'));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CARGO_HOME: process.env.CARGO_HOME };
    try {
      await mkdir(join(home, '.cargo', 'bin'), { recursive: true });
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      delete process.env.CARGO_HOME;
      // cargo install-update lists only crates cargo installed, and no distro manager updates those.
      const distro = await cargoProvider.scan(infoFor('cargo', '/usr/bin/cargo'), rt);
      expect(distro[0]).toMatchObject({ id: 'ripgrep', pinned: false, source: 'crates.io', location: join(home, '.cargo', 'bin') });
      const own = await cargoProvider.scan(infoFor('cargo', '/home/dev/.cargo/bin/cargo'), rt);
      expect(own[0]).toMatchObject({ id: 'ripgrep', pinned: false, source: 'crates.io' });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it('says pacman when pacman owns /usr', async () => {
    managerMock.mockResolvedValue('pacman');
    runCommandMock.mockResolvedValue(commandResult({ stdout: WITH_SELF_UPDATE.join('\n'), lines: WITH_SELF_UPDATE }));
    const items = await rustupProvider.scan(infoFor('rustup', '/usr/bin/rustup'), rt);
    expect(items.find((i) => i.id === 'rustup')!.source).toBe('Managed by pacman');
  });
});
