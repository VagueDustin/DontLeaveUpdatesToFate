/**
 * pip, Python packages, once per interpreter.
 *
 * This is the only multi-environment provider. A Windows box commonly has several Pythons (this one
 * has 3.14, 3.13 and 3.10), and "pip" on PATH is whichever happens to be first. Reporting only that
 * one would silently hide most of the machine, so every interpreter the launcher knows about is
 * enumerated and scanned, and each package is tagged with the interpreter it belongs to.
 *
 * Interpreters are always invoked as `<python.exe> -m pip` rather than through a `pip.exe` shim: the
 * shim hard-codes the interpreter path it was generated for and breaks after a Python upgrade, while
 * `-m pip` is correct by construction.
 */

import { readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import type { ProviderEnvironment, UpdateItem } from '../../shared/types.js';
import type { CommandResult } from '../exec.js';
import { runCommand, type CommandResult as Result } from '../exec.js';
import { isDistroPath, managedByWording, notListedLine, systemManager, type SystemManager } from '../platform/distro.js';
import { platform } from '../platform/index.js';
import { pathExists, pathFor } from '../paths.js';
import { parseLooseJson } from '../text.js';
import { buildItem, locate, probeVersion, run, scanFailed } from './util.js';
import { NOT_FOUND, type ProbeResult, type Provider } from './types.js';

/**
 * Ask an interpreter where each installed distribution actually lives.
 *
 * Handed to `python -` on STDIN rather than `python -c "…"`, because the argument validator in
 * `exec.ts` refuses spaces and quotes (correctly) and a temp file would break on a username with a
 * space in it. One process per interpreter, 150-350ms each on this machine, versus the ~200 processes
 * `pip show` would need for the same answer.
 *
 * The candidate order matters. `torch` lists `functorch` first in its `top_level.txt`, so taking the
 * first entry reports the wrong folder; the distribution's own name is tried before the manifest, and
 * the manifest is sorted to put a matching entry first. A single-module distribution (`six.py`) has no
 * folder at all, and pointing at the file is more use than pointing at `site-packages`.
 */
const LOCATE_SCRIPT = `import json, os, sys
out = {}
try:
    from importlib.metadata import distributions
except Exception:
    distributions = None
if distributions is not None:
    for dist in distributions():
        try:
            name = (dist.metadata['Name'] or '').strip()
            if not name:
                continue
            key = name.lower().replace('_', '-').replace('.', '-')
            if key in out:
                continue
            info = getattr(dist, '_path', None)
            if info is None:
                continue
            base = os.path.dirname(str(info))
            norm = name.replace('-', '_')
            tops = []
            try:
                text = dist.read_text('top_level.txt') or ''
                tops = [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith('_')]
            except Exception:
                pass
            tops.sort(key=lambda t: 0 if t.lower() == norm.lower() else 1)
            found = base
            for cand in [name, norm] + tops:
                full = os.path.join(base, cand)
                if os.path.isdir(full):
                    found = full
                    break
                if os.path.isfile(full + '.py'):
                    found = full + '.py'
                    break
            out[key] = found
        except Exception:
            pass
sys.stdout.write(json.dumps(out))
`;

/** pip's own normalisation, so `Pygments`, `typing_inspection` and `python.engineio` all key alike. */
export function distributionKey(name: string): string {
  return name.trim().toLowerCase().replace(/[_.]/g, '-');
}

/** Run the locator against one interpreter. Failure is silent, locations are decoration. */
async function readLocations(
  python: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  try {
    const result = await runCommand({
      file: python,
      args: ['-'],
      input: LOCATE_SCRIPT,
      timeoutMs: Math.min(timeoutMs, 45_000),
      // Cancelling a scan must take these with it: they are started for every interpreter at once and
      // would otherwise outlive the scan that asked for them.
      signal,
    });
    if (result.code !== 0) return found;
    const parsed = parseLooseJson<Record<string, unknown>>(result.stdout);
    if (!parsed || typeof parsed !== 'object') return found;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.length > 0) found.set(distributionKey(key), value);
    }
  } catch {
    /* an interpreter that will not answer simply contributes no locations */
  }
  return found;
}

/**
 * Which of these upgrades would break something else installed in the same Python.
 *
 * `pip list --outdated` compares each package with PyPI and nothing else, so it offers mpmath 1.4.1
 * to a Python whose sympy requires `mpmath<1.4`. `pip install --upgrade mpmath` then does it, prints
 * "sympy requires mpmath<1.4 ... which is incompatible" and exits 0. A full run upgraded albucore past
 * albumentations' pin that way, and moved safehttpx and tomlkit past gradio's, which upgrading gradio
 * moved back, so they were offered again on the next scan, for ever.
 *
 * pip's own vendored `packaging` does the version arithmetic, so there is no PEP 440 to get wrong
 * here. The candidate versions travel as base64 inside the program because they come from PyPI.
 *
 * shortcut: only the newest version is tested, so a package is held even when an older release
 * between the installed one and the limit would be fine (tomlkit 0.13 held although gradio allows
 * 0.14). Upgrade to offering the highest allowed version if held rows start to pile up; that needs
 * the full version list from PyPI for each one.
 */
const CONSTRAINT_SCRIPT = (latest: Record<string, string>): string => `import base64, json, sys
latest = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(latest)).toString('base64')}'))
out = {}
try:
    from importlib.metadata import distributions
    from pip._vendor.packaging.markers import default_environment
    from pip._vendor.packaging.requirements import Requirement
    from pip._vendor.packaging.utils import canonicalize_name
    env = dict(default_environment())
    env['extra'] = ''
    for dist in distributions():
        for line in dist.requires or []:
            try:
                req = Requirement(line)
                name = canonicalize_name(req.name)
                if name not in latest or name in out:
                    continue
                if req.marker is not None and not req.marker.evaluate(env):
                    continue
                if not req.specifier.contains(latest[name], prereleases=True):
                    out[name] = (dist.metadata['Name'] or '?') + ' needs ' + req.name + str(req.specifier)
            except Exception:
                pass
except Exception:
    pass
sys.stdout.write(json.dumps(out))
`;

/** Distribution key to the reason it must stay where it is, e.g. `sympy needs mpmath<1.4`. */
async function readConstraints(
  python: string,
  latest: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  if (Object.keys(latest).length === 0) return held;
  try {
    const result = await runCommand({
      file: python,
      args: ['-'],
      input: CONSTRAINT_SCRIPT(latest),
      timeoutMs: Math.min(timeoutMs, 45_000),
      signal,
    });
    const parsed = result.code === 0 ? parseLooseJson<Record<string, unknown>>(result.stdout) : null;
    for (const [key, value] of Object.entries(parsed ?? {})) {
      if (typeof value === 'string' && value.length > 0) held.set(distributionKey(key), value);
    }
  } catch {
    /* an interpreter that will not answer holds nothing back, which is how it behaved before */
  }
  return held;
}

interface PipOutdated {
  name: string;
  version: string;
  latest_version: string;
  latest_filetype?: string;
}

/** `py -0p` prints ` -V:3.14 *        C:\Python314\python.exe` per installed interpreter. */
const LAUNCHER_ROW = /^\s*-V:(\S+)\s*\*?\s+(.+?)\s*$/;

export function parseLauncherList(lines: string[]): Array<{ tag: string; path: string }> {
  const found: Array<{ tag: string; path: string }> = [];
  for (const line of lines) {
    const match = LAUNCHER_ROW.exec(line);
    if (!match) continue;
    const tag = match[1]!;
    const path = match[2]!.trim();
    // Store-provided entries sometimes list no path at all.
    if (!path || !/\.exe$/i.test(path)) continue;
    found.push({ tag, path });
  }
  return found;
}

/**
 * An interpreter outside the user profile writes to a machine-wide `site-packages`, so upgrading it
 * needs an elevated process. Surfacing that in the label is cheaper than letting the user discover
 * it through an "Access is denied" traceback.
 */
function isSystemWide(path: string): boolean {
  const home = normalize(homedir()).toLowerCase();
  const target = normalize(path).toLowerCase();
  return !target.startsWith(home.endsWith(sep) ? home : home + sep);
}

// ── macOS interpreter discovery ────────────────────────────────────────────────────────────────

const PYTHON_NAME = /^python3(?:\.(\d+))?$/;

async function executablesIn(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((n) => PYTHON_NAME.test(n)).map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * Every Python on a Mac: `python3` and `python3.N` on PATH, Homebrew's `opt/python@*`, and uv-managed
 * installs. A Mac has no `py` launcher to ask, so the places are searched directly. Duplicates (a
 * `python3` symlink to `python3.12`) collapse by real path; tags say where each came from.
 */
export async function macInterpreterCandidates(
  pathDirs: string[],
  brewPrefix: string | null,
  uvPythonDir: string | null,
): Promise<Array<{ tag: string; path: string; real: string }>> {
  const sources: Array<{ prefix: string; paths: string[] }> = [{ prefix: '', paths: [] }];
  for (const dir of pathDirs) sources[0]!.paths.push(...(await executablesIn(dir)));

  if (brewPrefix) {
    const opt = join(brewPrefix, 'opt');
    const formulae = await readdir(opt).catch(() => [] as string[]);
    const paths: string[] = [];
    for (const f of formulae.filter((n) => n.startsWith('python@'))) paths.push(...(await executablesIn(join(opt, f, 'bin'))));
    sources.push({ prefix: 'brew-', paths });
  }
  if (uvPythonDir) {
    const installs = await readdir(uvPythonDir).catch(() => [] as string[]);
    const paths: string[] = [];
    for (const i of installs) paths.push(...(await executablesIn(join(uvPythonDir, i, 'bin'))));
    sources.push({ prefix: 'uv-', paths });
  }

  const seen = new Set<string>();
  const tags = new Set<string>();
  const out: Array<{ tag: string; path: string; real: string }> = [];
  for (const { prefix, paths } of sources) {
    // Versioned names first, so the kept path for a duplicate is `python3.12`, not `python3`.
    paths.sort((a, b) => b.length - a.length);
    for (const path of paths) {
      const real = await realpath(path).catch(() => path);
      if (seen.has(real)) continue;
      seen.add(real);
      const minor = PYTHON_NAME.exec(real.slice(real.lastIndexOf('/') + 1))?.[1];
      let tag = `${prefix}${minor ? `3.${minor}` : 'default'}`;
      for (let n = 2; tags.has(tag); n++) tag = `${prefix}${minor ? `3.${minor}` : 'default'}-${n}`;
      tags.add(tag);
      out.push({ tag, path, real });
    }
  }
  return out;
}

/**
 * Without the Command Line Tools, `/usr/bin/python3` is a stub whose only job is to show Apple's
 * "install developer tools" dialog. Running it to probe pip would pop that dialog on every launch.
 */
export function skipAppleStub(path: string, developerToolsInstalled: boolean): boolean {
  return path.startsWith('/usr/bin/') && !developerToolsInstalled;
}

async function developerToolsInstalled(): Promise<boolean> {
  return (
    (await pathExists('/Library/Developer/CommandLineTools/usr/bin/python3')) ||
    (await pathExists('/Applications/Xcode.app/Contents/Developer/usr/bin/python3'))
  );
}

/**
 * Who owns an interpreter, when it is not the user. PEP 668's EXTERNALLY-MANAGED marker means pip must
 * not install into it; Apple's Python is the system's whether or not it carries one.
 */
export function managedBy(
  interpreter: string,
  hasMarker: boolean,
  brewPrefix: string | null,
  uvPythonDir: string | null,
): string | null {
  if (interpreter.startsWith('/usr/bin/') || interpreter.startsWith('/Library/Developer/CommandLineTools/')) {
    return 'Managed by the system';
  }
  if (!hasMarker) return null;
  if (brewPrefix && interpreter.startsWith(`${brewPrefix}/`)) return 'Managed by Homebrew';
  if (uvPythonDir && interpreter.startsWith(`${uvPythonDir}/`)) return 'Managed by uv';
  return 'Managed by another tool';
}

/** `Python 3.12 · uv`, `Python 3.13 · Homebrew`, `Python 3.9 · system`, `Python 3.11 · user`. */
export function macEnvironmentLabel(candidate: { tag: string; path: string; real?: string }): string {
  // uv keeps more than one patch of a minor, so its Pythons are named by full version.
  const uvVersion = candidate.tag.startsWith('uv-')
    ? /cpython-(\d+\.\d+\.\d+)/.exec(candidate.real ?? candidate.path)?.[1]
    : undefined;
  const version = uvVersion ?? candidate.tag.replace(/^(brew|uv)-/, '').replace(/-\d+$/, '');
  const where = candidate.tag.startsWith('brew-')
    ? 'Homebrew'
    : candidate.tag.startsWith('uv-')
      ? 'uv'
      : candidate.path.startsWith('/usr/bin/')
        ? 'system'
        : 'user';
  return version === 'default' ? `Python (${where})` : `Python ${version} · ${where}`;
}

// ── Linux ownership ────────────────────────────────────────────────────────────────────────────

/** Every Python on Linux: `python3` and `python3.N` on PATH, and uv-managed installs. */
export function linuxInterpreterCandidates(
  pathDirs: string[],
  uvPythonDir: string | null,
): Promise<Array<{ tag: string; path: string; real: string }>> {
  return macInterpreterCandidates(pathDirs, null, uvPythonDir);
}

/** What pip says to a user-site row on a Python that carries PEP 668's marker. */
export const PEP_668_REASON = "pip is blocked on this system's Python (PEP 668).";

/**
 * Who owns an interpreter, when it is not the user. A Python under /usr belongs to the distro whether
 * or not it carries the marker (Fedora's does not); elsewhere the marker decides, as on macOS.
 */
export function linuxManagedBy(
  interpreter: string,
  hasMarker: boolean,
  manager: SystemManager | null,
  uvPythonDir: string | null = null,
): string | null {
  if (isDistroPath(interpreter)) return managedByWording(manager);
  if (!hasMarker) return null;
  if (uvPythonDir && interpreter.startsWith(`${uvPythonDir}/`)) return 'Managed by uv';
  return 'Managed by another tool';
}

/**
 * Why a package in a distro Python must stay where it is, or null when pip may upgrade it.
 *
 * The user site (`~/.local`) is the user's: pip upgrades there with `--user`, unless the Python carries
 * the PEP 668 marker, which refuses `--user` too and which the app never overrides. Everything else in
 * the Python is the distro's.
 */
export function linuxPipHold(input: {
  interpreter: string;
  hasMarker: boolean;
  manager: SystemManager | null;
  location: string | null;
  userSite: string | null;
}): string | null {
  if (!isDistroPath(input.interpreter)) return null;
  if (!isInUserSite(input.location, input.userSite)) return linuxManagedBy(input.interpreter, input.hasMarker, input.manager);
  return input.hasMarker ? PEP_668_REASON : null;
}

/**
 * The distro path of a Linux interpreter, or null when it is not the distro's. Its PATH entry is not
 * enough: /usr/local/bin/python3 can be a link to /usr/bin/python3.13, which is still the distro's
 * Python. So the real path is checked as well, and whichever is under /usr is returned.
 *
 * A virtual environment's `bin/python` is also a link to the distro's Python, but its packages are the
 * environment's own. PEP 405 puts `pyvenv.cfg` beside the interpreter or one folder up, so a link with
 * that file next to it is the user's, not the distro's.
 */
async function distroInterpreter(path: string, real?: string): Promise<string | null> {
  if (isDistroPath(path)) return path;
  if (await isVirtualEnvInterpreter(path)) return null;
  const resolved = real ?? (await realpath(path).catch(() => path));
  return isDistroPath(resolved) ? resolved : null;
}

async function isVirtualEnvInterpreter(path: string): Promise<boolean> {
  const bin = dirname(path);
  return (await pathExists(join(bin, 'pyvenv.cfg'))) || (await pathExists(join(dirname(bin), 'pyvenv.cfg')));
}

function windowsEnvironmentLabel(candidate: { tag: string; path: string }): string {
  return candidate.tag === 'default'
    ? 'Python (default)'
    : `Python ${candidate.tag}${isSystemWide(candidate.path) ? ' · system' : ' · user'}`;
}

/** Does this interpreter's standard library carry PEP 668's EXTERNALLY-MANAGED marker? */
async function hasExternallyManagedMarker(python: string, timeoutMs: number): Promise<boolean> {
  const result = await runCommand({
    file: python,
    args: ['-'],
    input: 'import sysconfig\nprint(sysconfig.get_paths()["stdlib"])\n',
    timeoutMs,
  });
  const stdlib = result.stdout.trim();
  return result.code === 0 && stdlib.length > 0 && (await pathExists(join(stdlib, 'EXTERNALLY-MANAGED')));
}

/**
 * The arguments for upgrading one distribution, in the site-packages it was found in.
 *
 * A machine-wide Python has two: its own, and the per-user one that shadows it. Left to choose, pip
 * writes to the first when it can (an elevated run) and the second when it cannot. So a package living
 * in the user site, upgraded from an elevated run, lost its user copy and gained a new one in the
 * machine-wide site beside whatever older copy was already there. Two sets of metadata then answer for
 * one package and pip reads the older: numpy 2.5.4 "upgraded" to 2.5.5 came back as 2.5.3, and was
 * offered again on the next scan. `--user` keeps the upgrade where the package already is.
 */
export function pipUpgradeArgs(id: string, location: string | null, userSite: string | null): string[] {
  if (!location || !userSite) return ['-m', 'pip', 'install', '--upgrade', id];
  return ['-m', 'pip', 'install', '--upgrade', ...(isInUserSite(location, userSite) ? ['--user'] : []), id];
}

/** Is this package folder inside the per-user site? The flavour of the path decides the rules, see pathFor. */
export function isInUserSite(location: string | null, userSite: string | null): boolean {
  if (!location || !userSite) return false;
  const path = pathFor(userSite);
  const fold = (p: string): string => path.normalize(p).toLowerCase().replace(/[\\/]+$/, '');
  return fold(location) === fold(userSite) || fold(location).startsWith(fold(userSite) + path.sep);
}

/** Where this interpreter keeps per-user packages, or null when it will not say. */
async function userSiteOf(python: string, signal: AbortSignal): Promise<string | null> {
  const result = await runCommand({
    file: python,
    args: ['-'],
    input: 'import site\nprint(site.getusersitepackages())\n',
    timeoutMs: 15_000,
    signal,
  });
  return result.code === 0 ? result.stdout.trim() || null : null;
}

async function pipWorks(python: string, timeoutMs: number): Promise<string | null> {
  const result: Result = await runCommand({
    file: python,
    args: ['-m', 'pip', '--version'],
    timeoutMs,
  });
  if (result.spawnFailed || result.code !== 0) return null;
  const match = result.stdout.match(/^pip\s+(\S+)/m);
  return match?.[1] ?? 'present';
}

export const pipProvider: Provider = {
  id: 'pip',
  label: 'pip',
  command: 'pip',
  kind: 'language',
  blurb: 'Python packages, listed separately for every interpreter on this machine.',
  needsElevation: false,

  async probe(timeoutMs): Promise<ProbeResult> {
    const candidates: Array<{ tag: string; path: string; real?: string }> = [];
    let brewPrefix: string | null = null;
    let uvPythonDir: string | null = null;

    const os = platform.id;
    if (os === 'mac') {
      const brew = await locate('brew');
      brewPrefix = brew ? brew.replace(/\/bin\/brew$/, '') : null;
      uvPythonDir = process.env.UV_PYTHON_INSTALL_DIR?.trim() || join(homedir(), '.local', 'share', 'uv', 'python');
      const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
      const tools = await developerToolsInstalled();
      candidates.push(
        ...(await macInterpreterCandidates(pathDirs, brewPrefix, uvPythonDir)).filter((c) => !skipAppleStub(c.path, tools)),
      );
    } else if (os === 'linux') {
      uvPythonDir = process.env.UV_PYTHON_INSTALL_DIR?.trim() || join(homedir(), '.local', 'share', 'uv', 'python');
      const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
      candidates.push(...(await linuxInterpreterCandidates(pathDirs, uvPythonDir)));
    }

    // Windows: ask the Python launcher, which knows about every registered install.
    const launcher = os === 'windows' ? await locate('py') : null;
    if (launcher) {
      const listed = await runCommand({ file: launcher, args: ['-0p'], timeoutMs });
      candidates.push(...parseLauncherList(listed.lines));
    }

    // Fall back to whatever `python` resolves to, and de-duplicate against the launcher results.
    if (candidates.length === 0) {
      const python = await locate('python');
      if (python) candidates.push({ tag: 'default', path: python });
    }

    if (candidates.length === 0) {
      const pip = await locate('pip');
      if (!pip) return NOT_FOUND('python');
      return {
        available: false,
        binary: pip,
        version: null,
        unavailable: 'incapable',
        unavailableDetail:
          'pip is on PATH but no Python interpreter could be located to run it through.',
        environments: [],
      };
    }

    // Probe interpreters concurrently: three sequential probes is a visible delay at startup.
    const probed = await Promise.all(
      candidates.map(async (candidate) => ({
        candidate,
        pipVersion: await pipWorks(candidate.path, timeoutMs),
      })),
    );

    const environments: ProviderEnvironment[] = [];
    const seenPaths = new Set<string>();

    for (const { candidate, pipVersion } of probed) {
      if (pipVersion === null) continue;
      const canonical = normalize(candidate.path).toLowerCase();
      if (seenPaths.has(canonical)) continue;
      seenPaths.add(canonical);

      /*
        A distro Python on Linux is not held whole: its user site is the user's. That is decided per
        package at scan time, so only an owner other than the distro is recorded here.
      */
      const owner =
        os === 'mac'
          ? managedBy(candidate.path, await hasExternallyManagedMarker(candidate.path, timeoutMs), brewPrefix, uvPythonDir)
          : os === 'linux' && !(await distroInterpreter(candidate.path, candidate.real))
            ? linuxManagedBy(candidate.path, await hasExternallyManagedMarker(candidate.path, timeoutMs), null, uvPythonDir)
            : null;

      environments.push({
        id: candidate.tag,
        managedBy: owner,
        label: os === 'windows' ? windowsEnvironmentLabel(candidate) : macEnvironmentLabel(candidate),
        path: candidate.path,
      });
    }

    if (environments.length === 0) {
      return {
        available: false,
        binary: candidates[0]!.path,
        version: null,
        unavailable: 'incapable',
        unavailableDetail:
          'Python is installed but none of its interpreters have a working pip module.',
        environments: [],
      };
    }

    const version = await probeVersion(environments[0]!.path, ['--version'], timeoutMs);

    return {
      available: true,
      // The "binary" for pip is the first interpreter; each scan uses its own environment path.
      binary: environments[0]!.path,
      version,
      unavailable: null,
      unavailableDetail: null,
      environments,
    };
  },

  async scan(info, rt): Promise<UpdateItem[]> {
    const environments = info.environments.length > 0 ? info.environments : [];
    if (environments.length === 0) return [];

    const items: UpdateItem[] = [];
    const failures: string[] = [];

    /*
      Locations are read for every interpreter up front and in parallel.
      Unlike the `pip list --outdated` calls below, this work is purely local (no PyPI round trip) so
      the reason those are serialised does not apply, and starting them now means the answers are
      already in hand by the time the first environment reports.
    */
    const locationsByEnv = new Map<string, Promise<Map<string, string>>>(
      environments.map((env) => [env.id, readLocations(env.path, rt.timeoutMs, rt.signal)]),
    );

    /*
      On Linux a Python under /usr is the distro's: what it ships is left out, and what lives in the
      user site is offered (or held, where PEP 668 refuses even that). What decides it is learned once
      per such interpreter.
    */
    const distroFacts = new Map<string, { interpreter: string; hasMarker: boolean; userSite: string | null }>();
    const manager = platform.id === 'linux' ? await systemManager() : null;
    if (platform.id === 'linux') {
      for (const env of environments) {
        if (env.managedBy) continue;
        const interpreter = await distroInterpreter(env.path);
        if (!interpreter) continue;
        distroFacts.set(env.id, {
          interpreter,
          hasMarker: await hasExternallyManagedMarker(env.path, rt.timeoutMs),
          userSite: await userSiteOf(env.path, rt.signal),
        });
      }
    }

    // Sequential on purpose: several pip processes hitting PyPI at once is slower in practice than
    // running them one after another, and it makes the terminal readout interleave unreadably.
    for (const env of environments) {
      if (rt.signal.aborted) break;

      rt.emit(`Reading ${env.label}`, 'system');
      const result = await run(rt, env.path, [
        '-m',
        'pip',
        'list',
        '--outdated',
        '--format=json',
        '--disable-pip-version-check',
      ], { echoOutput: false });

      const locations = (await locationsByEnv.get(env.id)) ?? new Map<string, string>();

      const parsed = parseLooseJson<PipOutdated[]>(result.stdout);
      let count = 0;
      let notListed = 0;

      if (Array.isArray(parsed)) {
        const latest: Record<string, string> = {};
        for (const entry of parsed) {
          if (entry?.name && entry.latest_version) latest[distributionKey(entry.name)] = entry.latest_version;
        }
        // A Python another tool manages is held back whole, so there is nothing more to learn there.
        const held = env.managedBy
          ? new Map<string, string>()
          : await readConstraints(env.path, latest, rt.timeoutMs, rt.signal);
        if (held.size > 0) {
          rt.emit(`${env.label}: ${held.size} held back, ${[...held.values()].join('; ')}.`, 'system');
        }

        for (const entry of parsed) {
          if (!entry?.name || !entry.latest_version) continue;
          const reason = held.get(distributionKey(entry.name));
          const location = locations.get(distributionKey(entry.name)) ?? null;
          const facts = distroFacts.get(env.id);
          const distroHold = facts
            ? linuxPipHold({ manager, location, ...facts })
            : null;
          // The distro's own rows are its manager's to update, so they are left out, not held. The
          // user site stays listed (held only where PEP 668 refuses pip there).
          const distroOwned = distroHold !== null && distroHold !== PEP_668_REASON;
          // "Managed by dnf" stands alone, as on macOS; a reason is prefixed with its Python.
          const distroSource = distroHold?.startsWith('Managed by') ? distroHold : `${env.label} · ${distroHold}`;
          const item = buildItem({
            provider: 'pip',
            environment: env.id,
            id: entry.name,
            current: entry.version ?? '',
            available: entry.latest_version,
            source: env.managedBy ?? (distroHold ? distroSource : reason ? `${env.label} · ${reason}` : env.label),
            pinned: Boolean(env.managedBy) || distroHold !== null || reason !== undefined,
            location,
          });
          if (!item) continue;
          if (distroOwned) {
            notListed++;
            continue;
          }
          items.push(item);
          count++;
        }
      }
      if (notListed > 0) rt.emit(notListedLine(notListed, manager), 'system');

      const failure = scanFailed(result, count);
      if (failure) failures.push(`${env.label}: ${failure}`);
      // Output is suppressed for this command (it is one huge JSON line), so report the tally here or
      // the transcript would show a command with no visible result.
      else rt.emit(`${env.label}: ${count} outdated`, count > 0 ? 'system' : 'success');
    }

    // Only a total failure is an error: one broken interpreter shouldn't discard the others.
    if (items.length === 0 && failures.length > 0) throw new Error(failures.join(' · '));
    for (const failure of failures) rt.emit(failure, 'warn');
    return items;
  },

  async upgrade(item, info, rt): Promise<CommandResult> {
    const env = info.environments.find((e) => e.id === item.environment);

    /*
      An item scanned from a specific Python must be upgraded in that Python or not at all.

      This used to fall back to the first interpreter whenever the item's environment was missing,
      which happens when a Python is uninstalled, or drops off the launcher's list, between the scan
      and the run. The upgrade then went into a different Python: the package the row was about stayed
      old, and an unrelated environment gained or changed a package nobody asked it to.
    */
    if (item.environment !== null && !env) {
      throw new Error(
        `${item.source ?? `Python ${item.environment}`} is no longer installed, so ${item.id} was not ` +
          'upgraded anywhere else. Scan again to refresh the list of Pythons.',
      );
    }
    if (env?.managedBy) {
      throw new Error(`${env.managedBy}, so ${item.id} was not upgraded with pip. Update it with that tool instead.`);
    }

    const python = env?.path ?? info.binary!;
    const userSite = item.location ? await userSiteOf(python, rt.signal) : null;
    const distro = platform.id === 'linux' ? await distroInterpreter(python) : null;
    if (distro) {
      // The scan leaves these rows out; this is the same rule again for a row that reaches here anyway.
      const hold = linuxPipHold({
        interpreter: distro,
        hasMarker: await hasExternallyManagedMarker(python, rt.timeoutMs),
        manager: await systemManager(),
        location: item.location,
        userSite,
      });
      if (hold) throw new Error(`${hold.replace(/\.$/, '')}, so ${item.id} was not upgraded with pip. Update it with the system's package manager instead.`);
    }
    return run(rt, python, pipUpgradeArgs(item.id, item.location, userSite));
  },
};
