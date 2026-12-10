/**
 * providers/fwupd.ts: device firmware, through fwupd's `fwupdmgr`.
 *
 * Firmware is flashed to hardware and cannot be rolled back by this app, so every row is
 * `deliberate`: left out of Update all, selectable by hand. Nothing here uses pkexec: fwupd asks
 * polkit itself. A successful update is always restart-pending, because the device applies the new
 * firmware on the next boot (`--no-reboot-check` stops fwupdmgr asking about it, the app says so).
 */

import type { UpdateItem } from '../../shared/types.js';
import type { CommandResult } from '../exec.js';
import { buildItem, locate, probeVersion, run, scanFailed } from './util.js';
import { NOT_FOUND, type ProbeResult, type Provider } from './types.js';

/** English messages, and no locale-dependent output for anything that is read back. */
const FWUPD_ENV = { LC_ALL: 'C' };

/** fwupdmgr exits 2 when there is nothing to do, which is an answer and not a failure. */
const NOTHING_TO_DO = 2;

export interface FwupdUpdate {
  /** fwupd's device id: 40 hex characters. */
  deviceId: string;
  name: string;
  current: string;
  available: string;
}

/**
 * The rows of `fwupdmgr get-updates --json`: one per device that has a newer release.
 *
 * Status lines such as "Idle..." can come before the JSON on stdout, so parsing starts at the first
 * line that opens an object. fwupd lists a device's releases newest first.
 */
export function parseFwupdUpdates(json: string): FwupdUpdate[] {
  const start = json.search(/^\{/m);
  if (start < 0) {
    throw new Error('fwupdmgr did not print a firmware list (no JSON found in its output).');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json.slice(start));
  } catch (error) {
    throw new Error(`fwupdmgr printed a firmware list that could not be read: ${(error as Error).message}`);
  }
  const devices = (parsed as { Devices?: unknown } | null)?.Devices;
  if (!Array.isArray(devices)) {
    throw new Error('fwupdmgr printed a firmware list with no Devices array.');
  }

  const updates: FwupdUpdate[] = [];
  for (const device of devices as Array<Record<string, unknown>>) {
    const releases = Array.isArray(device.Releases) ? (device.Releases as Array<Record<string, unknown>>) : [];
    const available = releases.find((release) => typeof release.Version === 'string' && release.Version.length > 0);
    if (typeof device.DeviceId !== 'string' || !available) continue;
    updates.push({
      deviceId: device.DeviceId,
      name: typeof device.Name === 'string' && device.Name.length > 0 ? device.Name : device.DeviceId,
      current: typeof device.Version === 'string' ? device.Version : '',
      available: available.Version as string,
    });
  }
  return updates;
}

/** The arguments that update one device, answering yes and leaving the reboot to the user. */
export function fwupdUpgradeArgs(deviceId: string): string[] {
  return ['update', deviceId, '-y', '--no-reboot-check'];
}

/** `fwupdmgr --version` lists libraries first; the line that names fwupd itself is the one wanted. */
function fwupdVersion(text: string): string | null {
  return text.match(/org\.freedesktop\.fwupd\s+(\d+(?:\.\d+)+)/)?.[1] ?? null;
}

export const fwupdProvider: Provider = {
  id: 'fwupd',
  label: 'Firmware',
  command: 'fwupdmgr',
  kind: 'system',
  blurb: 'Device firmware from the Linux Vendor Firmware Service. Each update is chosen by hand and finishes on restart.',
  needsElevation: false,

  async probe(timeoutMs): Promise<ProbeResult> {
    const binary = await locate('fwupdmgr');
    if (!binary) return NOT_FOUND('fwupdmgr');
    const version = await probeVersion(binary, ['--version'], timeoutMs, fwupdVersion);
    return { available: true, binary, version, unavailable: null, unavailableDetail: null, environments: [] };
  },

  async scan(info, rt): Promise<UpdateItem[]> {
    if (!info.binary) return [];

    // Metadata that is already fresh makes this exit non-zero. Either way the scan goes on.
    await run(rt, info.binary, ['refresh'], { quiet: true, extraEnv: FWUPD_ENV });
    if (rt.signal.aborted) return [];

    const result = await run(rt, info.binary, ['get-updates', '--json', '--no-unreported-check'], {
      echoOutput: false,
      extraEnv: FWUPD_ENV,
    });
    if (result.cancelled) return [];
    if (result.code === NOTHING_TO_DO && !/^\{/m.test(result.stdout)) return [];

    const failure = scanFailed(result, 0);
    if (failure) throw new Error(failure);

    const items: UpdateItem[] = [];
    for (const update of parseFwupdUpdates(result.stdout)) {
      const item = buildItem({
        provider: 'fwupd',
        id: update.deviceId,
        name: update.name,
        current: update.current,
        available: update.available,
        source: 'LVFS',
        deliberate: true,
        // Firmware versions come in formats no generic comparison follows; fwupd vouches for newer.
        trustNewer: true,
      });
      if (item) items.push(item);
    }
    return items;
  },

  async upgrade(item, info, rt): Promise<CommandResult> {
    const result = await run(rt, info.binary!, fwupdUpgradeArgs(item.id), { extraEnv: FWUPD_ENV });
    if (result.code === 0 && !result.cancelled) result.restartPending = true;
    return result;
  },
};
