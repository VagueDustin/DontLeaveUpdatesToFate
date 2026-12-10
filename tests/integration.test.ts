/**
 * integration.test.ts: exercises the real machinery against the real system.
 *
 * Opt-in: these spawn actual package managers, so they are skipped unless FATE_INTEGRATION=1. Keeping
 * them out of the default `npm test` means the fast suite stays hermetic while the paths that only
 * break against a real process (streaming, timeouts, tree-kill, exit-code classification) still get
 * covered deliberately.
 *
 * Run with:  FATE_INTEGRATION=1 npx vitest run tests/integration.test.ts
 */

import { describe, expect, it } from 'vitest';
import { powershellArgs, resolveBinary, runCommand } from '../src/main/exec.js';
import { providers } from '../src/main/providers/index.js';
import type { ProviderRuntime } from '../src/main/providers/types.js';
import type { ProviderInfo } from '../src/shared/types.js';

const ENABLED = process.env.FATE_INTEGRATION === '1';
/** Windows-only cases: PowerShell, the .cmd shims, winget and the rest of the Windows managers. */
const suite = ENABLED && process.platform === 'win32' ? describe : describe.skip;
/** macOS-only cases: Homebrew, the App Store, softwareupdate and uv, against this Mac. */
const macSuite = ENABLED && process.platform === 'darwin' ? describe : describe.skip;
/** Cases that mean the same thing on either OS. */
const anySuite = ENABLED ? describe : describe.skip;

/** A runtime that collects everything instead of pushing it to a renderer. */
function harness(timeoutMs = 120_000): {
  rt: ProviderRuntime;
  lines: Array<{ text: string; level: string }>;
  abort: AbortController;
} {
  const abort = new AbortController();
  const lines: Array<{ text: string; level: string }> = [];
  return {
    abort,
    lines,
    rt: {
      signal: abort.signal,
      timeoutMs,
      emit: (text, level) => lines.push({ text, level }),
      emitStream: (text, stream) => lines.push({ text, level: stream }),
      options: { includeSelfUpdatingApps: false, signingKeys: 'refuse' },
    },
  };
}

function infoFor(id: string, binary: string, environments: ProviderInfo['environments'] = []): ProviderInfo {
  const provider = providers.find((p) => p.id === id)!;
  return {
    id: provider.id,
    label: provider.label,
    command: provider.command,
    kind: provider.kind,
    blurb: provider.blurb,
    needsElevation: provider.needsElevation,
    available: true,
    binary,
    version: null,
    unavailable: null,
    unavailableDetail: null,
    environments,
  };
}

suite('PowerShell output', () => {
  /*
    Run from a terminal, the child inherits that terminal's console and its code page, which may well
    be UTF-8 already, so the round trip alone could pass without the fix. The code page check is what
    holds regardless: the packaged app has no console to hand down, and its children start on the
    system default (437 on the machine this was found on).
  */
  it('arrives as UTF-8, so a non-ASCII name survives', async () => {
    const names = ['Café Tool', '日本語アプリ'];
    const script =
      '[pscustomobject]@{ cp = [Console]::OutputEncoding.CodePage; names = @(' +
      names.map((n) => `'${n}'`).join(', ') +
      ') } | ConvertTo-Json -Compress';
    const result = await runCommand({ file: 'powershell.exe', args: powershellArgs(script), timeoutMs: 30_000 });
    const parsed = JSON.parse(result.stdout.trim()) as { cp: number; names: string[] };
    expect(parsed.cp).toBe(65001);
    expect(parsed.names).toEqual(names);
  }, 40_000);
});

suite('the .cmd shim path', () => {
  it('runs npm through cmd.exe and gets a version back', async () => {
    const npm = await resolveBinary('npm');
    expect(npm).not.toBeNull();
    // The regression this guards: cmd /s /c strips the outer quote pair, so the command line needs
    // an extra wrapping pair or a path containing a space becomes two arguments.
    expect(npm!.toLowerCase()).toMatch(/\.cmd$/);

    const result = await runCommand({ file: npm!, args: ['--version'], timeoutMs: 60_000 });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

suite('probing every provider', () => {
  it('reports each manager as available or gives a reason', async () => {
    const results = await Promise.all(
      providers.map(async (provider) => ({
        id: provider.id,
        probe: await provider.probe(20_000),
      })),
    );

    for (const { id, probe } of results) {
      if (probe.available) {
        expect(probe.binary, `${id} available but no binary`).not.toBeNull();
      } else {
        // An unavailable provider must always explain itself, that text is shown in the sidebar.
        expect(probe.unavailable, `${id} unavailable with no reason`).not.toBeNull();
        expect(probe.unavailableDetail, `${id} unavailable with no detail`).toBeTruthy();
      }
    }

    // Sanity: this machine has these, so a total failure here means the probe path is broken.
    const byId = new Map(results.map((r) => [r.id, r.probe]));
    expect(byId.get('winget')?.available).toBe(true);
    expect(byId.get('npm')?.available).toBe(true);
    expect(byId.get('pip')?.available).toBe(true);
    expect(byId.get('rustup')?.available).toBe(true);
  }, 120_000);
});

suite('streaming and cancellation', () => {
  it('streams lines as they arrive rather than only at exit', async () => {
    const winget = await resolveBinary('winget');
    expect(winget).not.toBeNull();

    const stamps: number[] = [];
    const started = Date.now();

    const result = await runCommand({
      file: winget!,
      args: ['upgrade', '--include-unknown', '--disable-interactivity', '--accept-source-agreements'],
      timeoutMs: 180_000,
      onLine: () => stamps.push(Date.now() - started),
    });

    expect(result.lines.length).toBeGreaterThan(5);
    // If output were buffered until close, every timestamp would equal the last one.
    expect(stamps[0]).toBeLessThan(result.durationMs);
  }, 200_000);

  it('kills the process tree on abort and reports it as cancelled', async () => {
    const { rt, abort } = harness();
    const winget = await resolveBinary('winget');

    const promise = runCommand({
      file: winget!,
      args: ['upgrade', '--include-unknown', '--disable-interactivity', '--accept-source-agreements'],
      timeoutMs: 180_000,
      signal: rt.signal,
    });

    setTimeout(() => abort.abort(), 900);
    const result = await promise;

    expect(result.cancelled).toBe(true);
    // Killed, not a clean exit.
    expect(result.code).not.toBe(0);
  }, 60_000);

  it('reports a timeout instead of hanging', async () => {
    const winget = await resolveBinary('winget');
    const result = await runCommand({
      file: winget!,
      args: ['upgrade', '--include-unknown', '--disable-interactivity', '--accept-source-agreements'],
      // Deliberately far too short for a network-bound command.
      timeoutMs: 400,
    });
    expect(result.timedOut).toBe(true);
  }, 60_000);

  it('reports a missing binary as a spawn failure rather than throwing', async () => {
    const result = await runCommand({
      file: 'C:\\Windows\\System32\\definitely-not-a-real-binary.exe',
      args: ['--version'],
      timeoutMs: 10_000,
    });
    expect(result.spawnFailed).toBe(true);
    expect(result.code).toBeNull();
  });
});

suite('a real scan through each available provider', () => {
  it('returns well-formed items with no unsafe ids', async () => {
    for (const provider of providers) {
      const probe = await provider.probe(20_000);
      if (!probe.available || !probe.binary) continue;

      const { rt } = harness(180_000);
      const info = infoFor(provider.id, probe.binary, probe.environments);

      const items = await provider.scan(info, rt);
      for (const item of items) {
        expect(item.key, `${provider.id}: empty key`).toBeTruthy();
        expect(item.id, `${provider.id}: empty id`).toBeTruthy();
        expect(item.id, `${provider.id}: whitespace in id "${item.id}"`).not.toMatch(/\s/);
        expect(item.availableVersion, `${provider.id}: no available version`).toBeTruthy();
        expect(item.provider).toBe(provider.id);
      }
      // Keys must be unique within a provider or the table would collapse rows.
      expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    }
  }, 600_000);
});

/**
 * The upgrade path, against one real package.
 *
 * Gated behind a SECOND flag because unlike everything above it changes the machine. Set
 * FATE_UPGRADE_TARGET to a pip package name to exercise it:
 *
 *   FATE_INTEGRATION=1 FATE_UPGRADE_TARGET=filelock npx vitest run tests/integration.test.ts
 */
const upgradeTarget = process.env.FATE_UPGRADE_TARGET;
const upgradeSuite = ENABLED && upgradeTarget ? describe : describe.skip;

upgradeSuite('a real pip upgrade', () => {
  it('streams the install and exits zero', async () => {
    const pip = providers.find((p) => p.id === 'pip')!;
    const probe = await pip.probe(20_000);
    expect(probe.available).toBe(true);

    const info = infoFor('pip', probe.binary!, probe.environments);
    // Prefer a user-scope interpreter: a system-wide one writes to a machine-wide site-packages and
    // would fail on permissions in an unelevated test run, which is not what this test is measuring.
    const env =
      probe.environments.find((e) => /user/i.test(e.label)) ?? probe.environments[0]!;
    const { rt, lines } = harness(600_000);

    const result = await pip.upgrade(
      {
        key: `pip:${env.id}:${upgradeTarget}`,
        provider: 'pip',
        environment: env.id,
        id: upgradeTarget!,
        name: upgradeTarget!,
        currentVersion: '0',
        availableVersion: 'latest',
        source: env.label,
        pinned: false,
        uncertain: false,
        local: false,
        location: null,
      },
      info,
      rt,
    );

    expect(result.spawnFailed).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    // The command itself must be echoed, then real output must follow.
    expect(lines.some((l) => l.level === 'command')).toBe(true);
    expect(lines.some((l) => /Successfully installed|already satisfied/i.test(l.text))).toBe(true);
  }, 620_000);
});

// ── locations, against the real machine ───────────────────────────────────────────────────────

/**
 * The location resolvers are the one part of this app that CANNOT be proved by fixtures.
 *
 * Everything else parses text; these read the registry, walk manager roots, and ask interpreters
 * about themselves. A resolver that quietly answers null for every row would pass every unit test in
 * the suite and ship a column of dashes, so the assertion that matters is a coverage floor measured
 * against whatever this machine actually has installed.
 */
suite('resolving install locations', () => {
  it('reads the Add/Remove Programs index and resolves entries to real directories', async () => {
    const { readArpIndex } = await import('../src/main/registry.js');
    const index = await readArpIndex(60_000);

    expect(index.size, 'no installed programs found in the registry at all').toBeGreaterThan(10);

    // Every value in the index was confirmed on disk by `locationOf`, so this must hold.
    const { dirExists } = await import('../src/main/paths.js');
    const sample = [...index.exact.values()].slice(0, 12);
    for (const path of sample) {
      expect(await dirExists(path), `${path} was indexed but is not a directory`).toBe(true);
    }
  }, 120_000);

  /**
   * The dependency check runs inside Python, so only a real interpreter can prove it.
   *
   * A throwaway virtual environment gets one known conflict, the one a full run on this machine
   * walked into: sympy 1.14.0 requires `mpmath<1.4`, and PyPI has 1.4. `six` is the control, an old
   * release nothing depends on. The scan must hold mpmath back, name sympy, and leave six alone.
   */
  it('holds back a pip upgrade another installed package forbids, and says why', async () => {
    const pip = providers.find((p) => p.id === 'pip')!;
    const probe = await pip.probe(30_000);
    if (!probe.available) return;

    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'fate-venv-'));
    try {
      // `cwd` rather than an absolute path argument: a temp directory under a profile with a space
      // in its name would be refused by the argument validator.
      const base = probe.environments[0]!.path;
      const made = await runCommand({ file: base, args: ['-m', 'venv', 'env'], cwd: root, timeoutMs: 120_000 });
      expect(made.code, made.stderr).toBe(0);

      const python = join(root, 'env', 'Scripts', 'python.exe');
      const installed = await runCommand({
        file: python,
        args: ['-m', 'pip', 'install', 'sympy==1.14.0', 'six==1.16.0'],
        timeoutMs: 300_000,
      });
      expect(installed.code, installed.stderr).toBe(0);

      const { rt, lines } = harness(300_000);
      const items = await pip.scan(
        infoFor('pip', python, [{ id: 'venv', label: 'Python venv', path: python }]),
        rt,
      );

      const mpmath = items.find((i) => i.id === 'mpmath');
      expect(mpmath, 'mpmath was not reported as outdated at all').toBeDefined();
      expect(mpmath!.pinned).toBe(true);
      expect(mpmath!.source).toMatch(/^Python venv · sympy needs mpmath<1\.4/);
      expect(lines.some((l) => /Python venv: 1 held back, sympy needs mpmath/.test(l.text))).toBe(true);

      const six = items.find((i) => i.id === 'six');
      expect(six, 'six was not reported as outdated at all').toBeDefined();
      expect(six).toMatchObject({ pinned: false, source: 'Python venv' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 600_000);

  it('locates most of what pip reports, for every interpreter', async () => {
    const pip = providers.find((p) => p.id === 'pip')!;
    const probe = await pip.probe(30_000);
    if (!probe.available) return;

    const info = infoFor('pip', probe.binary!, probe.environments);
    const { rt } = harness(300_000);
    const items = await pip.scan(info, rt);
    if (items.length === 0) return;

    const located = items.filter((item) => item.location !== null);
    // pip's own metadata is authoritative here, so anything short of near-total coverage is a bug.
    expect(located.length / items.length).toBeGreaterThan(0.9);

    const { dirExists, pathExists } = await import('../src/main/paths.js');
    for (const item of located.slice(0, 10)) {
      const there = (await dirExists(item.location!)) || (await pathExists(item.location!));
      expect(there, `${item.name} reported ${item.location!}, which is not there`).toBe(true);
    }
  }, 600_000);

  it('locates what winget reports, via the registry and the portable package root', async () => {
    const winget = providers.find((p) => p.id === 'winget')!;
    const probe = await winget.probe(30_000);
    if (!probe.available) return;

    const info = infoFor('winget', probe.binary!);
    const { rt } = harness(300_000);
    const items = await winget.scan(info, rt);
    if (items.length === 0) return;

    // Not every ARP entry has a usable location (Store stubs and some MSIs genuinely have none) so
    // this is a floor, not a demand for perfection.
    const located = items.filter((item) => item.location !== null);
    expect(located.length).toBeGreaterThan(0);

    const { dirExists } = await import('../src/main/paths.js');
    for (const item of located) {
      expect(await dirExists(item.location!), `${item.name} → ${item.location!}`).toBe(true);
    }
  }, 600_000);
});


// ── the self-update check, against the live GitHub API ────────────────────────────────────────

/**
 * The fixtures in `release.test.ts` are a snapshot of what GitHub returned once. This asserts the
 * shape has not moved since, a renamed field would leave the app silently believing it is always up
 * to date, which is the one failure an updater must never have.
 */
anySuite('checking GitHub for a release', () => {
  it('reads the live release and finds an artifact for both build kinds', async () => {
    const { fetchLatestRelease, assetFor, checksumsIn, isNewer } = await import(
      '../src/main/release.js'
    );

    const release = await fetchLatestRelease('0.0.0-test', new AbortController().signal, 30_000);

    expect(release.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(release.notesUrl).toMatch(/^https:\/\/github\.com\//);

    // Every published release must carry both builds, or half the users have no update path.
    expect(assetFor(release.assets, 'portable', 'win32'), 'no portable asset').not.toBeNull();
    expect(assetFor(release.assets, 'installed', 'win32'), 'no setup asset').not.toBeNull();
    expect(checksumsIn(release.assets), 'no checksums published').not.toBeNull();

    // A build claiming version 0.0.0 must be told there is something newer.
    expect(isNewer('0.0.0', release.version)).toBe(true);
    // And the current release must not offer itself.
    expect(isNewer(release.version, release.version)).toBe(false);
  }, 90_000);

  it('verifies the published checksums cover the published binaries', async () => {
    const { fetchLatestRelease, assetFor, fetchDigest } = await import('../src/main/release.js');
    const signal = new AbortController().signal;

    const release = await fetchLatestRelease('0.0.0-test', signal, 30_000);
    for (const channel of ['portable', 'installed'] as const) {
      const asset = assetFor(release.assets, channel, 'win32')!;
      const digest = await fetchDigest(release, asset, '0.0.0-test', signal, 30_000);
      expect(digest, `no digest published for ${asset.name}`).toMatch(/^[0-9a-f]{64}$/);
    }
  }, 90_000);
});

macSuite('the Mac managers on this Mac', () => {
  const MAC_IDS = ['brew', 'brew-cask', 'mas', 'softwareupdate', 'uv-tool', 'uv-python'] as const;

  it('probes each Mac manager and explains any that are missing', async () => {
    for (const id of MAC_IDS) {
      const provider = providers.find((p) => p.id === id);
      expect(provider, `${id} is registered on macOS`).toBeDefined();
      const probe = await provider!.probe(20_000);
      if (!probe.available) {
        expect(probe.unavailableDetail, `${id} unavailable with no detail`).toBeTruthy();
      }
    }
    // This Mac has these, so a failure means the PATH or probe path is broken.
    expect((await providers.find((p) => p.id === 'brew')!.probe(20_000)).available).toBe(true);
    expect((await providers.find((p) => p.id === 'softwareupdate')!.probe(20_000)).available).toBe(true);
  }, 120_000);

  it('scans each available Mac manager without throwing, and every row is well formed', async () => {
    for (const id of MAC_IDS) {
      const provider = providers.find((p) => p.id === id)!;
      const probe = await provider.probe(20_000);
      if (!probe.available) continue;
      const { rt } = harness(300_000);
      const items = await provider.scan(infoFor(id, probe.binary!, probe.environments), rt);
      for (const item of items) {
        expect(item.provider).toBe(id);
        expect(item.availableVersion.length, `${id}:${item.id} has an available version`).toBeGreaterThan(0);
      }
    }
  }, 600_000);
});
