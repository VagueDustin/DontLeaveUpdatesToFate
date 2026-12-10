/**
 * providers/dnf-parse.ts: reading dnf5's output, and answering its questions during an upgrade.
 *
 * Kept apart from dnf.ts, which talks to the platform, so that this file has no Electron dependency:
 * `scripts/check-dnf-keys.mjs` loads it to prove the signing-key answers inside a Fedora container.
 *
 * Every format here was settled against output captured from dnf5 5.4.9 with `LC_ALL=C`; the fixtures
 * are `tests/fixtures/dnf5-*.txt`.
 */

import type { SigningKeyPolicy } from '../../shared/types.js';

/** Every dnf command runs in the C locale, so the questions and tables read the same on every system. */
export const DNF_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C' };

/**
 * The upgrade, without `-y`: dnf asks its questions and `dnfAnswer` answers them one by one, so a
 * signing key is never accepted by a blanket yes.
 *
 * `assumeyes=True` in /etc/dnf/dnf.conf would answer every question yes before `dnfAnswer` saw it,
 * keys included, so the upgrade turns it off for itself.
 */
export function dnfUpgradeArgs(ids: string[]): string[] {
  return ['upgrade', '--setopt=assumeyes=False', ...ids];
}

export interface DnfPackageRow {
  name: string;
  arch: string;
  version: string;
  repo: string;
}

/**
 * The `name.arch  version  repo` table that `check-upgrade` prints under "Upgrades" and
 * `list --installed` under "Installed packages". Rows outside that section (progress lines, other
 * sections, blank lines) are not read.
 */
function parsePackageTable(text: string, header: string): DnfPackageRow[] {
  const rows: DnfPackageRow[] = [];
  let inSection = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (line === header) {
      inSection = true;
      continue;
    }
    if (!inSection || line.length === 0) continue;
    const match = /^(\S+)\.([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)$/.exec(line);
    if (!match) {
      // A line that is not a row ends the section: the next header, or a message after the table.
      if (!/^\s/.test(line)) inSection = false;
      continue;
    }
    rows.push({ name: match[1]!, arch: match[2]!, version: match[3]!, repo: match[4]! });
  }
  return rows;
}

/** `dnf5 check-upgrade`: each package with an update, its architecture, the new version and its repository. */
export function parseDnfUpgrades(text: string): { name: string; arch: string; available: string; repo: string }[] {
  return parsePackageTable(text, 'Upgrades').map((row) => ({
    name: row.name,
    arch: row.arch,
    available: row.version,
    repo: row.repo,
  }));
}

/** `dnf5 list --installed <names>`: the installed version of each, per architecture. */
export function parseDnfInstalled(text: string): { name: string; arch: string; version: string }[] {
  return parsePackageTable(text, 'Installed packages').map(({ name, arch, version }) => ({ name, arch, version }));
}

export interface DnfKeyImport {
  /** The short id dnf prints, e.g. `0xB2F71B42`. */
  id: string;
  fingerprint: string;
  user: string;
  /** Where the key is read from: a URL, or a `file://` path for keys shipped on the system. */
  from: string;
}

/**
 * Every "Importing OpenPGP key" block, whether dnf asked during a scan (signed repository metadata) or
 * inside a transaction (signed packages). The header can share a line with the previous prompt, as
 * `Is this ok [y/N]: Importing OpenPGP key 0x...:`, when that prompt was not answered on a terminal.
 */
export function parseDnfKeyImports(text: string): DnfKeyImport[] {
  const keys: DnfKeyImport[] = [];
  let current: DnfKeyImport | null = null;
  const finish = (): void => {
    if (current && !keys.some((key) => key.fingerprint === current!.fingerprint && key.id === current!.id)) {
      keys.push(current);
    }
    current = null;
  };
  for (const line of text.split('\n')) {
    const header = /Importing OpenPGP key (0x[0-9A-Fa-f]+):/.exec(line);
    if (header) {
      finish();
      current = { id: `0x${header[1]!.slice(2).toUpperCase()}`, fingerprint: '', user: '', from: '' };
      continue;
    }
    if (!current) continue;
    const field = /^\s+(UserID|Fingerprint|From)\s*:\s*(.*?)\s*$/.exec(line);
    if (!field) {
      finish();
      continue;
    }
    const value = field[2]!;
    if (field[1] === 'UserID') current.user = value.replace(/^"(.*)"$/, '$1');
    else if (field[1] === 'Fingerprint') current.fingerprint = value;
    else current.from = value;
  }
  finish();
  return keys;
}

/** The keys dnf confirms it imported: each block followed by "The key was successfully imported". */
export function parseDnfImportedKeys(text: string): DnfKeyImport[] {
  return text
    .split(/(?=Importing OpenPGP key 0x)/)
    .filter((block) => /The key was successfully imported/.test(block))
    .flatMap((block) => parseDnfKeyImports(block));
}

/**
 * `dnf5 repo info --enabled`: which repositories read their signing keys from which location. A key
 * prompt names only where the key comes from, so this is how a prompt is traced to its repositories.
 */
export function parseDnfRepoKeys(text: string): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  let repo: string | null = null;
  let inKeys = false;
  const add = (location: string): void => {
    if (!repo) return;
    const repos = byKey.get(location) ?? [];
    if (!repos.includes(repo)) repos.push(repo);
    byKey.set(location, repos);
  };
  for (const line of text.split('\n')) {
    const id = /^Repo ID\s*:\s*(\S+)\s*$/.exec(line);
    if (id) {
      repo = id[1]!;
      inKeys = false;
      continue;
    }
    const keys = /^\s+Keys\s*:\s*(\S+)\s*$/.exec(line);
    if (keys) {
      add(keys[1]!);
      inKeys = true;
      continue;
    }
    // Further keys of the same repository continue on their own lines, with no label.
    const more = inKeys ? /^\s+(\S+:\/\/\S+)\s*$/.exec(line) : null;
    if (more) add(more[1]!);
    else inKeys = false;
  }
  return byKey;
}

/** The repositories a transaction named when a package's signature check failed, in order. */
export function parseDnfFailedRepos(text: string): string[] {
  const repos: string[] = [];
  for (const match of text.matchAll(/OpenPGP check for package "[^"]*" .*?from repo "([^"]+)" has failed/g)) {
    if (!repos.includes(match[1]!)) repos.push(match[1]!);
  }
  return repos;
}

/**
 * `dnf5 needs-restarting`: exit 1 with "Reboot is required" when a core package changed since boot,
 * exit 0 otherwise. Any other outcome (the plugin missing, an error) says nothing either way.
 */
export function dnfNeedsReboot(code: number | null, text: string): boolean {
  return code === 1 && /Reboot is required/i.test(text);
}

/** The question dnf asks before a transaction, and again for each signing key. */
const YES_NO_PROMPT = /^Is this ok \[y\/N\]:$/;
/** Anything that ends like a question: a bracketed choice, a question mark or a colon. */
const QUESTION = /(\[[^\]]*\]:?|\?|:)$/;
/** A line that belongs to a signing-key question. Broad on purpose: a false match only means "no". */
const KEY_LINE = /OpenPGP key|GPG key|signing key|\bkey\s+0x[0-9A-Fa-f]+|Fingerprint\s*:/i;
/** A question already answered, as runCommand records it: the prompt followed by the reply. */
const ANSWERED = /\[[yY]\/[nN]\]/;

/**
 * Answer an upgrade's prompts in place of `-y`.
 *
 * - The transaction question ("Is this ok [y/N]:" right after the "Transaction Summary") gets yes,
 *   once. That is the upgrade the user asked for.
 * - A signing-key question gets no in `refuse` mode, which makes dnf abort the transaction before
 *   anything is installed. In `accept` mode a key import ("Importing OpenPGP key") gets yes; any
 *   other key question still gets no.
 * - Any other question gets no, in both modes: an unrecognised question (a new wording, another
 *   locale) must never be taken as permission.
 * - Output that is not a question gets null, so nothing is written.
 *
 * Only the lines since the previous answered question are read, so a summary still on screen from the
 * transaction question cannot make a later key question look like it.
 */
export function dnfAnswer(mode: SigningKeyPolicy): (tail: string, recent: string[]) => string | null {
  let transactionAnswered = false;
  return (tail, recent) => {
    const question = tail.trim();
    if (!QUESTION.test(question)) return null;

    let start = recent.length;
    while (start > 0 && !ANSWERED.test(recent[start - 1]!)) start--;
    const context = recent.slice(start);

    if (KEY_LINE.test(question) || context.some((line) => KEY_LINE.test(line))) {
      // Yes only to an import, never to another key question (removing an expired key, say).
      const importing = context.some((line) => /Importing OpenPGP key 0x/.test(line));
      return mode === 'accept' && importing && YES_NO_PROMPT.test(question) ? 'y\n' : 'n\n';
    }
    const isTransaction =
      YES_NO_PROMPT.test(question) && context.some((line) => /^Transaction Summary:?$/.test(line.trim()));
    if (isTransaction && !transactionAnswered) {
      transactionAnswered = true;
      return 'y\n';
    }
    return 'n\n';
  };
}
