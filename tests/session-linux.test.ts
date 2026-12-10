/**
 * session-linux.test.ts: what the session does differently on Linux.
 *
 * AUR packages are not built on a half-updated Arch system.
 *
 * pacman -Syu syncs the databases before it upgrades anything. If it then fails, the AUR helper that
 * runs next would install repo dependencies from the newer databases onto a system that is still on the
 * old ones: a partial upgrade, made by the app. So a run whose pacman step did not succeed skips its AUR
 * rows, and says why.
 *
 * A permission failure names a cause Linux has (a declined password dialog, a folder this user cannot
 * write), never "Restart as admin", which Linux does not offer. And the scan summary does not count rows
 * that are only ever chosen by hand (AUR, firmware) as waiting for "Update all".
 *
 * The providers are stubbed, and the registry is the Linux one on every OS so this runs everywhere.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, ProviderId, RunSnapshot, UpdateItem } from '../src/shared/types.js';
import type { CommandResult } from '../src/main/exec.js';
import type { Provider } from '../src/main/providers/types.js';
import { DEFAULT_SETTINGS, normaliseSettings, type SettingsStore } from '../src/main/settings.js';

vi.mock('../src/main/providers/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/providers/index.js')>();
  const providers = real.providersFor('linux');
  const byId = new Map(providers.map((p) => [p.id, p]));
  return { ...real, providers, getProvider: (id: ProviderId) => byId.get(id) };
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

import { providers } from '../src/main/providers/index.js';
import { AUR_AFTER_FAILED_UPGRADE, Session, __test } from '../src/main/session.js';

const USABLE: ProviderId[] = ['pacman', 'aur', 'npm'];

const item = (provider: ProviderId, id: string): UpdateItem => ({
  key: `${provider}:-:${id}`,
  provider,
  environment: null,
  id,
  name: id,
  currentVersion: '1.0.0',
  availableVersion: '2.0.0',
  source: null,
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
});

const result = (patch: Partial<CommandResult> = {}): CommandResult => ({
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

function fakeSettings(): SettingsStore {
  let value: AppSettings = { ...DEFAULT_SETTINGS, skipped: [], verifyShortcuts: false };
  return {
    get value() {
      return value;
    },
    patch: async (partial: Partial<AppSettings>) => (value = normaliseSettings({ ...value, ...partial })),
  } as unknown as SettingsStore;
}

type Stubbed = Pick<Provider, 'probe' | 'scan' | 'upgrade' | 'upgradeMany'>;
const originals = new Map<Provider, Stubbed>();
let outdated: UpdateItem[] = [];
let calls: string[] = [];
let pacmanResult: CommandResult;

beforeEach(() => {
  outdated = [item('pacman', 'linux'), item('pacman', 'glibc'), item('aur', 'yay-bin'), item('aur', 'paru-bin'), item('npm', 'a')];
  calls = [];
  pacmanResult = result();
  for (const provider of providers) {
    originals.set(provider, { probe: provider.probe, scan: provider.scan, upgrade: provider.upgrade, upgradeMany: provider.upgradeMany });
    const usable = USABLE.includes(provider.id);
    provider.probe = async () => ({
      available: usable,
      binary: usable ? '/stub/tool' : null,
      version: usable ? '1.0.0' : null,
      unavailable: usable ? null : 'missing',
      unavailableDetail: usable ? null : 'stubbed out',
      environments: [],
    });
    provider.scan = async () => outdated.filter((entry) => entry.provider === provider.id);
    provider.upgrade = async (target) => {
      calls.push(`one ${target.key}`);
      outdated = outdated.filter((entry) => entry.key !== target.key);
      return result();
    };
    provider.upgradeMany = async (targets) => {
      calls.push(`many ${targets.map((t) => t.key).join(',')}`);
      const outcome = provider.id === 'pacman' ? pacmanResult : result();
      if (outcome.code === 0) outdated = outdated.filter((entry) => !targets.some((t) => t.key === entry.key));
      return outcome;
    };
  }
});

afterEach(() => {
  for (const [provider, methods] of originals) {
    Object.assign(provider, methods);
    if (!methods.upgradeMany) delete provider.upgradeMany;
  }
  originals.clear();
});

async function scanned(): Promise<{ session: Session; log: string[] }> {
  const log: string[] = [];
  const session = new Session(fakeSettings(), {
    onLog: (batch) => void log.push(...batch.map((line) => line.text)),
    onScan: () => undefined,
    onRun: () => undefined,
    onProviders: () => undefined,
  });
  await session.refreshProviders();
  await session.startScan();
  return { session, log };
}

async function runOf(keys: string[]): Promise<{ run: RunSnapshot; log: string[] }> {
  const log: string[] = [];
  const session = new Session(fakeSettings(), {
    onLog: (batch) => void log.push(...batch.map((line) => line.text)),
    onScan: () => undefined,
    onRun: () => undefined,
    onProviders: () => undefined,
  });
  await session.refreshProviders();
  await session.startScan();
  const run = await session.startRun(keys);
  session.dispose();
  return { run, log };
}

const statusOf = (run: RunSnapshot, key: string) => run.jobs.find((job) => job.key === key);
const AUR = ['aur:-:yay-bin', 'aur:-:paru-bin'];

describe('AUR after the full system upgrade', () => {
  it('skips the AUR rows, and says why, when the pacman step failed', async () => {
    pacmanResult = result({ code: 1, stderr: 'error: failed to commit transaction (conflicting files)' });
    const { run, log } = await runOf(['pacman:-:linux', 'pacman:-:glibc', ...AUR, 'npm:-:a']);
    for (const key of AUR) {
      expect(statusOf(run, key)).toMatchObject({ status: 'skipped', detail: AUR_AFTER_FAILED_UPGRADE });
    }
    expect(AUR_AFTER_FAILED_UPGRADE).toBe(
      'The full system upgrade did not finish, so AUR packages were not built against a half-updated system.',
    );
    expect(log).toContain(AUR_AFTER_FAILED_UPGRADE);
    expect(calls.some((call) => call.includes('aur:'))).toBe(false);
    // Only the AUR rows: the language managers after it still run.
    expect(statusOf(run, 'npm:-:a')).toMatchObject({ status: 'success' });
  });

  it('skips them when the password dialog was dismissed, too', async () => {
    pacmanResult = result({ code: 126, viaPkexec: true });
    const { run } = await runOf(['pacman:-:linux', ...AUR]);
    for (const key of AUR) expect(statusOf(run, key)).toMatchObject({ status: 'skipped' });
  });

  it('runs the AUR rows when the pacman step succeeded', async () => {
    const { run } = await runOf(['pacman:-:linux', 'pacman:-:glibc', ...AUR]);
    expect(calls.some((call) => call.includes('aur:'))).toBe(true);
    for (const key of AUR) expect(statusOf(run, key)).toMatchObject({ status: 'success' });
  });

  it('runs the AUR rows when no pacman row was selected', async () => {
    const { run } = await runOf(AUR);
    expect(calls.some((call) => call.includes('aur:'))).toBe(true);
    for (const key of AUR) expect(statusOf(run, key)).toMatchObject({ status: 'success' });
  });
});

describe('a permission failure on Linux', () => {
  const denied = (patch: Partial<CommandResult> = {}): CommandResult =>
    result({ code: 243, stderr: 'npm error code EACCES\nnpm error Error: EACCES: permission denied, mkdir', ...patch });

  it('says the folder is not writable, not "Restart as admin", when it ran as the user', () => {
    const verdict = __test.classify('npm', denied());
    expect(verdict.status).toBe('failed');
    expect(verdict.detail).not.toMatch(/Restart as admin/);
    expect(verdict.detail).toMatch(/not writable/i);
  });

  it('points at the password dialog when it went through pkexec', () => {
    const verdict = __test.classify('npm', denied({ viaPkexec: true }));
    expect(verdict.detail).not.toMatch(/Restart as admin/);
    expect(verdict.detail).toMatch(/password dialog/i);
  });
});

describe('the scan summary on Linux', () => {
  it('counts rows chosen by hand only on their own, not as waiting', async () => {
    outdated = [
      { ...item('aur', 'yay-bin'), deliberate: true },
      { ...item('aur', 'paru-bin'), deliberate: true },
      item('npm', 'a'),
    ];
    const { session, log } = await scanned();
    session.dispose();
    const summary = log.find((line) => line.startsWith('Scan complete'))!;
    expect(summary).toMatch(/, 1 update\(s\) waiting\. 2 chosen by hand only\.$/);
  });

  it('says nothing about rows chosen by hand when there are none', async () => {
    outdated = [item('npm', 'a')];
    const { session, log } = await scanned();
    session.dispose();
    const summary = log.find((line) => line.startsWith('Scan complete'))!;
    expect(summary).toMatch(/, 1 update\(s\) waiting\.$/);
  });
});
