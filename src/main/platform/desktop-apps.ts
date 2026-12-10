/**
 * desktop-apps.ts: which app launchers (.desktop files) can still start something.
 *
 * The Linux counterpart of the Windows shortcut census and the macOS bundle census, in the same record
 * shape so the same diff and notice serve all three. An entry is healthy when its `TryExec`, or else the
 * first word of `Exec`, resolves to an executable file. `lnk` is the .desktop file path, `target` the
 * resolved executable, or the bare program name when it did not resolve.
 */

import { constants as FS } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { ShortcutCensus, ShortcutRecord } from '../shortcuts.js';

export interface DesktopEntry {
  name: string;
  program: string;
}

/** The first word of an Exec line, honouring double quotes; field codes and leading `env VAR=...` are skipped. */
function programFromExec(exec: string): string | null {
  const words: string[] = [];
  // A word is any run of non-space characters and double-quoted segments, so FOO="a b" stays whole.
  const pattern = /(?:"(?:[^"\\]|\\.)*"|[^\s"])+/g;
  for (const word of exec.match(pattern) ?? []) {
    words.push(word.replace(/"((?:[^"\\]|\\.)*)"/g, '$1').replace(/\\(.)/g, '$1'));
  }

  let i = 0;
  const base = (w: string): string => w.slice(w.lastIndexOf('/') + 1);
  if (words[i] !== undefined && base(words[i]!) === 'env') {
    i += 1;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1;
  }
  while (i < words.length && /^%[A-Za-z%]$/.test(words[i]!)) i += 1;
  return words[i] ?? null;
}

/**
 * Name and launch program of one .desktop file, or null when it is Hidden or names nothing to run.
 * Only the `[Desktop Entry]` group counts; `[Desktop Action ...]` groups repeat Name and Exec.
 * `NoDisplay` entries are still counted: they are hidden from menus but still launchable.
 */
export function parseDesktopEntry(text: string): DesktopEntry | null {
  const fields = new Map<string, string>();
  let inMain = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inMain = line === '[Desktop Entry]';
      continue;
    }
    if (!inMain || line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!fields.has(key)) fields.set(key, line.slice(eq + 1).trim());
  }

  if (fields.get('Hidden')?.toLowerCase() === 'true') return null;
  const tryExec = fields.get('TryExec');
  const exec = fields.get('Exec');
  const program = tryExec ? tryExec : exec ? programFromExec(exec) : null;
  if (!program) return null;
  return { name: fields.get('Name') || '', program };
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, FS.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The executable a program name resolves to: itself when it has a slash, else the first match on the path. */
async function resolveProgram(program: string, pathDirs: string[]): Promise<string | null> {
  if (program.includes('/')) return (await isExecutableFile(program)) ? program : null;
  for (const dir of pathDirs) {
    const candidate = join(dir, program);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

async function inspect(file: string, pathDirs: string[]): Promise<ShortcutRecord | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  const entry = parseDesktopEntry(text);
  if (!entry) return null;
  const name = entry.name || file.slice(file.lastIndexOf('/') + 1).replace(/\.desktop$/i, '');
  const resolved = await resolveProgram(entry.program, pathDirs);
  return { lnk: file, name, target: resolved ?? entry.program, ok: resolved !== null };
}

/** Census every `.desktop` file directly inside the given folders. Missing folders and bad files are skipped. */
export async function takeDesktopCensusIn(dirs: string[], pathDirs: string[]): Promise<ShortcutCensus> {
  const census: ShortcutCensus = new Map();
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    const files = names.filter((n) => n.endsWith('.desktop')).sort().map((n) => join(dir, n));
    const records = await Promise.all(files.map((f) => inspect(f, pathDirs)));
    for (const r of records) if (r) census.set(r.lnk, r);
  }
  return census;
}
