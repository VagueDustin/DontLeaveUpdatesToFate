/**
 * providers/aur.ts: the Arch User Repository, through the AUR helper the user already has: paru, else
 * yay. The app never installs a helper.
 *
 * AUR packages are build scripts written by strangers, and an unattended upgrade skips the review the
 * helper would offer, so every row is `deliberate`: left out of Update all, chosen by hand.
 *
 * The scan is `<helper> -Qua` as the user, with stdin closed. The upgrade is one `<helper> -S --aur
 * --needed <names>` as the user (the helpers refuse to run as root), with the helper told to use pkexec
 * for each of its install steps. Whether a signing key may be accepted follows the setting (5.4a); see
 * aur-parse.ts for how each helper is held to it.
 *
 * Cancel and timeouts: the command is not `uninterruptible`. It runs as the user and spends most of its
 * time building, and cancelling a build is harmless. The no-kill rule for root transactions (5.3) would
 * apply while one of its pkexec install steps runs, but the app cannot see when that is: Cancel during
 * an install step stops the helper, and the pkexec'd pacman it started, running as root, cannot be
 * signalled by the app and runs to its end. Quitting the app is different: it is held until the batch
 * exits (`holdsQuit`), since a quit would close the pipes the install step writes into.
 *
 * The command lines, parsers and the answerer live in aur-parse.ts.
 */

import { basename } from 'node:path';
import type { UpdateItem } from '../../shared/types.js';
import type { CommandResult } from '../exec.js';
import { platform } from '../platform/index.js';
import { PKEXEC_UNAVAILABLE } from '../platform/polkit.js';
import {
  AUR_ENV,
  AUR_PASSWORD_NOTE,
  aurAnswer,
  aurNeedsAnswers,
  aurOutdatedArgs,
  aurPacmanKeyRefused,
  aurUpgradeArgs,
  parseAurImportedSourceKeys,
  parseAurMissingSourceKeys,
  parseAurOutdated,
  parseAurPacmanKeys,
  type AurHelper,
  type AurPacmanKey,
} from './aur-parse.js';
import { pacmanNeedsRestart, parsePacmanChanged, type PacmanKeyQuestion } from './pacman-parse.js';
import { buildItem, locate, probeVersion, run } from './util.js';
import type { ProbeResult, Provider, ProviderRuntime } from './types.js';

export { aurAnswer, aurUpgradeArgs, parseAurOutdated } from './aur-parse.js';

/** The probe's reason when neither helper is installed. */
export const AUR_MISSING = 'Install paru or yay to see AUR updates.';

// ── probe ───────────────────────────────────────────────────────────────────────────────────────

/** The facts the probe decides on, injectable so the preference can be tested. */
export interface AurProbeChecks {
  find(command: AurHelper): Promise<string | null>;
  version(binary: string): Promise<string | null>;
}

/** paru when it is installed, else yay; `missing` when neither is. */
export async function probeAur(checks: AurProbeChecks): Promise<ProbeResult> {
  const binary = (await checks.find('paru')) ?? (await checks.find('yay'));
  if (!binary) {
    return { available: false, binary: null, version: null, unavailable: 'missing', unavailableDetail: AUR_MISSING, environments: [] };
  }
  const version = await checks.version(binary);
  return { available: true, binary, version, unavailable: null, unavailableDetail: null, environments: [] };
}

/** Which helper a probed binary is. Anything not named yay is driven as paru, the one the probe prefers. */
export function helperOf(binary: string): AurHelper {
  return basename(binary) === 'yay' ? 'yay' : 'paru';
}

// ── scan ────────────────────────────────────────────────────────────────────────────────────────

export async function scanAur(binary: string, rt: ProviderRuntime): Promise<UpdateItem[]> {
  // Exit 1 with nothing printed is "nothing to upgrade"; exit 1 with an error is a failure.
  const result = await run(rt, binary, aurOutdatedArgs(), { extraEnv: AUR_ENV, okCodes: [0, 1] });
  if (result.cancelled) return [];
  const rows = parseAurOutdated(result.stdout);
  if (rows.length === 0 && result.code !== 0) {
    if (result.timedOut) throw new Error('The command timed out.');
    // paru says `error: ...`, yay ` -> ...`; the row reads better without either marker.
    const first = (result.stderr.trim() || result.stdout.trim()).split('\n')[0] ?? '';
    const detail = first.replace(/^\s*(->|error:)\s*/, '').trim();
    if (result.code === 1 && !detail) return [];
    throw new Error(detail ? `AUR updates cannot be listed: ${detail}` : `Exited with code ${result.code}.`);
  }

  const items: UpdateItem[] = [];
  for (const row of rows) {
    const item = buildItem({
      provider: 'aur',
      id: row.name,
      current: row.current,
      available: row.available,
      source: 'AUR',
      deliberate: true,
      // The helper compared the versions with pacman's own rules (epochs, pkgrel), and a development
      // package's "latest-commit" is not a version at all.
      trustNewer: true,
    });
    if (item) items.push(item);
  }
  return items;
}

// ── upgrade ─────────────────────────────────────────────────────────────────────────────────────

const describePacmanKey = (key: PacmanKeyQuestion): string => `signing key ${key.id}${key.user ? ` (${key.user})` : ''}`;

/** Where a pacman key was asked for: the repository of the packages in that transaction, when known. */
const describePacmanSource = (key: AurPacmanKey): string =>
  key.repos.length > 0 ? `a package from repository ${key.repos.join(' or ')} that this AUR update needs` : 'a repository package this AUR update needs';

/**
 * What to run in a terminal to accept a refused key: the same packages, interactively. yay resolves a
 * bare name against the repositories even with `--aur` (see aur-parse.ts), so its names carry `aur/`.
 */
export function acceptInTerminal(helper: AurHelper, names: readonly string[]): string {
  const targets = helper === 'yay' ? names.map((name) => `aur/${name}`) : ['--aur', ...names];
  return `Accept it once in a terminal with: ${helper} -S ${targets.join(' ')}`;
}

/**
 * The pkexec the helper is told to use in place of sudo. The elevation model exposes no path, so this
 * reads it from `wrap`, which names pkexec first, applied to the helper's own (absolute) path.
 */
async function pkexecPath(helperBinary: string): Promise<string> {
  const elevation = platform.elevation;
  if (elevation.kind !== 'polkit' || !(await elevation.available())) throw new Error(PKEXEC_UNAVAILABLE);
  return elevation.wrap(helperBinary, []).file;
}

/**
 * The time one AUR batch may take: the per-package timeout for each package, since every one is a
 * download and a build of its own, and never less than an hour.
 */
export function aurBatchTimeoutMs(perPackageMs: number, count: number): number {
  return Math.max(perPackageMs * Math.max(count, 1), 60 * 60 * 1000);
}

async function upgradeAur(items: UpdateItem[], binary: string, rt: ProviderRuntime): Promise<CommandResult> {
  const helper = helperOf(binary);
  const mode = rt.options.signingKeys;
  const names = items.map((item) => item.id);
  const pkexec = await pkexecPath(binary);

  rt.emit(AUR_PASSWORD_NOTE, 'system');
  // As the user, never through pkexec itself: the helper calls pkexec for each install step.
  const result = await run(rt, binary, aurUpgradeArgs(helper, mode, pkexec, names), {
    timeoutMs: aurBatchTimeoutMs(rt.timeoutMs, items.length),
    extraEnv: AUR_ENV,
    // The helper starts pkexec install steps of its own, which quitting the app could cut off.
    holdsQuit: true,
    ...(aurNeedsAnswers(helper, mode) ? { answer: aurAnswer() } : {}),
  });

  const transcript = result.lines.join('\n');
  const terminal = acceptInTerminal(helper, names);
  if (mode === 'accept') {
    const pacmanKeys = parseAurPacmanKeys(transcript, mode).filter((key) => key.imported);
    const sourceKeys = parseAurImportedSourceKeys(transcript);
    for (const key of pacmanKeys) {
      rt.emit(`Accepted ${describePacmanKey(key)} for ${describePacmanSource(key)}, as Settings allow.`, 'warn');
    }
    for (const key of sourceKeys) {
      const fingerprint = key.fingerprint ? `, fingerprint ${key.fingerprint}` : '';
      const pkg = key.pkg ? `AUR package ${key.pkg}` : 'an AUR package';
      rt.emit(`Accepted source signing key ${key.id} (${key.user}${fingerprint}) into your GnuPG keyring for ${pkg}, as Settings allow.`, 'warn');
    }
    if (pacmanKeys.length + sourceKeys.length > 0) result.keysAccepted = pacmanKeys.length + sourceKeys.length;
  } else if (result.code !== 0 && result.code !== null && !result.cancelled) {
    // A refused key stops that package before it is installed. Say which key, and how to accept it.
    const reasons: string[] = [];
    if (aurPacmanKeyRefused(transcript)) {
      const keys = parseAurPacmanKeys(transcript, mode);
      const named = keys.length > 0 ? keys.map(describePacmanKey).join(', and ') : 'a signing key';
      reasons.push(`a repository package this AUR update needs is signed with ${named}, which this system has not accepted`);
    }
    for (const key of parseAurMissingSourceKeys(transcript)) {
      reasons.push(`${key.pkg ?? 'a package'}'s sources are signed with key ${key.id}, which is not in your GnuPG keyring`);
    }
    if (reasons.length > 0) {
      result.failureDetail = `Not installed: ${reasons.join(', and ')}. Settings refuse new signing keys. ${terminal}`;
    }
  }

  if (result.code === 0 && !result.cancelled && pacmanNeedsRestart([...names, ...parsePacmanChanged(transcript)])) {
    result.restartPending = true;
  }
  return result;
}

export const aurProvider: Provider = {
  id: 'aur',
  label: 'AUR',
  command: 'paru or yay',
  kind: 'system',
  blurb: 'Packages from the Arch User Repository, built by paru or yay. Each update is chosen by hand, and may ask for your password more than once.',
  // Root comes from polkit per install step, asked for by the helper.
  needsElevation: false,

  probe: (timeoutMs) =>
    probeAur({
      find: (command) => locate(command),
      version: (binary) => probeVersion(binary, ['--version'], timeoutMs),
    }),

  async scan(info, rt) {
    if (!info.binary) return [];
    return scanAur(info.binary, rt);
  },

  upgrade: (item, info, rt) => upgradeAur([item], info.binary!, rt),

  upgradeMany: (items, info, rt) => upgradeAur(items, info.binary!, rt),
};
