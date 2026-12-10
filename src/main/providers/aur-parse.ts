/**
 * providers/aur-parse.ts: the AUR helpers' command lines and output, and the answers to yay's questions.
 *
 * Kept apart from aur.ts, which talks to the platform, so that this file has no Electron dependency:
 * `scripts/check-aur-keys.mjs` loads it to prove the signing-key setting inside a CachyOS container.
 *
 * Every flag and format here was settled against paru 2.2.1 and yay 13.1.0 (libalpm 16.0.1, pacman
 * 7.1.0) with `LC_ALL=C`, from their `--help`, their man pages and captured runs; the fixtures are
 * `tests/fixtures/aur-*.txt`.
 *
 * Two kinds of key can be asked for during an AUR upgrade, and both helpers accept both by themselves
 * under `--noconfirm`:
 *
 * - A pacman keyring key, for a repository package the AUR package depends on. The helper installs it
 *   with `sudo pacman -S --noconfirm`, and pacman's import question defaults to yes. `--ask=64` makes
 *   pacman invert the default answer of exactly that question (ALPM_QUESTION_IMPORT_KEY is 1 << 6), and
 *   both helpers pass it through to every pacman they run, so the key is declined and nothing installs.
 * - A source signing key, from a PKGBUILD's `validpgpkeys`, imported into the user's own GnuPG keyring.
 *   paru's `--nopgpfetch` stops that. yay 13.1.0 has no such switch that works: it accepts
 *   `--pgpfetch=false` but never reads the setting, and imports under `--noconfirm` regardless. So in
 *   refuse mode yay runs without `--noconfirm`, and `aurAnswer` answers its questions: no to its key
 *   import, the default to everything else.
 */

import type { SigningKeyPolicy } from '../../shared/types.js';
import { parsePacmanKeyQuestions, type PacmanKeyQuestion } from './pacman-parse.js';

/** Every helper command runs in the C locale, so its listings and questions read the same everywhere. */
export const AUR_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C' };

export type AurHelper = 'paru' | 'yay';

/** What the log says before an AUR upgrade starts (spec 5.4: one password prompt per install step). */
export const AUR_PASSWORD_NOTE = 'AUR installs may ask for your password more than once.';

/** The AUR-only outdated listing, the same spelling for both helpers. */
export function aurOutdatedArgs(): string[] {
  return ['-Qua'];
}

/** pacman's `--ask` bit for "Import PGP key ...?": set, pacman answers that question no. */
const DECLINE_PACMAN_KEYS = '--ask=64';

/**
 * The upgrade of exactly the named AUR packages, as the user, with `sudo` replaced by pkexec.
 *
 * - `-S --aur --needed <names>`: AUR targets only (repository packages only as their dependencies),
 *   and a name already up to date is skipped, which keeps a retry from rebuilding it (yay's names
 *   carry an `aur/` prefix, see below). Never `-y`: the
 *   repositories are not synced here, which would be a partial upgrade.
 * - `--sudo <pkexec>`: the helper runs each install step as `<pkexec> pacman ...`; pkexec resolves the
 *   bare `pacman` on PATH. The sudo loop is switched off, since pkexec has no `-v` to loop on.
 * - No review: AUR rows are chosen deliberately, and an unattended run cannot show a PKGBUILD.
 * - refuse: `--ask=64`, and paru's `--nopgpfetch`; yay runs without `--noconfirm` (see the file comment).
 *   accept: `--pgpfetch`, which imports a source key the build needs, and pacman's own default.
 */
export function aurUpgradeArgs(helper: AurHelper, mode: SigningKeyPolicy, pkexec: string, names: readonly string[]): string[] {
  const head = ['-S', '--aur', '--needed'];
  if (helper === 'paru') {
    const keys = mode === 'refuse' ? [DECLINE_PACMAN_KEYS, '--nopgpfetch'] : ['--pgpfetch'];
    return [...head, '--noconfirm', '--skipreview', '--nosudoloop', ...keys, '--sudo', pkexec, '--', ...names];
  }
  // yay reads its boolean options as `--name=<bool>`; the three menus are answered up front.
  const menus = ['--answerclean', 'None', '--answerdiff', 'None', '--answeredit', 'None', '--sudoloop=false'];
  const keys = mode === 'refuse' ? [DECLINE_PACMAN_KEYS] : ['--noconfirm', '--pgpfetch'];
  // yay 13.1.0 resolves a bare name against the repositories despite `--aur`: `pfetch` became the
  // repository's pfetch-rs, which provides it. `aur/<name>` names the AUR package itself.
  return [...head, ...keys, ...menus, '--sudo', pkexec, '--', ...names.map((name) => `aur/${name}`)];
}

/** Does this mode need `aurAnswer` (yay asked one question at a time) rather than `--noconfirm`? */
export function aurNeedsAnswers(helper: AurHelper, mode: SigningKeyPolicy): boolean {
  return helper === 'yay' && mode === 'refuse';
}

export interface AurUpdate {
  name: string;
  current: string;
  /** A version, or `latest-commit` for a development package paru found a newer commit for. */
  available: string;
}

/**
 * `paru -Qua` and `yay -Qua`: one `name old -> new` per line. paru marks an IgnorePkg row `[ignored]`
 * (left out, since the helper will not upgrade it; yay omits such rows itself); yay appends the age of
 * the AUR change in brackets (`[183d4h]`), which is dropped.
 */
export function parseAurOutdated(text: string): AurUpdate[] {
  const rows: AurUpdate[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\S+) (\S+) -> (\S+)(?:\s+\[([^\]]*)\])?\s*$/.exec(line);
    if (!match || match[4] === 'ignored') continue;
    rows.push({ name: match[1]!, current: match[2]!, available: match[3]! });
  }
  return rows;
}

/**
 * yay's source-key question, as yay 13.1.0 prints it (`OperationInfo`: `:: ` prefix). Matched without the
 * prefix too: a stray "n" can only stop a run, never accept a key.
 */
const YAY_IMPORT = /^(::\s+)?Import\?\s*\[Y\/n\]$/;
/** Any other question about a key, however it is worded. Broad on purpose: a false match only means "no". */
const KEY_QUESTION = /\b(Open)?PGP\b|\bGPG\b|signing key|\bkey\s+(0x)?[0-9A-Fa-f]{8,}/i;
/**
 * yay's other yes/no questions during `-S`, each as yay 13.1.0 prints it (`ContinueTask`: `:: <text>
 * [Y/n]`). Read from its source: make dependencies (preparer.go), after a diff (diff_menu.go,
 * edit_menu.go), an architecture mismatch (sync.go).
 */
const YAY_QUESTION = /^::\s+(Remove make dependencies after install|Proceed with install|Try to build them anyway)\?\s*\[[Yy]\/[Nn]\]$/;
/** yay's input line: `==> `, after the line that says what it reads (`GetInput`). */
const YAY_INPUT = /^==>$/;
/** The lines yay prints just before its input line: a menu, the packages to exclude, or a provider. */
const YAY_INPUT_FOR = /^(==>\s+)?(\[N\]one \[A\]ll|Packages to exclude|Enter a number \(default=\d+\):)/;

/**
 * Answer yay's questions in signing-key refuse mode, in place of `--noconfirm`. Only that mode installs
 * an answerer (`aurNeedsAnswers`): every other mode runs with `--noconfirm` and stdin closed.
 *
 * - yay's `:: Import? [Y/n]`, and any question that mentions a key, gets "n": the build then fails at
 *   makepkg's signature check, before anything is installed.
 * - yay's own questions, recognised by their exact text, get a bare newline: the default, the answer
 *   `--noconfirm` would give (no to removing make dependencies, yes to continuing). So does yay's `==>`
 *   input line when the line before it is one yay prints for that input (the first provider, no
 *   packages excluded, no menu entries).
 * - Anything else gets null, so nothing is written. That includes pacman's questions: `--ask` makes
 *   pacman answer itself, so it never reads, and a newline written for it would sit in the pipe until
 *   yay's next read, which could be `Import? [Y/n]`, whose default is yes. An unrecognised question
 *   waits for Cancel or the timeout instead, which accepts nothing.
 */
export function aurAnswer(): (tail: string, recent: string[]) => string | null {
  return (tail, recent) => {
    const question = tail.trim();
    if (YAY_IMPORT.test(question) || (/\[[Yy]\/[Nn]\]:?$/.test(question) && KEY_QUESTION.test(question))) return 'n\n';
    if (YAY_QUESTION.test(question)) return '\n';
    const before = recent.at(-1)?.trim() ?? '';
    if (YAY_INPUT.test(question) && YAY_INPUT_FOR.test(before)) return '\n';
    return null;
  };
}

// ── reading the upgrade's transcript ────────────────────────────────────────────────────────────

export interface AurSourceKey {
  /** The key as gpg or makepkg named it (16 hex digits). */
  id: string;
  /** The full fingerprint, when the helper listed it before importing. */
  fingerprint: string | null;
  /** The key's user id, when gpg showed one. */
  user: string;
  /** The package that needs it, when the transcript says. */
  pkg: string | null;
}

/**
 * The keys a helper lists before importing them, by fingerprint, with the package that wants each:
 * paru `     <fingerprint> wanted by: <pkg>-<version>`, yay ` -> <fingerprint>, required by: <pkg>`.
 */
function listedSourceKeys(text: string): { fingerprint: string; pkg: string }[] {
  const listed: { fingerprint: string; pkg: string }[] = [];
  for (const match of text.matchAll(/^\s*(?:-> )?([0-9A-Fa-f]{40}),? (?:wanted|required) by: (\S+)\s*$/gm)) {
    listed.push({ fingerprint: match[1]!.toUpperCase(), pkg: match[2]! });
  }
  return listed;
}

/** `gpg: key <id>: public key "<user>" imported`: a source key the helper imported into the user's keyring. */
export function parseAurImportedSourceKeys(text: string): AurSourceKey[] {
  const keys: AurSourceKey[] = [];
  const listed = listedSourceKeys(text);
  for (const match of text.matchAll(/^gpg: key ([0-9A-Fa-f]+): public key "(.*)" imported\s*$/gm)) {
    const id = match[1]!.toUpperCase();
    const found = listed.find((key) => key.fingerprint.endsWith(id));
    if (!keys.some((key) => key.id === id)) {
      keys.push({ id, fingerprint: found?.fingerprint ?? null, user: match[2]!, pkg: found?.pkg ?? null });
    }
  }
  return keys;
}

/** makepkg's `FAILED (unknown public key <id>)`: a source the keyring cannot verify, with the package being made. */
export function parseAurMissingSourceKeys(text: string): AurSourceKey[] {
  const keys: AurSourceKey[] = [];
  let pkg: string | null = null;
  for (const line of text.split('\n')) {
    const making = /^==> Making package: (\S+) /.exec(line);
    if (making) pkg = making[1]!;
    const missing = /FAILED \(unknown public key ([0-9A-Fa-f]+)\)/.exec(line);
    if (!missing) continue;
    const id = missing[1]!.toUpperCase();
    if (!keys.some((key) => key.id === id)) keys.push({ id, fingerprint: null, user: '', pkg });
  }
  return keys;
}

/**
 * The pacman keyring keys a transcript asked about. Under `--noconfirm` and `--ask` pacman prints its
 * question with no reply, so whether a key was imported follows from the mode: in accept mode the
 * answer is pacman's default, yes (and `imported` is pacman-parse's reading); in refuse mode `--ask=64`
 * declined every one.
 */
export function parseAurPacmanKeys(text: string, mode: SigningKeyPolicy): AurPacmanKey[] {
  const repos = pacmanKeyRepositories(text);
  return parsePacmanKeyQuestions(text).map((key) => ({
    ...key,
    ...(mode === 'accept' ? {} : { answer: 'no' as const, imported: false }),
    repos: repos.get(key.id) ?? [],
  }));
}

export interface AurPacmanKey extends PacmanKeyQuestion {
  /** The repositories of the packages in the transaction that asked for the key (`extra`). */
  repos: string[];
}

/**
 * For each key pacman asked about, the repositories of the packages in that transaction: pacman's
 * table (`Package (1) ...`, then `extra/cowsay  3.8.4-1 ...`) comes before its questions. pacman names
 * no package in the question itself, so these are the candidates, usually one.
 */
function pacmanKeyRepositories(text: string): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  let repos: string[] = [];
  for (const line of text.split('\n')) {
    if (/^Package \(\d+\)/.test(line)) repos = [];
    const row = /^([a-z0-9][a-z0-9._-]*)\/\S+\s+\S/.exec(line);
    if (row && !repos.includes(row[1]!)) repos.push(row[1]!);
    const question = /^:: Import PGP key ([0-9A-Fa-f]+)/.exec(line.trim());
    if (question) byKey.set(question[1]!.toUpperCase(), [...repos]);
  }
  return byKey;
}

/** pacman's refusal after a declined key: nothing in that transaction was installed. */
export function aurPacmanKeyRefused(text: string): boolean {
  return /^error: required key missing from keyring/m.test(text);
}
