/**
 * providers/pacman-parse.ts: reading pacman's output, and answering its questions during an upgrade.
 *
 * Kept apart from pacman.ts, which talks to the platform, so that this file has no Electron dependency:
 * `scripts/check-pacman-keys.mjs` loads it to prove the signing-key answers inside Arch and CachyOS
 * containers.
 *
 * Every format here was settled against output captured from pacman 7.1.0 and pacman-contrib 1.13.1
 * with `LC_ALL=C`; the fixtures are `tests/fixtures/pacman-*.txt`.
 */

import { createHash } from 'node:crypto';
import type { SigningKeyPolicy } from '../../shared/types.js';

/** Every pacman command runs in the C locale, so its questions and listings read the same everywhere. */
export const PACMAN_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C' };

/**
 * The upgrade, whole and nothing else. pacman supports only full upgrades: no package names (a partial
 * upgrade) and never `-Sy` without `-u`. No `--noconfirm` either: `pacmanAnswer` answers each question,
 * so a signing key is never accepted by a blanket yes.
 */
export function pacmanUpgradeArgs(): string[] {
  return ['-Syu'];
}

/**
 * The scan's own sync, as `fakeroot -- <these>`: what checkupdates does, into the private directory,
 * never pacman's own databases. pacman refuses `-Sy` to an unprivileged user, hence fakeroot; and
 * Landlock cannot be applied under fakeroot, hence `--disable-sandbox-filesystem`, as checkupdates has.
 */
export function pacmanSyncArgs(pacman: string, dbPath: string): string[] {
  return ['--', pacman, '-Sy', '--disable-sandbox-filesystem', '--dbpath', dbPath, '--logfile', '/dev/null'];
}

/** What `-Syu` would upgrade, read from the private copy the scan synced. */
export function pacmanQueryArgs(dbPath: string): string[] {
  return ['-Qu', '--dbpath', dbPath];
}

export interface PacmanUpdate {
  name: string;
  current: string;
  available: string;
}

/**
 * `checkupdates`, or `pacman -Qu`: one `name old -> new` per line. A row pacman marks `[ignored]`
 * (IgnorePkg, IgnoreGroup) is left out, as checkupdates itself does, since `-Syu` will not touch it.
 */
export function parseCheckupdates(text: string): PacmanUpdate[] {
  const rows: PacmanUpdate[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\S+) (\S+) -> (\S+)\s*$/.exec(line);
    if (match) rows.push({ name: match[1]!, current: match[2]!, available: match[3]! });
  }
  return rows;
}

/**
 * A short stable digest of a set of `name=version` pairs, in any order: sha256 of the sorted pairs, the
 * first 12 hex digits.
 */
function digest(pairs: string[]): string {
  return createHash('sha256').update([...pairs].sort().join('\n')).digest('hex').slice(0, 12);
}

/** What a skip of this upgrade records: exactly which versions it would install. */
export function pacmanSkipToken(rows: readonly PacmanUpdate[]): string {
  return digest(rows.map((row) => `${row.name}=${row.available}`));
}

/** What is installed now, for the packages this upgrade would change. */
export function pacmanStateToken(rows: readonly PacmanUpdate[]): string {
  return digest(rows.map((row) => `${row.name}=${row.current}`));
}

/**
 * Packages whose new version only takes effect after a restart: the kernels (Arch's, the real-time and
 * xanmod ones, CachyOS's flavours; not their -headers or -docs), systemd, glibc, microcode.
 */
const NEEDS_RESTART =
  /^(?!.*-(headers|docs)$)(linux(-lts|-zen|-hardened|-rt(-lts)?|-xanmod(-[a-z0-9]+)*|-cachyos(-[a-z0-9]+)*)?|systemd|glibc|.+-ucode)$/;

export function pacmanNeedsRestart(names: readonly string[]): boolean {
  return names.some((name) => NEEDS_RESTART.test(name));
}

/** The packages a transcript shows pacman installing or upgrading, in order. */
export function parsePacmanChanged(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/^(?:upgrading|installing|reinstalling|downgrading) (\S+)\.\.\.\s*$/gm)) {
    names.push(match[1]!);
  }
  return names;
}

export interface PacmanKeyQuestion {
  /** The key as pacman named it: a 16-digit key id inside a transaction, a full fingerprint while syncing. */
  id: string;
  /** The key's user id, when pacman showed one. */
  user: string;
  /** The repository whose signed database needed the key, when pacman said (only while syncing). */
  repo: string | null;
  answer: 'yes' | 'no';
  /** Answered yes, and pacman did not then report that the import failed. */
  imported: boolean;
}

/**
 * The import question as it appears in a transcript: `:: Import PGP key <id>, "<user>"? [Y/n]` inside a
 * transaction, `:: Import PGP key <fingerprint>? [Y/n]` for a signed database, followed by the reply
 * runCommand recorded (nothing for a bare newline).
 */
const IMPORT_LINE = /^:: Import PGP key ([0-9A-Fa-f]+)(?:, "(.*)")?\?\s*\[Y\/n\](?:\s+(\S+))?\s*$/;
/** What pacman prints when an accepted import did not happen. It prints nothing when one does. */
const IMPORT_FAILED = /could not be imported|could not be looked up remotely|keyring is not writable/;

/**
 * Every key pacman asked to import, in order, one entry per key. pacman confirms a successful import
 * only by going on without an error, so a key counts as imported when it was answered yes and no
 * failure was reported before the next key question or the end of the transcript.
 */
export function parsePacmanKeyQuestions(text: string): PacmanKeyQuestion[] {
  const lines = text.split('\n');
  const unknown = parsePacmanUnknownKeys(text);
  const byId = new Map<string, PacmanKeyQuestion>();
  lines.forEach((line, index) => {
    const match = IMPORT_LINE.exec(line.trim());
    if (!match) return;
    const id = match[1]!.toUpperCase();
    const reply = match[3] ?? '';
    const answer: PacmanKeyQuestion['answer'] = reply === '' || /^y(es)?$/i.test(reply) ? 'yes' : 'no';
    let end = lines.length;
    for (let next = index + 1; next < lines.length; next++) {
      if (IMPORT_LINE.test(lines[next]!.trim())) {
        end = next;
        break;
      }
    }
    const failed = lines.slice(index + 1, end).some((after) => IMPORT_FAILED.test(after));
    const question: PacmanKeyQuestion = {
      id,
      user: match[2] ?? '',
      repo: unknown.find((key) => key.id === id)?.repo ?? null,
      answer,
      imported: answer === 'yes' && !failed,
    };
    const seen = byId.get(id);
    // A database key is asked about twice when declined (loading, then syncing); one entry, and an
    // import on either asking counts.
    if (!seen || (question.imported && !seen.imported)) byId.set(id, question);
  });
  return [...byId.values()];
}

/** `error: <repo>: key "<fingerprint>" is unknown`: a signed database whose key the keyring lacks. */
export function parsePacmanUnknownKeys(text: string): { repo: string; id: string }[] {
  const keys: { repo: string; id: string }[] = [];
  for (const match of text.matchAll(/^error: (\S+): key "([0-9A-Fa-f]+)" is unknown\s*$/gm)) {
    const key = { repo: match[1]!, id: match[2]!.toUpperCase() };
    if (!keys.some((known) => known.repo === key.repo && known.id === key.id)) keys.push(key);
  }
  return keys;
}

/** A database lock held by another pacman (or a stale `db.lck`). */
export function pacmanLockHeld(text: string): boolean {
  return /unable to lock database/.test(text);
}

/** How every pacman question ends: a yes/no choice, or a numbered choice with its default. */
const QUESTION = /(\[[Yy]\/[Nn]\]|\(default=[^)]*\):)$/;
/** pacman's question for a key the keyring lacks. Its default is yes. */
const IMPORT_KEY = /Import PGP key .*\?\s*\[Y\/n\]$/;
/** Any other question about a key, however it is worded. Broad on purpose: a false match only means "no". */
const KEY_QUESTION = /\b(Open)?PGP\b|\bGPG\b|signing key|\bkey\s+(0x)?[0-9A-Fa-f]{8,}/i;

/**
 * Answer an upgrade's questions in place of `--noconfirm`.
 *
 * - `refuse`: a key import gets "n", and so does any other question that mentions a key. pacman then
 *   stops before installing anything ("no packages were upgraded", or the sync fails).
 * - Every other question gets a bare newline, which pacman reads as its own default, exactly the
 *   answer `--noconfirm` would give: yes to the transaction and to replacements, no to removing a
 *   conflicting package, the first provider.
 * - `accept`: a bare newline for everything, key imports included (their default is yes).
 * - Output that does not end like a question gets null, so nothing is written. This matters: pacman
 *   reads its answers from the pipe line by line, so a newline written at the wrong moment would wait
 *   there and answer the next question, which could be a key import.
 */
export function pacmanAnswer(mode: SigningKeyPolicy): (tail: string, recent: string[]) => string | null {
  return (tail) => {
    const question = tail.trim();
    if (!QUESTION.test(question)) return null;
    if (mode === 'refuse' && (IMPORT_KEY.test(question) || KEY_QUESTION.test(question))) return 'n\n';
    return '\n';
  };
}
