/**
 * fwupd.test.ts: the firmware provider.
 *
 * Fixtures: `fwupd-updates-empty.json` is the real stdout of `fwupdmgr get-updates --json
 * --no-unreported-check` (fwupd 2.1.10, LC_ALL=C) on the development machine, which had nothing pending.
 *
 * `fwupd-updates-constructed.json` is CONSTRUCTED, NOT CAPTURED. No machine reachable here had a pending
 * update, and the fwupd project publishes no sample of this output. It is the real `get-devices --json`
 * entry for this machine's System Firmware device (real field names and values), with one Releases entry
 * trimmed from the real release the device lists, whose Version was changed to 0.1.44 so it is newer than
 * the installed 0.1.43. Replace it with a real capture when a machine with a pending update is at hand.
 *
 * No real fwupdmgr runs here: runCommand is replaced.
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

import { assertSafeArg, isSafePackageId } from '../src/main/exec.js';
import { fwupdProvider, fwupdUpgradeArgs, parseFwupdUpdates } from '../src/main/providers/fwupd.js';
import { __test } from '../src/main/session.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const DEVICE_ID = 'ec5a0c57b48333725fc5c6c733bfd4958d910cce';

const ok = (stdout: string, extra: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout,
  stderr: '',
  lines: stdout.split('\n'),
  durationMs: 1,
  display: 'stub',
  timedOut: false,
  cancelled: false,
  spawnFailed: false,
  ...extra,
});

function runtime(): ProviderRuntime {
  return {
    signal: new AbortController().signal,
    timeoutMs: 60_000,
    emit: () => undefined,
    emitStream: () => undefined,
    options: { includeSelfUpdatingApps: false, signingKeys: 'refuse' },
  };
}

const info = {
  id: 'fwupd',
  label: 'Firmware',
  binary: '/usr/bin/fwupdmgr',
  version: '2.1.10',
  available: true,
  unavailable: null,
  unavailableDetail: null,
  environments: [],
} as unknown as ProviderInfo;

beforeEach(() => {
  runCommandMock.mockReset();
});

describe('parseFwupdUpdates', () => {
  it('returns nothing when no device has an update (captured)', () => {
    expect(parseFwupdUpdates(fixture('fwupd-updates-empty.json'))).toEqual([]);
  });

  it('reads a device with a newer release (constructed fixture)', () => {
    expect(parseFwupdUpdates(fixture('fwupd-updates-constructed.json'))).toEqual([
      { deviceId: DEVICE_ID, name: 'System Firmware', current: '0.1.43', available: '0.1.44' },
    ]);
  });

  it('finds the JSON after status lines on the same stream', () => {
    const noisy = `Idle...\nLoading...\n${fixture('fwupd-updates-constructed.json')}`;
    expect(parseFwupdUpdates(noisy)).toHaveLength(1);
    expect(parseFwupdUpdates(`Idle...\n${fixture('fwupd-updates-empty.json')}`)).toEqual([]);
  });

  it('skips a device with no release', () => {
    const json = JSON.stringify({ Devices: [{ Name: 'Camera', DeviceId: DEVICE_ID, Version: '1' }] });
    expect(parseFwupdUpdates(json)).toEqual([]);
  });

  it('throws a readable error for malformed output', () => {
    expect(() => parseFwupdUpdates('{"Devices": [')).toThrow(/could not be read/);
    expect(() => parseFwupdUpdates('Idle...\n')).toThrow(/no JSON found/);
    expect(() => parseFwupdUpdates('{"Other": 1}')).toThrow(/no Devices array/);
  });
});

describe('fwupdUpgradeArgs', () => {
  it('updates one device without prompting or a reboot check', () => {
    expect(fwupdUpgradeArgs(DEVICE_ID)).toEqual(['update', DEVICE_ID, '-y', '--no-reboot-check']);
  });

  it('only builds arguments the exec filter accepts', () => {
    for (const arg of fwupdUpgradeArgs(DEVICE_ID)) expect(() => assertSafeArg(arg, 'linux')).not.toThrow();
  });
});

describe('fwupdProvider', () => {
  it('is a system source that needs no elevation and has no batch upgrade', () => {
    expect(fwupdProvider.id).toBe('fwupd');
    expect(fwupdProvider.label).toBe('Firmware');
    expect(fwupdProvider.kind).toBe('system');
    expect(fwupdProvider.needsElevation).toBe(false);
    expect(fwupdProvider.upgradeMany).toBeUndefined();
  });

  it('refreshes quietly, then lists every update as a deliberate row', async () => {
    runCommandMock.mockImplementation(async (options: RunOptions) =>
      options.args[0] === 'refresh'
        ? ok('', { code: 2, stderr: 'Metadata is up to date' })
        : ok(fixture('fwupd-updates-constructed.json')),
    );

    const items = await fwupdProvider.scan(info, runtime());

    expect(runCommandMock.mock.calls.map((call) => (call[0] as RunOptions).args)).toEqual([
      ['refresh'],
      ['get-updates', '--json', '--no-unreported-check'],
    ]);
    for (const call of runCommandMock.mock.calls) {
      expect((call[0] as RunOptions).extraEnv).toMatchObject({ LC_ALL: 'C' });
    }
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.key).toBe(`fwupd:-:${DEVICE_ID}`);
    expect(item.name).toBe('System Firmware');
    expect(item.currentVersion).toBe('0.1.43');
    expect(item.availableVersion).toBe('0.1.44');
    expect(item.deliberate).toBe(true);
    expect(isSafePackageId(item.id)).toBe(true);
  });

  it('does not fail the scan when refresh fails', async () => {
    runCommandMock.mockImplementation(async (options: RunOptions) =>
      options.args[0] === 'refresh' ? ok('', { code: 1, stderr: 'no network' }) : ok(fixture('fwupd-updates-empty.json')),
    );
    await expect(fwupdProvider.scan(info, runtime())).resolves.toEqual([]);
  });

  it('treats exit 2 with no JSON as nothing to do, and other failures as errors', async () => {
    runCommandMock.mockImplementation(async (options: RunOptions) =>
      options.args[0] === 'refresh' ? ok('') : ok('', { code: 2, stderr: 'No updatable devices' }),
    );
    await expect(fwupdProvider.scan(info, runtime())).resolves.toEqual([]);

    runCommandMock.mockImplementation(async (options: RunOptions) =>
      options.args[0] === 'refresh' ? ok('') : ok('', { code: 1, stderr: 'Failed to connect to daemon' }),
    );
    await expect(fwupdProvider.scan(info, runtime())).rejects.toThrow(/daemon/);
  });

  it('upgrades one device with no pkexec, not uninterruptible, and reports restart-pending', async () => {
    runCommandMock.mockResolvedValue(ok('Successfully installed firmware\n'));
    const item = { id: DEVICE_ID, provider: 'fwupd' } as UpdateItem;

    const result = await fwupdProvider.upgrade(item, info, runtime());

    const options = runCommandMock.mock.calls[0]![0] as RunOptions;
    expect(options.file).toBe('/usr/bin/fwupdmgr');
    expect(options.args).toEqual(['update', DEVICE_ID, '-y', '--no-reboot-check']);
    expect(options.uninterruptible).toBeFalsy();
    expect(result.viaPkexec).toBeFalsy();
    expect(result.restartPending).toBe(true);
    expect(__test.classify('fwupd', result)).toMatchObject({ status: 'success', restartPending: true });
  });

  it('does not report restart-pending when the update failed', async () => {
    runCommandMock.mockResolvedValue(ok('', { code: 1, stderr: 'Authentication failed' }));
    const result = await fwupdProvider.upgrade({ id: DEVICE_ID } as UpdateItem, info, runtime());
    expect(result.restartPending).toBeUndefined();
    expect(__test.classify('fwupd', result).status).toBe('failed');
  });
});
