/**
 * providers/dnf.ts: Fedora's system packages, through dnf5.
 *
 * The scan runs as the user with stdin closed, so dnf can never accept a signing key during it. The
 * upgrade is one `pkexec dnf5 upgrade <names>` transaction without `-y`: `dnfAnswer` answers each
 * question, so whether a new signing key is accepted follows the setting (5.4a), and any question it
 * does not recognise gets no. The transaction runs as root and is never interrupted.
 *
 * The parsers and the answerer live in dnf-parse.ts.
 */

import type { UpdateItem } from '../../shared/types.js';
import { isSafePackageId, runCommand, type CommandResult } from '../exec.js';
import { pathExists } from '../paths.js';
import { platform } from '../platform/index.js';
import { PKEXEC_UNAVAILABLE } from '../platform/polkit.js';
import {
  DNF_ENV,
  dnfAnswer,
  dnfNeedsReboot,
  dnfUpgradeArgs,
  parseDnfFailedRepos,
  parseDnfImportedKeys,
  parseDnfInstalled,
  parseDnfKeyImports,
  parseDnfRepoKeys,
  parseDnfUpgrades,
  type DnfKeyImport,
} from './dnf-parse.js';
import { buildItem, locate, probeVersion, run, scanFailed } from './util.js';
import { NOT_FOUND, type ProbeResult, type Provider, type ProviderRuntime } from './types.js';

export { dnfAnswer, parseDnfKeyImports, parseDnfUpgrades } from './dnf-parse.js';

/** What the terminal command is, in every message that tells the user to accept a key themselves. */
const ACCEPT_IN_TERMINAL = 'Accept it once in a terminal with: sudo dnf upgrade';

// ── probe ───────────────────────────────────────────────────────────────────────────────────────

/** The facts the probe decides on, injectable so each refusal can be tested. */
export interface DnfProbeChecks {
  /** An image-based Fedora (Silverblue, Kinoite, CoreOS), where rpm-ostree owns the system. */
  ostreeBooted(): Promise<boolean>;
  findDnf5(): Promise<string | null>;
  findDnf4(): Promise<string | null>;
  /** Does the rpm database list the package that owns this binary? False when it is empty or absent. */
  rpmManages(binary: string): Promise<boolean>;
  version(binary: string): Promise<string | null>;
}

const incapable = (binary: string | null, detail: string): ProbeResult => ({
  available: false,
  binary,
  version: null,
  unavailable: 'incapable',
  unavailableDetail: detail,
  environments: [],
});

/**
 * dnf is offered only where it manages the system: dnf5 present, rpm's database owning it, and not an
 * image-based install. A stray dnf5 on Arch (installable as an ordinary package) must not light up a
 * second system source.
 */
export async function probeDnf(checks: DnfProbeChecks): Promise<ProbeResult> {
  if (await checks.ostreeBooted()) {
    return incapable(null, 'This is an image-based system (rpm-ostree), so packages are layered with rpm-ostree, not dnf.');
  }
  const binary = await checks.findDnf5();
  if (!binary) {
    if (await checks.findDnf4()) {
      return incapable(null, 'Only dnf 4 is installed. This app works with dnf5, the default since Fedora 41.');
    }
    return NOT_FOUND('dnf5');
  }
  if (!(await checks.rpmManages(binary))) {
    return incapable(binary, 'dnf5 is installed, but the rpm database is empty or does not list it, so dnf does not manage this system.');
  }
  const version = await checks.version(binary);
  return { available: true, binary, version, unavailable: null, unavailableDetail: null, environments: [] };
}

function systemChecks(timeoutMs: number): DnfProbeChecks {
  return {
    ostreeBooted: () => pathExists('/run/ostree-booted'),
    findDnf5: () => locate('dnf5'),
    findDnf4: async () => (await locate('dnf4')) ?? (await locate('dnf')),
    async rpmManages(binary) {
      const rpm = await locate('rpm');
      if (!rpm) return false;
      const result = await runCommand({ file: rpm, args: ['-qf', binary], timeoutMs, extraEnv: DNF_ENV });
      return result.code === 0;
    },
    version: (binary) => probeVersion(binary, ['--version'], timeoutMs),
  };
}

// ── signing keys in the log ─────────────────────────────────────────────────────────────────────

const describeKey = (key: DnfKeyImport): string =>
  `signing key ${key.id} (${key.user || 'no user id'}, fingerprint ${key.fingerprint || 'not shown'})`;

const describeRepos = (repos: string[]): string =>
  repos.length === 0
    ? 'a repository dnf did not name'
    : repos.length === 1
      ? `repository ${repos[0]}`
      : `repositories ${repos.join(', ')}`;

/**
 * Which repositories read each key from where the prompt said it came from. One extra listing, run
 * only when a key was asked about, as the user with stdin closed.
 */
async function repoKeyMap(binary: string, rt: ProviderRuntime, keys: DnfKeyImport[]): Promise<Map<string, string[]>> {
  if (keys.length === 0) return new Map();
  const info = await run(rt, binary, ['repo', 'info', '--enabled'], { quiet: true, extraEnv: DNF_ENV });
  return parseDnfRepoKeys(info.stdout);
}

/** The repositories behind a key, narrowed to the ones this batch's packages come from when that says more. */
function reposFor(key: DnfKeyImport, byKey: Map<string, string[]>, sources?: Set<string>): string[] {
  const repos = byKey.get(key.from) ?? [];
  const narrowed = sources ? repos.filter((repo) => sources.has(repo)) : [];
  return narrowed.length > 0 ? narrowed : repos;
}

// ── scan ────────────────────────────────────────────────────────────────────────────────────────

async function scanDnf(binary: string, rt: ProviderRuntime): Promise<UpdateItem[]> {
  // `check-upgrade` exits 100 when updates exist. With stdin closed, any key prompt is answered no.
  const listing = await run(rt, binary, ['check-upgrade'], { extraEnv: DNF_ENV, okCodes: [0, 100] });

  /*
    A repository with signed metadata asks for its key while loading. Declined, dnf skips that
    repository, so none of its packages are in the listing and there is nothing to hold back; the log
    says which repository and key, so the user knows why its updates are missing.
  */
  const keys = parseDnfKeyImports(`${listing.stdout}\n${listing.stderr}`);
  const byKey = await repoKeyMap(binary, rt, keys);
  for (const key of keys) {
    rt.emit(
      `${describeRepos(reposFor(key, byKey))} offers ${describeKey(key)}, which this system has not accepted, ` +
        `so its updates are not listed. A scan never accepts a key. ${ACCEPT_IN_TERMINAL}`,
      'warn',
    );
  }

  const rows = parseDnfUpgrades(listing.stdout).filter((row) => isSafePackageId(row.name));
  const items: UpdateItem[] = [];
  if (rows.length > 0) {
    const names = [...new Set(rows.map((row) => row.name))];
    const installed = parseDnfInstalled(
      (await run(rt, binary, ['list', '--installed', ...names], { quiet: true, extraEnv: DNF_ENV })).stdout,
    );
    const versions = new Map(installed.map((row) => [`${row.name}.${row.arch}`, row.version]));
    const arches = new Map<string, string[]>();
    for (const row of installed) arches.set(row.name, [...(arches.get(row.name) ?? []), row.arch]);

    const seen = new Set<string>();
    for (const row of rows) {
      const installedArches = arches.get(row.name) ?? [];
      // One name installed for several architectures is one row per architecture, upgraded as name.arch.
      const id = installedArches.length > 1 ? `${row.name}.${row.arch}` : row.name;
      const current =
        versions.get(`${row.name}.${row.arch}`) ??
        (installedArches.length === 1 ? versions.get(`${row.name}.${installedArches[0]}`) : undefined) ??
        '';
      const item = buildItem({
        provider: 'dnf',
        id,
        current,
        available: row.available,
        source: row.repo,
        // dnf compared the versions by rpm's rules, which the generic comparison does not know.
        trustNewer: true,
      });
      if (item && !seen.has(item.key)) {
        seen.add(item.key);
        items.push(item);
      }
    }
  }

  const failure = scanFailed(listing, items.length);
  if (failure) throw new Error(failure);
  return items;
}

// ── upgrade ─────────────────────────────────────────────────────────────────────────────────────

async function upgradeDnf(items: UpdateItem[], binary: string, rt: ProviderRuntime): Promise<CommandResult> {
  const elevation = platform.elevation;
  if (elevation.kind !== 'polkit' || !(await elevation.available())) throw new Error(PKEXEC_UNAVAILABLE);

  const mode = rt.options.signingKeys;
  const wrapped = elevation.wrap(binary, dnfUpgradeArgs(items.map((item) => item.id)));
  const ran = await run(rt, wrapped.file, wrapped.args, {
    extraEnv: DNF_ENV,
    uninterruptible: true,
    answer: dnfAnswer(mode),
  });
  const result: CommandResult = { ...ran, viaPkexec: true };

  // Lines arrive in order across both streams, so the transaction's own key questions are the ones
  // after "Running transaction"; any before it were asked while loading repositories.
  const transcript = result.lines.join('\n');
  const keys = parseDnfKeyImports(transcript);
  if (keys.length > 0) {
    const byKey = await repoKeyMap(binary, rt, keys);
    const sources = new Set(items.flatMap((item) => (item.source ? [item.source] : [])));
    const running = transcript.lastIndexOf('Running transaction');
    const inTransaction = running === -1 ? [] : parseDnfKeyImports(transcript.slice(running));
    const failed = parseDnfFailedRepos(transcript);

    if (mode === 'accept') {
      // Only what dnf confirms it imported is logged as accepted, and counted for the run summary.
      const imported = parseDnfImportedKeys(transcript);
      for (const key of imported) {
        rt.emit(`Accepted ${describeKey(key)} for ${describeRepos(reposFor(key, byKey, sources))}, as Settings allow.`, 'warn');
      }
      if (imported.length > 0) result.keysAccepted = imported.length;
    } else if (
      result.code !== 0 &&
      result.code !== null &&
      !result.cancelled &&
      (inTransaction.length > 0 || failed.length > 0)
    ) {
      /*
        The refusal caused this failure: a key was declined inside the transaction, or dnf named the
        repository whose signature check failed. dnf stops before installing anything then. A failure
        with only repository-metadata keys declined has some other cause, and keeps dnf's own message.
      */
      const refused = inTransaction.length > 0 ? inTransaction : keys;
      const repos = failed.length > 0 ? failed : [...new Set(refused.flatMap((key) => reposFor(key, byKey, sources)))];
      result.failureDetail =
        `Nothing was installed: ${describeRepos(repos)} needs ${refused.map(describeKey).join(' and ')}, ` +
        `and Settings refuse new signing keys. ${ACCEPT_IN_TERMINAL}`;
    } else {
      for (const key of keys) {
        rt.emit(
          `Declined ${describeKey(key)} for ${describeRepos(reposFor(key, byKey))}; that repository's updates were left out. ${ACCEPT_IN_TERMINAL}`,
          'warn',
        );
      }
    }
  }

  if (result.code === 0 && !result.cancelled) {
    // Runs as the user. A system without the needs-restarting plugin just gets no restart hint.
    const check = await run(rt, binary, ['needs-restarting', '-r'], { quiet: true, extraEnv: DNF_ENV });
    if (dnfNeedsReboot(check.code, `${check.stdout}\n${check.stderr}`)) result.restartPending = true;
  }
  return result;
}

export const dnfProvider: Provider = {
  id: 'dnf',
  label: 'DNF',
  command: 'dnf5',
  kind: 'system',
  blurb: 'Fedora system packages. Installing asks for your administrator password once per run.',
  // Root comes from polkit per command, not from an elevated app.
  needsElevation: false,

  probe: (timeoutMs) => probeDnf(systemChecks(timeoutMs)),

  async scan(info, rt) {
    if (!info.binary) return [];
    return scanDnf(info.binary, rt);
  },

  upgrade: (item, info, rt) => upgradeDnf([item], info.binary!, rt),

  upgradeMany: (items, info, rt) => upgradeDnf(items, info.binary!, rt),
};
