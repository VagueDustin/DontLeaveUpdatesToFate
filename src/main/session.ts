/**
 * session.ts: everything the app knows, in one object.
 *
 * The alternative (a Scanner, an Updater and a ProviderRegistry that all mutate shared state) meant
 * three objects holding references to each other and to the log. One owner is easier to reason about
 * and gives exactly one place that pushes state to the renderer.
 *
 * Scans run concurrently: they are network-bound and independent. Upgrades run strictly one at a
 * time: two installers writing to the same Program Files tree is how you corrupt an install, and a
 * single stream is also the only way the terminal readout stays readable.
 */

import { randomUUID } from 'node:crypto';
import type {
  AppSettings,
  JobState,
  LogExportFormat,
  LogLevel,
  LogLine,
  ProviderId,
  ProviderInfo,
  ProviderScanResult,
  RunSnapshot,
  ScanSnapshot,
  UpdateItem,
} from '../shared/types.js';
import { isSkipped } from '../shared/types.js';
import {
  clearResolveCache,
  displayCommand,
  resolveBinary,
  runCommand,
  type CommandResult,
  type StreamName,
} from './exec.js';
import { looksLikePermissionFailure } from './elevation.js';
import { sudoDeclined } from './providers/softwareupdate.js';
import { PKEXEC_DECLINED, PKEXEC_UNAVAILABLE, pkexecOutcome } from './platform/polkit.js';
import { platform } from './platform/index.js';
import { censusWords, runningAppsAmong } from './platform/mac-apps.js';
import { BREW_ENV } from './providers/brew.js';
import { pacmanLockHeld } from './providers/pacman-parse.js';
import { LogStore, type ExportMeta, type ExportPackage } from './logstore.js';
import { getProvider, providers, type Provider, type ProviderRuntime } from './providers/index.js';
import type { SettingsStore } from './settings.js';
import type { ShortcutCensus } from './shortcuts.js';
import { classifyStderr, compareVersions } from './text.js';

export interface SessionSinks {
  onLog: (batch: LogLine[]) => void;
  onScan: (snapshot: ScanSnapshot) => void;
  onRun: (snapshot: RunSnapshot) => void;
  onProviders: (list: ProviderInfo[]) => void;
}

/** How long a provider probe may take. Short: it is only asking for a version string. */
const PROBE_TIMEOUT_MS = 12_000;

const emptyScan = (): ScanSnapshot => ({
  phase: 'idle',
  startedAt: null,
  finishedAt: null,
  inFlight: [],
  results: [],
  items: [],
});

const emptyRun = (): RunSnapshot => ({
  id: '',
  phase: 'idle',
  startedAt: null,
  finishedAt: null,
  jobs: [],
  activeKey: null,
  brokenShortcuts: [],
});

export class Session {
  readonly log: LogStore;
  private infos: ProviderInfo[] = [];
  private scanState: ScanSnapshot = emptyScan();
  private runState: RunSnapshot = emptyRun();
  private scanAbort: AbortController | null = null;
  private runAbort: AbortController | null = null;
  /**
   * The items the current run is acting on.
   *
   * Kept because a successful upgrade is removed from `scanState.items` as soon as the run finishes,
   * correct for the table, fatal for an export that wants to list what was updated and where it lives.
   */
  private runItems = new Map<string, UpdateItem>();
  /** Jobs whose installer said "done, once you restart". Their old version is expected to linger. */
  private awaitingRestart = new Set<string>();
  /** Signing keys a manager confirmed it imported during the current run (accept mode, spec 5.4a). */
  private keysAccepted = 0;

  constructor(
    private readonly settings: SettingsStore,
    private readonly sinks: SessionSinks,
  ) {
    this.log = new LogStore(sinks.onLog);
  }

  // ── state accessors ─────────────────────────────────────────────────────────────────────────

  get providerInfos(): ProviderInfo[] {
    return this.infos;
  }

  get scanSnapshot(): ScanSnapshot {
    return this.scanState;
  }

  get runSnapshot(): RunSnapshot {
    return this.runState;
  }

  /**
   * Counted from the jobs themselves rather than kept in a parallel counter.
   *
   * The counter version drifted the moment anything touched a job outside the main loop, a retry
   * pass reset it to zero while the table still showed 73 successful rows, so the export header and
   * the screen disagreed about the same run. There is only one place the truth can live.
   */
  get counters(): { updated: number; failed: number; skipped: number } {
    let updated = 0;
    let failed = 0;
    let skipped = 0;
    for (const job of this.runState.jobs) {
      if (job.status === 'success') updated++;
      else if (job.status === 'failed') failed++;
      else if (job.status === 'skipped') skipped++;
    }
    return { updated, failed, skipped };
  }

  logSnapshot(): LogLine[] {
    return this.log.snapshot();
  }

  // ── provider probing ────────────────────────────────────────────────────────────────────────

  /** Detect which managers are installed and usable. Cheap enough to run on every window open. */
  /**
   * macOS: install `mas` with Homebrew when the user asks from the App Store tile, streaming the output
   * into the terminal like any other command, then probe again so the tile comes alive.
   */
  async installMas(): Promise<ProviderInfo[]> {
    const brew = await resolveBinary('brew');
    if (!brew) {
      this.log.append('Homebrew is needed to install mas, and brew was not found.', 'error');
      return this.infos;
    }
    const args = ['install', 'mas'];
    this.log.append(displayCommand(brew, args), 'command');
    const result = await runCommand({
      file: brew,
      args,
      timeoutMs: this.settings.value.updateTimeoutSec * 1000,
      extraEnv: BREW_ENV,
      onLine: (text, stream) => this.log.append(text, stream === 'stderr' ? classifyStderr(text) : 'stdout'),
    });
    this.log.append(result.code === 0 ? 'mas installed.' : 'mas could not be installed.', result.code === 0 ? 'success' : 'error');
    clearResolveCache();
    return this.refreshProviders();
  }

  async refreshProviders(): Promise<ProviderInfo[]> {
    const disabled = new Set(this.settings.value.disabledProviders);

    const probed = await Promise.all(
      providers.map(async (provider): Promise<ProviderInfo> => {
        const base = {
          id: provider.id,
          label: provider.label,
          command: provider.command,
          kind: provider.kind,
          blurb: provider.blurb,
          needsElevation: provider.needsElevation,
        };

        try {
          const result = await provider.probe(PROBE_TIMEOUT_MS);
          const off = disabled.has(provider.id);
          return {
            ...base,
            available: result.available && !off,
            binary: result.binary,
            version: result.version,
            unavailable: off ? 'disabled' : result.unavailable,
            unavailableDetail: off ? 'Switched off in settings.' : result.unavailableDetail,
            environments: result.environments,
          };
        } catch (error) {
          return {
            ...base,
            available: false,
            binary: null,
            version: null,
            unavailable: 'incapable',
            unavailableDetail: describeError(error),
            environments: [],
          };
        }
      }),
    );

    this.infos = probed;
    this.sinks.onProviders(this.infos);
    return this.infos;
  }

  /** Re-apply the enabled/disabled flags without re-probing every binary. */
  applyDisabledFlags(): void {
    const disabled = new Set(this.settings.value.disabledProviders);
    this.infos = this.infos.map((info) => {
      const off = disabled.has(info.id);
      const wasOff = info.unavailable === 'disabled';
      if (off === wasOff) return info;

      if (off) {
        return { ...info, available: false, unavailable: 'disabled', unavailableDetail: 'Switched off in settings.' };
      }
      // Re-enabling: a binary we found earlier is available again; one we never found is not.
      const usable = info.binary !== null;
      return {
        ...info,
        available: usable,
        unavailable: usable ? null : 'missing',
        unavailableDetail: usable ? null : `${info.command} is not on PATH.`,
      };
    });
    this.sinks.onProviders(this.infos);
  }

  // ── scanning ────────────────────────────────────────────────────────────────────────────────

  get isScanning(): boolean {
    return this.scanState.phase === 'scanning';
  }

  async startScan(): Promise<ScanSnapshot> {
    if (this.isScanning) return this.scanState;
    if (this.runState.phase === 'running') return this.scanState;

    const targets = this.infos.filter((info) => info.available);
    const abort = new AbortController();
    this.scanAbort = abort;

    /**
     * Discard the previous run before scanning.
     *
     * Without this, a rescan keeps the old tally and the old per-row job statuses: the tiles still read
     * "225 updated · 4 failed" from a finished run, the title bar still says "4 updates failed", and any
     * package that is STILL outdated shows a green "Updated" badge next to a pending upgrade, because
     * jobs are matched to rows by key and the keys are stable across scans. A new scan is a new context.
     */
    this.runState = emptyRun();
    this.pushRun();

    this.scanState = {
      phase: 'scanning',
      startedAt: Date.now(),
      finishedAt: null,
      inFlight: targets.map((t) => t.id),
      results: [],
      items: [],
    };
    this.pushScan();

    this.log.rule(`Scanning ${targets.length} package manager(s)`);

    if (targets.length === 0) {
      this.log.append('No usable package managers were found on this system.', 'warn');
      this.scanState = { ...this.scanState, phase: 'done', finishedAt: Date.now(), inFlight: [] };
      this.log.drain();
      this.pushScan();
      return this.scanState;
    }

    const timeoutMs = this.settings.value.scanTimeoutSec * 1000;

    await Promise.all(
      targets.map(async (info) => {
        const provider = getProvider(info.id);
        if (!provider) return;

        const startedAt = Date.now();
        let result: ProviderScanResult;

        try {
          const items = await provider.scan(info, this.runtimeFor(info.id, abort.signal, timeoutMs));
          result = {
            provider: info.id,
            status: abort.signal.aborted ? 'skipped' : 'ok',
            items,
            durationMs: Date.now() - startedAt,
            error: null,
          };
          if (!abort.signal.aborted) {
            this.log.append(
              items.length === 0
                ? `${info.label}: everything is current.`
                : `${info.label}: ${items.length} update(s) available.`,
              items.length === 0 ? 'success' : 'system',
              { provider: info.id },
            );
          }
        } catch (error) {
          const message = describeError(error);
          result = {
            provider: info.id,
            status: 'error',
            items: [],
            durationMs: Date.now() - startedAt,
            error: message,
          };
          this.log.append(`${info.label}: ${message}`, 'error', { provider: info.id });
        }

        // Drop skipped packages here, at the boundary, so nothing downstream, the table, the counts,
        // "Update all", the stat tiles, can offer something the user has declined.
        const rules = this.settings.value.skipped;
        const kept = result.items.filter((item) => !isSkipped(item, rules));
        const dropped = result.items.length - kept.length;
        if (dropped > 0) {
          this.log.append(
            `${info.label}: ${dropped} skipped by your rules.`,
            'system',
            { provider: info.id },
          );
        }
        result = { ...result, items: kept };

        // Merge as each provider lands so the table fills in progressively.
        this.scanState = {
          ...this.scanState,
          inFlight: this.scanState.inFlight.filter((id) => id !== info.id),
          results: [...this.scanState.results, result],
          items: sortItems([...this.scanState.items, ...result.items]),
        };
        this.pushScan();
      }),
    );

    const cancelled = abort.signal.aborted;
    this.scanState = {
      ...this.scanState,
      phase: cancelled ? 'cancelled' : 'done',
      finishedAt: Date.now(),
      inFlight: [],
    };
    this.scanAbort = null;

    // Only now, with every manager's list in hand, can a row be left to the manager that installed it.
    const merged = holdDuplicates(this.scanState.items);
    const left = merged.filter((item, i) => item.pinned && !this.scanState.items[i]!.pinned);
    if (left.length > 0) {
      const byKey = new Map(merged.map((item) => [item.key, item]));
      this.scanState = {
        ...this.scanState,
        items: merged,
        results: this.scanState.results.map((result) => ({
          ...result,
          items: result.items.map((item) => byKey.get(item.key) ?? item),
        })),
      };
      this.log.append(
        `Left to Chocolatey, which installed them and has the same update: ${left.map((item) => item.name).join(', ')}.`,
        'system',
      );
    }

    /*
      Report the number the app is actually offering.
      `includeUncertain` is off by default and hides packages whose installed version the manager
      could not read, so a bare `items.length` announced "78 update(s) waiting" while every count on
      screen said 76. Same words, two numbers, one screen.
    */
    const hidden = this.settings.value.includeUncertain
      ? 0
      : this.scanState.items.filter((item) => item.uncertain).length;
    // Held rows are on screen but "Update all" never takes them, so they are not "waiting" either.
    // Counting them announced 10 waiting on a machine where the button offered 2.
    const held = this.scanState.items.filter(
      (item) => item.pinned && (this.settings.value.includeUncertain || !item.uncertain),
    ).length;
    // Rows chosen by hand only (AUR, firmware) are not taken by "Update all" either, so they are not
    // "waiting"; they get their own count. Only Linux adapters set `deliberate`.
    const byHand = this.scanState.items.filter(
      (item) => item.deliberate && !item.pinned && (this.settings.value.includeUncertain || !item.uncertain),
    ).length;
    const total = this.scanState.items.length - hidden - held - byHand;
    const seconds = ((this.scanState.finishedAt! - this.scanState.startedAt!) / 1000).toFixed(1);
    this.log.append(
      cancelled
        ? 'Scan cancelled.'
        : `Scan complete in ${seconds}s, ${total} update(s) waiting.` +
          (held > 0 ? ` ${held} held back.` : '') +
          (byHand > 0 ? ` ${byHand} chosen by hand only.` : '') +
          (hidden > 0
            ? ` ${hidden} hidden because the installed version is unknown; show them in Settings.`
            : ''),
      cancelled ? 'warn' : 'success',
    );

    this.log.drain();
    this.pushScan();
    return this.scanState;
  }

  cancelScan(): void {
    this.scanAbort?.abort();
  }

  // ── running upgrades ────────────────────────────────────────────────────────────────────────

  get isRunning(): boolean {
    return this.runState.phase === 'running';
  }

  /**
   * Upgrade the given items, one at a time, in provider order. A manager with `upgradeMany` takes all
   * of its items in one command instead; see `planRunSteps` for where that step falls in the order.
   *
   * Keys rather than items are passed in so the renderer cannot inject a package that was never
   * scanned: every key is resolved against the current scan results and anything unknown is dropped.
   *
   * `continueRun` folds the results into the run already on screen instead of starting a fresh one.
   * That is what the "Retry failed" button wants: retrying one package used to blank the record of the
   * other seventy-three that had just succeeded, because a new run means new jobs and the table draws
   * its status badges from them.
   */
  async startRun(keys: string[], continueRun = false): Promise<RunSnapshot> {
    if (this.isRunning || this.isScanning) return this.runState;

    const wanted = new Set(keys);
    const rules = this.settings.value.skipped;
    // Belt and braces: skipped packages are already absent from the scan, but re-checking here means a
    // stale key from the renderer can never resurrect one.
    const items = orderForRun(
      this.scanState.items.filter((item) => wanted.has(item.key) && !isSkipped(item, rules)),
    );
    if (items.length === 0) return this.runState;

    const abort = new AbortController();
    this.runAbort = abort;

    const carried =
      continueRun && this.runState.jobs.length > 0
        ? this.runState.jobs.filter((job) => !wanted.has(job.key))
        : [];

    if (carried.length === 0) this.runItems.clear();
    for (const item of items) this.runItems.set(item.key, item);

    const queued = items.map(
      (item): JobState => ({
        key: item.key,
        provider: item.provider,
        name: item.name,
        targetVersion: item.availableVersion,
        status: 'queued',
        exitCode: null,
        startedAt: null,
        finishedAt: null,
        detail: null,
        retryable: false,
      }),
    );

    this.runState = {
      id: carried.length > 0 ? this.runState.id : randomUUID(),
      phase: 'running',
      startedAt: carried.length > 0 ? (this.runState.startedAt ?? Date.now()) : Date.now(),
      finishedAt: null,
      activeKey: null,
      // A previous run's broken-shortcut warning belongs to that run; it is re-derived below.
      brokenShortcuts: [],
      jobs: [...carried, ...queued],
    };
    this.pushRun();

    this.keysAccepted = 0;
    this.log.rule(
      carried.length > 0
        ? `Retrying ${items.length} package(s)`
        : `Updating ${items.length} package(s)`,
    );
    const elevation = platform.elevation;
    const elevated = elevation.kind === 'relaunch' ? await elevation.isElevated() : true;
    if (!elevated && items.some((i) => this.infos.find((p) => p.id === i.provider)?.needsElevation)) {
      this.log.append(
        'Not running as administrator, machine-wide packages may fail. Use "Restart as admin" if they do.',
        'warn',
      );
    }

    // macOS: updating a Homebrew or App Store app quits it. Say which ones before that happens.
    const bundles = platform.id === 'mac' ? appBundlesIn(items) : [];
    if (bundles.length > 0) {
      const ps = await runCommand({ file: '/bin/ps', args: ['-axo', 'comm='], timeoutMs: 5_000 });
      const running = runningAppsAmong(bundles, ps.stdout);
      if (running.length > 0) {
        this.log.append(`These apps will be closed to update: ${running.join(', ')}.`, 'warn');
      }
    }

    const timeoutMs = this.settings.value.updateTimeoutSec * 1000;

    /**
     * Census of shortcuts before anything is touched.
     *
     * Compared against the same census afterwards to name anything this run left unlaunchable, the
     * Epic Games Launcher case, where the upgrade succeeded and the shortcuts stopped working. Failure
     * to take it is not fatal; the diff is simply skipped.
     *
     * Only taken when the run can actually create a shortcut. Enumerating four Start Menu trees and
     * resolving every .lnk through COM takes seconds on a well-populated machine, and it is dead time
     * at both ends of the run, spending it before forty pip upgrades, none of which has ever written
     * a .lnk in its life, is pure cost. Announced in the log either way, because an unexplained pause
     * before the first package looks like a hang.
     */
    const shortcutsBefore =
      this.settings.value.verifyShortcuts && touchesShortcuts(items)
        ? await this.censusStep(censusWords(platform.id).before)
        : null;

    const steps = planRunSteps(items, (id) => typeof getProvider(id)?.upgradeMany === 'function');
    let position = 0;
    // pacman -Syu syncs the databases first, so after it fails the AUR helper would install repo
    // dependencies from newer databases onto an older system: a partial upgrade. Those rows are skipped.
    let systemUpgradeUnfinished = false;
    for (const step of steps) {
      const at = { index: position, total: items.length };
      position += step.items.length;
      const id = step.items[0]!.provider;
      if (id === 'aur' && systemUpgradeUnfinished && !abort.signal.aborted) {
        for (const item of step.items) {
          this.patchJob(item.key, { status: 'skipped', detail: AUR_AFTER_FAILED_UPGRADE, retryable: false });
        }
        this.log.append(AUR_AFTER_FAILED_UPGRADE, 'warn', { provider: id });
        continue;
      }
      if (step.batch) await this.upgradeBatch(step.items, at, abort.signal, timeoutMs);
      else await this.upgradeOne(step.items[0]!, at, abort.signal, timeoutMs);
      if (id === 'pacman' && step.items.some((item) => this.jobStatus(item.key) !== 'success')) {
        systemUpgradeUnfinished = true;
      }
    }

    // Exit code 0 is the installer's word for it. Ask the manager whether the version actually moved.
    this.runState = { ...this.runState, activeKey: null };
    if (!abort.signal.aborted) await this.confirmUpdates(items, abort.signal);

    const cancelled = abort.signal.aborted;
    this.runState = {
      ...this.runState,
      phase: cancelled ? 'cancelled' : 'done',
      finishedAt: Date.now(),
      activeKey: null,
    };
    this.runAbort = null;

    const { updated, failed, skipped } = this.counters;
    this.log.append(
      `${cancelled ? 'Run cancelled' : 'Run complete'}, ${updated} updated · ${failed} failed · ${skipped} skipped.`,
      failed > 0 ? 'warn' : 'success',
    );
    if (this.keysAccepted > 0) {
      this.log.append(`${this.keysAccepted} signing key(s) accepted during this run.`, 'warn');
    }

    // "Exit code 0" is not the same as "still works". Name anything this run left unlaunchable.
    if (shortcutsBefore && updated > 0) {
      const after = await this.censusStep(censusWords(platform.id).after);
      if (after) {
        const broken = platform.diffBrokenApps(shortcutsBefore, after);
        if (broken.length > 0) {
          this.runState = { ...this.runState, brokenShortcuts: broken };
          this.log.append(
            censusWords(platform.id).broken(broken.length),
            'error',
          );
          for (const entry of broken) {
            this.log.append(`  ${entry.name} → ${entry.target}`, 'error');
          }
        }
      }
    }

    this.log.drain();
    this.pushRun();

    // Anything that succeeded is no longer an available update.
    this.dropSucceededItems();

    /**
     * Re-probe the managers themselves.
     *
     * A run frequently upgrades the tools doing the work, this session took npm 11.17.0 → 12.0.2,
     * choco 2.7.2 → 2.7.3 and pip 26.1.2 → 26.2, and the sidebar went on reporting the versions read
     * at startup. Cheap (one `--version` each) and it keeps the reported state true.
     */
    if (!cancelled) {
      this.log.append('Re-reading package manager versions.', 'system');
      await this.refreshProviders();
      this.log.drain();
    }

    return this.runState;
  }

  /** One package through `provider.upgrade`, the path every manager without `upgradeMany` takes. */
  private async upgradeOne(
    item: UpdateItem,
    at: { index: number; total: number },
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> {
    if (signal.aborted) {
      this.patchJob(item.key, { status: 'cancelled', detail: 'Cancelled before it started.' });
      return;
    }

    const info = this.infos.find((p) => p.id === item.provider);
    const provider = info ? getProvider(item.provider) : undefined;

    if (!info || !provider || !info.binary) {
      this.patchJob(item.key, {
        status: 'skipped',
        detail: `${item.provider} is no longer available.`,
      });
      return;
    }

    /*
      Switched off means off for runs too. Turning a manager off keeps its binary on `info` (so turning
      it back on needs no re-probe), and the binary was the only thing this loop checked, so a run
      started with its rows still selected upgraded them anyway. Re-read per item, because the switch
      can be flipped while a long run is in progress.
    */
    if (this.settings.value.disabledProviders.includes(item.provider)) {
      this.patchJob(item.key, {
        status: 'skipped',
        detail: `${info.label} is switched off in Settings.`,
      });
      return;
    }

    this.runState = { ...this.runState, activeKey: item.key };
    this.patchJob(item.key, { status: 'running', startedAt: Date.now() });

    this.log.rule(
      `[${at.index + 1}/${at.total}] ${item.name}, ${item.currentVersion} → ${item.availableVersion}`,
      { provider: item.provider, jobKey: item.key },
    );

    let result: CommandResult;
    try {
      result = await provider.upgrade(item, info, this.runtimeFor(item.provider, signal, timeoutMs, item.key));
    } catch (error) {
      const detail = describeError(error);
      this.log.append(detail, 'error', { provider: item.provider, jobKey: item.key });
      this.patchJob(item.key, {
        status: 'failed',
        detail,
        finishedAt: Date.now(),
        exitCode: null,
        retryable: false,
      });
      return;
    }

    const verdict = this.verdictFor(item.provider, result);
    if (verdict.restartPending) this.awaitingRestart.add(item.key);
    else this.awaitingRestart.delete(item.key);
    this.patchJob(item.key, {
      status: verdict.status,
      detail: verdict.detail,
      exitCode: result.code,
      finishedAt: Date.now(),
      retryable: verdict.retryable ?? false,
    });

    this.log.append(
      verdict.detail ?? (verdict.status === 'success' ? 'Updated.' : verdict.status),
      verdictLevel(verdict),
      { provider: item.provider, jobKey: item.key },
    );
  }

  /**
   * All of one manager's selected packages through `provider.upgradeMany`: one command, one password
   * prompt, one transaction. Every row shows as running, the single result is classified once and
   * applied to all of them, and `confirmUpdates` then settles each row on its own, so a transaction
   * that skipped one package does not report it as updated. A retry selects only the rows still
   * behind, so it re-batches exactly those.
   */
  private async upgradeBatch(
    batch: UpdateItem[],
    at: { index: number; total: number },
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> {
    const id = batch[0]!.provider;
    const patchAll = (patch: Partial<JobState>): void => {
      for (const item of batch) this.patchJob(item.key, patch);
    };

    if (signal.aborted) {
      patchAll({ status: 'cancelled', detail: 'Cancelled before it started.' });
      return;
    }

    const info = this.infos.find((p) => p.id === id);
    const provider = info ? getProvider(id) : undefined;

    if (!info || !provider?.upgradeMany || !info.binary) {
      patchAll({ status: 'skipped', detail: `${id} is no longer available.` });
      return;
    }
    if (this.settings.value.disabledProviders.includes(id)) {
      patchAll({ status: 'skipped', detail: `${info.label} is switched off in Settings.` });
      return;
    }

    this.runState = { ...this.runState, activeKey: batch[0]!.key };
    patchAll({ status: 'running', startedAt: Date.now() });

    const range = batch.length === 1 ? `${at.index + 1}` : `${at.index + 1}-${at.index + batch.length}`;
    this.log.rule(`[${range}/${at.total}] ${info.label}, ${batch.length} package(s) in one command`, {
      provider: id,
    });
    for (const item of batch) {
      this.log.append(`${item.name}, ${item.currentVersion} → ${item.availableVersion}`, 'system', {
        provider: id,
        jobKey: item.key,
      });
    }

    let result: CommandResult;
    try {
      result = await provider.upgradeMany(batch, info, this.runtimeFor(id, signal, timeoutMs));
    } catch (error) {
      const detail = describeError(error);
      this.log.append(detail, 'error', { provider: id });
      patchAll({ status: 'failed', detail, finishedAt: Date.now(), exitCode: null, retryable: false });
      return;
    }

    const verdict = this.verdictFor(id, result);
    // Restart-pending rows from a batch are still confirmed: a package transaction that wants a
    // reboot has still replaced the package, so the manager already reports the new version.
    for (const item of batch) this.awaitingRestart.delete(item.key);
    patchAll({
      status: verdict.status,
      detail: verdict.detail,
      exitCode: result.code,
      finishedAt: Date.now(),
      retryable: verdict.retryable ?? false,
    });

    this.log.append(
      verdict.detail ?? (verdict.status === 'success' ? 'Updated.' : verdict.status),
      verdictLevel(verdict),
      { provider: id },
    );
  }

  /** `classify`, plus counting the polkit prompt and any signing keys the command accepted. */
  private verdictFor(provider: ProviderId, result: CommandResult): Verdict {
    this.keysAccepted += result.keysAccepted ?? 0;
    const elevation = platform.elevation;
    if (result.viaPkexec && elevation.kind === 'polkit') {
      elevation.recordPrompt(pkexecOutcome(result.code) === 'declined');
    }
    return classify(provider, result);
  }

  cancelRun(): void {
    if (!this.isRunning) return;
    this.log.append('Cancelling, finishing the current package first.', 'warn');
    this.runAbort?.abort();
    // Mark everything not yet started so the UI reflects the decision immediately.
    this.runState = {
      ...this.runState,
      jobs: this.runState.jobs.map((job) =>
        job.status === 'queued'
          ? { ...job, status: 'cancelled', detail: 'Cancelled before it started.' }
          : job,
      ),
    };
    this.pushRun();
  }

  /**
   * Ask each manager again, and take back any "Updated" whose version did not move.
   *
   * A manager reports what the installer told it. Logitech G HUB's installer exits 0 within seconds
   * and leaves the real work to its own background updater, so winget printed "Successfully
   * installed", the row went green and dropped off the list, and `winget upgrade` went on offering
   * the same version afterwards. The only check that cannot be fooled is the one the scan already
   * does: is this package still listed, at the version it had before?
   *
   * One scan per manager that updated something, so a run of forty pip packages costs one more
   * `pip list`. A scan that fails proves nothing either way and changes nothing.
   *
   * Two kinds of success are left alone, because an unchanged version is not evidence against them.
   * An installer that finished "pending a restart" is expected to show its old version until then,
   * and telling the user to run it again would be the wrong advice. And a package whose installed
   * version the manager cannot read ("Unknown", or only a bound) reads the same before and after
   * whatever happened.
   */
  private async confirmUpdates(items: UpdateItem[], signal: AbortSignal): Promise<void> {
    const succeeded = (): UpdateItem[] =>
      items.filter(
        (item) =>
          !item.uncertain &&
          !this.awaitingRestart.has(item.key) &&
          this.runState.jobs.some((job) => job.key === item.key && job.status === 'success'),
      );
    const providerIds = [...new Set(succeeded().map((item) => item.provider))];
    if (providerIds.length === 0) return;

    this.log.append('Checking that each update took.', 'system');
    this.log.drain();
    const timeoutMs = this.settings.value.scanTimeoutSec * 1000;

    for (const id of providerIds) {
      if (signal.aborted) return;
      const info = this.infos.find((p) => p.id === id);
      const provider = info?.binary ? getProvider(id) : undefined;
      if (!info || !provider) continue;

      let now: UpdateItem[];
      try {
        now = await provider.scan(info, this.runtimeFor(id, signal, timeoutMs));
      } catch (error) {
        this.log.append(`${info.label}: could not confirm its updates, ${describeError(error)}`, 'warn', {
          provider: id,
        });
        continue;
      }
      if (signal.aborted) return;

      const stillOffered = new Map(now.map((item) => [item.key, item]));
      for (const item of succeeded().filter((candidate) => candidate.provider === id)) {
        const offered = stillOffered.get(item.key);
        if (!offered || offered.uncertain) continue;
        // A row standing for a set of packages carries a digest of what is installed: the set moved
        // when that changed, even if the mirror has published something new since.
        const tokens = item.stateToken !== undefined || offered.stateToken !== undefined;
        if (tokens ? offered.stateToken !== item.stateToken : offered.currentVersion !== item.currentVersion) continue;
        const detail = tokens
          ? `${info.label} reported success, but the packages it listed are still at their old versions. Scan again, or retry.`
          : `${info.label} reported success, but ${item.currentVersion} is still installed. ` +
            'Its installer may be finishing in the background, or the program may need closing first. ' +
            'Scan again in a few minutes, or retry.';
        this.patchJob(item.key, { status: 'failed', detail, retryable: true });
        this.log.append(`${item.name}: ${detail}`, 'warn', { provider: id, jobKey: item.key });
      }
    }
    this.log.drain();
  }

  /** Remove updated packages from the scan list so the table reflects reality without a rescan. */
  private dropSucceededItems(): void {
    const done = new Set(
      this.runState.jobs.filter((job) => job.status === 'success').map((job) => job.key),
    );
    if (done.size === 0) return;

    this.scanState = {
      ...this.scanState,
      items: this.scanState.items.filter((item) => !done.has(item.key)),
      results: this.scanState.results.map((result) => ({
        ...result,
        items: result.items.filter((item) => !done.has(item.key)),
      })),
    };
    this.pushScan();
  }

  // ── settings ────────────────────────────────────────────────────────────────────────────────

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const before = this.settings.value.disabledProviders.join(',');
    const next = await this.settings.patch(patch);
    if (next.disabledProviders.join(',') !== before) this.applyDisabledFlags();
    if (patch.skipped) this.dropSkippedItems();
    return next;
  }

  /**
   * Remove anything a new skip rule covers from the scan, here at the source.
   *
   * The renderer hides a package the moment it is skipped, but only in its own copy. This scan still
   * held it, and the snapshot pushed when a run ends (every run with a success sends one) put it
   * straight back in the table, the "waiting" count and "Update all", and kept it in the export.
   */
  private dropSkippedItems(): void {
    const rules = this.settings.value.skipped;
    const kept = this.scanState.items.filter((item) => !isSkipped(item, rules));
    if (kept.length === this.scanState.items.length) return;

    this.scanState = {
      ...this.scanState,
      items: kept,
      results: this.scanState.results.map((result) => ({
        ...result,
        items: result.items.filter((item) => !isSkipped(item, rules)),
      })),
    };
    this.pushScan();
  }

  // ── log export ──────────────────────────────────────────────────────────────────────────────

  async buildExport(format: LogExportFormat, appVersion: string, osVersion: string): Promise<string> {
    const meta: ExportMeta = {
      appVersion,
      electronVersion: process.versions.electron ?? 'unknown',
      osVersion,
      platform: platform.id,
      elevated: platform.elevation.kind === 'relaunch' ? await platform.elevation.isElevated() : false,
      adminPrompts: platform.elevation.kind === 'askpass' || platform.elevation.kind === 'polkit' ? platform.elevation.stats() : null,
      providers: this.infos.map((p) => ({
        label: p.label,
        version: p.version,
        available: p.available,
      })),
      packages: this.exportPackages(),
      ...this.counters,
    };
    return this.log.export(format, meta);
  }

  /**
   * The inventory that goes into an export: what was found, what happened to it, and where it lives.
   *
   * Built from the union of the scan and the run rather than from either alone. A package that
   * upgraded successfully is dropped from `scanState.items` the moment the run ends, that is what
   * keeps the table honest, so taking the list from the scan would give an export in which the
   * seventy-three successes simply do not appear.
   */
  private exportPackages(): ExportPackage[] {
    const jobs = new Map(this.runState.jobs.map((job) => [job.key, job]));
    const seen = new Set<string>();
    const out: ExportPackage[] = [];

    const push = (
      key: string,
      name: string,
      id: string,
      provider: ProviderId,
      from: string,
      to: string,
      location: string | null,
    ): void => {
      if (seen.has(key)) return;
      seen.add(key);
      const job = jobs.get(key);
      out.push({
        name,
        id,
        provider,
        from,
        to,
        location,
        status: job?.status ?? null,
        detail: job?.detail ?? null,
      });
    };

    for (const item of this.scanState.items) {
      push(
        item.key,
        item.name,
        item.id,
        item.provider,
        item.currentVersion,
        item.availableVersion,
        item.location,
      );
    }
    // Anything the run touched that the scan has since dropped, i.e. everything that worked.
    for (const job of this.runState.jobs) {
      const item = this.runItems.get(job.key);
      push(
        job.key,
        job.name,
        item?.id ?? job.key,
        job.provider,
        item?.currentVersion ?? 'unknown',
        job.targetVersion,
        item?.location ?? null,
      );
    }

    return out;
  }

  /**
   * Returns the seq of the "Log cleared." line, the first line the renderer should keep.
   *
   * That line is pushed to the renderer BEFORE this call returns, so a renderer that simply emptied
   * its pane on the reply erased it, and showed "0 lines" with Export disabled while the transcript
   * still held a line. Lines older than this seq are the ones the clear removed.
   */
  clearLog(): number {
    this.log.clear();
    const marker = this.log.append('Log cleared.', 'system');
    this.log.drain();
    return marker.seq;
  }

  dispose(): void {
    this.scanAbort?.abort();
    this.runAbort?.abort();
    this.log.dispose();
  }

  // ── internals ───────────────────────────────────────────────────────────────────────────────

  private runtimeFor(
    provider: ProviderId,
    signal: AbortSignal,
    timeoutMs: number,
    jobKey: string | null = null,
  ): ProviderRuntime {
    const context = { provider, jobKey };
    return {
      signal,
      timeoutMs,
      emit: (text: string, level: LogLevel) => {
        this.log.append(text, level, context);
      },
      options: {
        includeSelfUpdatingApps: this.settings.value.includeSelfUpdatingApps,
        signingKeys: this.settings.value.signingKeys,
      },
      emitStream: (text: string, stream: StreamName) => {
        // The stream chooses the default level; the line's content can override it. See classifyStderr.
        this.log.append(text, stream === 'stderr' ? classifyStderr(text) : 'stdout', context);
      },
    };
  }

  /** Take a shortcut census, announcing it first, and never let a failure end the run. */
  private async censusStep(message: string): Promise<ShortcutCensus | null> {
    this.log.append(message, 'system');
    this.log.drain();

    const started = Date.now();
    const census = await platform.takeAppCensus().catch(() => null);
    if (census === null) {
      this.log.append(censusWords(platform.id).unreadable, 'warn');
      return null;
    }

    this.log.append(
      censusWords(platform.id).read(census.size, ((Date.now() - started) / 1000).toFixed(1)),
      'system',
    );
    this.log.drain();
    return census;
  }

  private jobStatus(key: string): JobState['status'] | undefined {
    return this.runState.jobs.find((job) => job.key === key)?.status;
  }

  private patchJob(key: string, patch: Partial<JobState>): void {
    this.runState = {
      ...this.runState,
      jobs: this.runState.jobs.map((job) => (job.key === key ? { ...job, ...patch } : job)),
    };
    this.pushRun();
  }

  private pushScan(): void {
    this.sinks.onScan(this.scanState);
  }

  private pushRun(): void {
    this.sinks.onRun(this.runState);
  }
}

/**
 * Managers whose upgrades can write, move or delete a Start Menu / Desktop shortcut.
 *
 * pip, npm, pnpm, cargo and rustup put files in a library directory and a shim on PATH; none of them
 * has ever created a .lnk. Only the three that run real Windows installers are worth the census.
 */
// On a Mac the census checks /Applications, which only cask and App Store updates replace.
// On Linux the census reads the launcher directories, which rpm, pacman and AUR packages install into.
const SHORTCUT_WRITING_PROVIDERS = new Set<ProviderId>(['winget', 'chocolatey', 'scoop', 'brew-cask', 'mas', 'dnf', 'pacman', 'aur', 'flatpak']);

function touchesShortcuts(items: readonly UpdateItem[]): boolean {
  return items.some((item) => SHORTCUT_WRITING_PROVIDERS.has(item.provider));
}

// ── result classification ─────────────────────────────────────────────────────────────────────

interface Verdict {
  status: JobState['status'];
  detail: string | null;
  /** True when a second attempt has a real chance, the caller offers a retry pass for these. */
  retryable?: boolean;
  /** True when it succeeded but only takes effect after a restart, so the old version still shows. */
  restartPending?: boolean;
}

/**
 * Exit codes that mean "succeeded, but Windows wants a reboot". Treating these as failures would
 * make a perfectly good MSI install look broken.
 */
const REBOOT_CODES = new Set([1641, 3010]);

/**
 * winget's HRESULTs, transcribed from `AppInstallerErrors.h` in microsoft/winget-cli.
 *
 * Keyed by hex string because that is how they are documented and searched; Node reports the exit code
 * as a signed 32-bit integer, so `hresultOf()` converts before lookup. An earlier hand-written version
 * of this table had labels shifted by one, `0x8A150010` described as a hash mismatch when it is
 * `NO_APPLICABLE_INSTALLER`, and, worse, mapped `0x8A150109` to "must run as administrator" when it
 * actually means REBOOT_REQUIRED_TO_FINISH. That turned successful installs into reported failures.
 *
 * Three classes matter:
 *   success  ,  it worked; Windows just wants a reboot.
 *   skipped  ,  winget structurally cannot do this. Retrying is pointless.
 *   failed   ,  genuinely failed; `retryable` marks the ones worth a second attempt.
 */
const WINGET_CODES = new Map<string, Verdict>([
  // ── succeeded, pending a reboot ────────────────────────────────────────────────────────────
  ['0x8A150109', { status: 'success', detail: 'Updated. Windows needs a restart to finish.', restartPending: true }],
  [
    '0x8A15010A',
    { status: 'success', detail: 'Updated. A restart is required before it can be used.', restartPending: true },
  ],
  ['0x8A15010B', { status: 'success', detail: 'Updated. A restart has already been initiated.', restartPending: true }],
  ['0x8A15010D', { status: 'success', detail: 'Already at the latest version.' }],

  // ── nothing to do / winget cannot ──────────────────────────────────────────────────────────
  ['0x8A15002B', { status: 'skipped', detail: 'winget found no applicable upgrade for this package.' }],
  ['0x8A150014', { status: 'skipped', detail: 'No package matching that id is available any more.' }],
  ['0x8A150010', { status: 'skipped', detail: 'No installer in the manifest applies to this system.' }],
  ['0x8A150061', { status: 'skipped', detail: 'Already installed at this version.' }],
  ['0x8A150068', { status: 'skipped', detail: 'Pinned in winget. Unpin it first.' }],
  ['0x8A150069', { status: 'skipped', detail: 'This is a Store stub package; winget cannot upgrade it.' }],
  ['0x8A15004F', { status: 'skipped', detail: 'The available version is not newer than what is installed.' }],
  ['0x8A150050', { status: 'skipped', detail: 'The installed version is unknown, so winget will not upgrade it.' }],
  ['0x8A15010E', { status: 'skipped', detail: 'That would be a downgrade.' }],
  ['0x8A150114', { status: 'skipped', detail: 'This package does not support upgrading in place.' }],
  [
    '0x8A15008E',
    {
      status: 'skipped',
      detail:
        'Installed by a different technology than the manifest offers, so winget cannot upgrade it in place. Reinstall it to bring it under winget.',
    },
  ],

  // ── in use: the single most common recoverable failure ─────────────────────────────────────
  ['0x8A150101', { status: 'failed', detail: 'The package is in use. Close it and retry.', retryable: true }],
  ['0x8A150103', { status: 'failed', detail: 'A file it needs is in use. Close the app and retry.', retryable: true }],
  [
    '0x8A150111',
    {
      status: 'failed',
      detail: 'In use by a running application. Close it (and any background service it runs) and retry.',
      retryable: true,
    },
  ],
  ['0x8A150102', { status: 'failed', detail: 'Another install is already in progress. Retry shortly.', retryable: true }],
  /*
    PORTABLE_INSTALL_FAILED. Seen for real as `remove: Access is denied.: "...\LiteDB.dll"` while the
    program was running from that folder, inside the user's own profile. The generic text match read
    "Access is denied" and said to restart as admin, which cannot unlock a loaded DLL.
  */
  [
    '0x8A150052',
    {
      status: 'failed',
      detail:
        'winget could not replace the files, usually because the program is running. Close it and retry. If it is installed for all users, use "Restart as admin".',
      retryable: true,
    },
  ],

  // ── transient ─────────────────────────────────────────────────────────────────────────────
  ['0x8A150008', { status: 'failed', detail: 'The download failed.', retryable: true }],
  ['0x8A15002E', { status: 'failed', detail: 'The download was the wrong size.', retryable: true }],
  ['0x8A150086', { status: 'failed', detail: 'The downloaded installer was empty.', retryable: true }],
  ['0x8A150107', { status: 'failed', detail: 'No network connection.', retryable: true }],
  ['0x8A15006D', { status: 'failed', detail: 'The source service is unavailable.', retryable: true }],

  // ── permanent ─────────────────────────────────────────────────────────────────────────────
  ['0x8A150011', { status: 'failed', detail: 'The installer hash did not match. Nothing was installed.' }],
  ['0x8A15002D', { status: 'failed', detail: 'The installer failed its security check.' }],
  ['0x8A150006', { status: 'failed', detail: 'The installer ran but reported failure.', retryable: true }],
  ['0x8A150049', { status: 'failed', detail: 'The MSI install failed.', retryable: true }],
  ['0x8A150019', { status: 'failed', detail: 'This needs administrator rights. Use "Restart as admin".' }],
  ['0x8A150056', { status: 'failed', detail: 'The installer refuses to run elevated. Run unelevated.' }],
  ['0x8A150104', { status: 'failed', detail: 'A dependency is missing.' }],
  ['0x8A150105', { status: 'failed', detail: 'Not enough disk space.' }],
  ['0x8A150106', { status: 'failed', detail: 'Not enough memory.' }],
  ['0x8A15010F', { status: 'failed', detail: 'Blocked by system policy.' }],
  ['0x8A150113', { status: 'failed', detail: 'This system is not supported by the package.' }],
  ['0x8A15010C', { status: 'cancelled', detail: 'Cancelled during install.' }],
  ['0x8A150041', { status: 'failed', detail: 'Package agreements were not accepted.' }],
]);

/**
 * winget documents its exit codes as hex HRESULTs; Node hands us a number. Normalise for lookup.
 *
 * THE SIGN IS NOT DEPENDABLE, and assuming it was cost three packages their correct status. This
 * function used to bail on any non-negative code, on the stated premise that Node always reports an
 * exit code as a signed 32-bit int. It does not: on a real run, winget's
 * INSTALL_TECHNOLOGY_DIFFERENT arrived as the UNSIGNED 2316632206 rather than as -1978335090, so the
 * guard returned null, WINGET_CODES was never consulted, and three packages that winget had
 * structurally refused (`skipped`, not retryable, with an explanation) were reported as plain
 * failures carrying an unsearchable decimal. The run summary said "4 failed" when it should have said
 * "1 failed · 3 skipped".
 *
 * `>>> 0` maps both representations onto the same unsigned value, so either arrives as the same key.
 *
 * The facility check is what keeps that honest. Every code in WINGET_CODES sits in 0x8A15xxxx, so
 * anything else is an installer's own exit status wearing a plausible shape, and reporting it as an
 * HRESULT would be inventing a provenance it does not have.
 */
function hresultOf(code: number): string | null {
  if (!Number.isInteger(code)) return null;
  const unsigned = code >>> 0;
  // The second `>>> 0` is not redundant. JavaScript's bitwise operators return a SIGNED int32, so
  // `unsigned & 0xffff0000` comes back negative for anything with the top bit set, which every
  // 0x8A15xxxx code has, and would never compare equal to the positive facility constant.
  if (((unsigned & 0xffff0000) >>> 0) !== 0x8a150000) return null;
  return `0x${unsigned.toString(16).toUpperCase()}`;
}

function classify(provider: ProviderId, result: CommandResult): Verdict {
  if (result.cancelled) return { status: 'cancelled', detail: 'Cancelled.' };
  if (result.timedOut) {
    return { status: 'failed', detail: 'Timed out; the process was killed.', retryable: true };
  }
  if (result.spawnFailed) {
    return { status: 'failed', detail: firstUsefulLine(result) ?? 'The command could not be started.' };
  }
  // Through pkexec, 126 and 127 are pkexec's own answers, not the package manager's.
  if (result.viaPkexec) {
    const outcome = pkexecOutcome(result.code);
    if (outcome === 'declined') return { status: 'failed', detail: PKEXEC_DECLINED, retryable: true };
    if (outcome === 'unavailable') return { status: 'failed', detail: PKEXEC_UNAVAILABLE, retryable: false };
  }
  if (result.code === 0) {
    if (result.restartPending) {
      return { status: 'success', detail: 'Updated. Restart the computer to finish.', restartPending: true };
    }
    return { status: 'success', detail: provider === 'winget' ? installNote(result) : null };
  }
  // The provider read the transcript and knows the cause; the same command would fail the same way.
  if (result.failureDetail) return { status: 'failed', detail: result.failureDetail, retryable: false };
  // pacman's database lock (db.lck): another pacman, or an AUR helper, is mid-transaction.
  if (provider === 'pacman' && pacmanLockHeld(`${result.stderr}\n${result.stdout}\n${result.lines.join('\n')}`)) {
    return { status: 'failed', detail: 'Another package manager is running.', retryable: true };
  }

  if (result.code !== null && REBOOT_CODES.has(result.code)) {
    return { status: 'success', detail: 'Updated. Windows needs a restart to finish.', restartPending: true };
  }

  const hresult = result.code === null ? null : hresultOf(result.code);

  if (provider === 'winget' && hresult) {
    const known = WINGET_CODES.get(hresult);
    // Always append the HRESULT: "-1978335090" cannot be searched for, "0x8A15008E" can.
    if (known) {
      return { ...known, detail: known.detail ? `${known.detail} (${hresult})` : hresult };
    }
  }

  /*
    Every failure detail carries the code, including the two recognised-by-text cases below.
    Without it, an OBS upgrade that failed with 0x8A150111 reported only "Something is using this
    package", true, unsearchable, and indistinguishable in an exported log from the same message
    raised by choco for an entirely different reason.
  */
  const suffix = hresult ? ` (${hresult})` : result.code === null ? '' : ` (exit ${result.code})`;

  const combined = `${result.stderr}\n${result.stdout}`;
  if (sudoDeclined(combined)) {
    return { status: 'failed', detail: `Administrator password was not entered.${suffix}`, retryable: true };
  }
  if (provider === 'mas' && /not signed in|sign in to the app store|apple account/i.test(combined)) {
    return { status: 'failed', detail: `Sign in to the App Store and try again.${suffix}`, retryable: true };
  }
  if (looksLikePermissionFailure(combined)) {
    // Linux has no "Restart as admin": root comes from the password dialog, one command at a time.
    if (platform.id === 'linux') {
      return {
        status: 'failed',
        detail: result.viaPkexec
          ? `Access denied. The password dialog was declined or is not available here.${suffix}`
          : `Access denied: this folder is not writable by your user.${suffix}`,
      };
    }
    return {
      status: 'failed',
      detail: `Access denied, this package needs an elevated process. Try "Restart as admin".${suffix}`,
    };
  }

  // "in use" phrasing varies by installer; catching it generically covers the non-winget providers.
  if (/in use|being used by another|locked by|close .{0,30}and try again/i.test(combined)) {
    return {
      status: 'failed',
      detail: `Something is using this package. Close it and retry.${suffix}`,
      retryable: true,
    };
  }

  const detail = firstUsefulLine(result);
  return {
    status: 'failed',
    detail: detail ? `${detail}${suffix}` : `Failed${suffix}.`,
    // A bare non-zero exit with no recognised cause is worth one retry.
    retryable: true,
  };
}

/**
 * What a package's own manifest asks the user to be told once it has installed.
 *
 * winget prints a manifest's InstallationNotes after "Successfully installed", as one `Notes:` line.
 * It is the only place a package can say "restart before you use this", and exit code 0 says nothing
 * of the kind: upgrading WSL from 2.7 to 3.0 ended with a note that a restart is required for WSL to
 * work, and the row said only "Updated.", so the note was read by whoever happened to scroll the log.
 * Returned as the job's detail, it is on the row and in the result instead.
 */
function installNote(result: CommandResult): string | null {
  for (let i = result.lines.length - 1; i >= 0; i--) {
    const note = /^\s*Notes:\s*(\S.*)$/.exec(result.lines[i]!)?.[1];
    if (note) return `Updated. ${truncate(note.trim(), 240)}`;
  }
  return null;
}

/** Pick the line most likely to explain a failure: the last error-ish line, else the last line. */
function firstUsefulLine(result: CommandResult): string | null {
  const candidates = result.lines.filter((line) => line.trim().length > 0);
  if (candidates.length === 0) return null;

  for (let i = candidates.length - 1; i >= 0; i--) {
    const line = candidates[i]!;
    if (/error|fail|denied|cannot|unable|not found|invalid|refus/i.test(line)) {
      return truncate(line, 240);
    }
  }
  return truncate(candidates[candidates.length - 1]!, 240);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Group by provider (registry order), then by display name, so the table is stable across scans. */
function sortItems(items: UpdateItem[]): UpdateItem[] {
  const order = new Map<ProviderId, number>(providers.map((p: Provider, i: number) => [p.id, i]));
  return [...items].sort((a, b) => {
    const pa = order.get(a.provider) ?? 99;
    const pb = order.get(b.provider) ?? 99;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  });
}

/**
 * Exported for tests.
 *
 * `hresultOf` and `classify` decide what the user is told about every failed upgrade, and until the
 * sign bug above neither had a single test. The one thing that would have caught it is asserting the
 * unsigned form, so that is what tests/verdicts.test.ts does.
 */
/** The .app bundles a run will replace: Homebrew apps and App Store apps with a known location. */
export function appBundlesIn(items: readonly UpdateItem[]): string[] {
  return items
    .filter((i) => (i.provider === 'brew-cask' || i.provider === 'mas') && i.location?.endsWith('.app'))
    .map((i) => i.location!);
}

/** Update all order: table order, except macOS system updates, which go last because they may need a restart. */
/**
 * Hold a row back when the manager that installed the program is offering the same update.
 *
 * winget lists a Python that Chocolatey installed, so both offered it, both ran the installer, and had
 * only winget done it Chocolatey would have gone on believing the old version was there. The row is
 * held only while its owner's row is really on offer, and reaches at least the same version. With Chocolatey switched off, the package
 * skipped, or Chocolatey's catalogue a release behind winget's, nothing else would ever apply the
 * update, so the row stays live. That also keeps shared components honest: Chocolatey's Python
 * install recorded "Python Launcher" too, but no Chocolatey row updates the launcher by itself.
 */
export function holdDuplicates(items: UpdateItem[]): UpdateItem[] {
  const offered = new Map(
    items.filter((item) => !item.pinned).map((item) => [item.key.toLowerCase(), item]),
  );
  return items.map((item) => {
    const found = item.ownerKey ? offered.get(item.ownerKey.toLowerCase()) : undefined;
    /*
      Offering AN update is not offering THIS one. With Chocolatey a release behind (3.13.17 against
      winget's 3.13.18) holding the winget row would leave the newer release unapplied, so the owner
      must be going at least as far. A pair that cannot be compared is not held.
    */
    const reach = found ? compareVersions(found.availableVersion, item.availableVersion) : null;
    const owner = reach !== null && reach >= 0 ? found : undefined;
    return owner ? { ...item, pinned: true, source: `Updated through Chocolatey (${owner.id})` } : item;
  });
}

function verdictLevel(verdict: Verdict): LogLevel {
  return verdict.status === 'success' ? 'success' : verdict.status === 'failed' ? 'error' : 'warn';
}

/** One step of a run: a single package, or all of a batch manager's packages in one command. */
export interface RunStep<T> {
  batch: boolean;
  items: T[];
}

/** Why a run's AUR rows were skipped: its pacman step (the full system upgrade) did not succeed. */
export const AUR_AFTER_FAILED_UPGRADE =
  'The full system upgrade did not finish, so AUR packages were not built against a half-updated system.';

/**
 * Split the run queue into steps.
 *
 * Ordering rule: a provider that `batches` runs all of its queued items as one step, placed where its
 * first item stood, with its items in queue order. Every other item is a step of its own and keeps its
 * original relative order. The queue arrives grouped by provider (table order) in practice, but this
 * does not rely on it: a selection that interleaves two managers still gives a batch manager exactly
 * one command.
 */
export function planRunSteps<T extends { provider: ProviderId }>(
  items: readonly T[],
  batches: (id: ProviderId) => boolean,
): RunStep<T>[] {
  const steps: RunStep<T>[] = [];
  const batchOf = new Map<ProviderId, RunStep<T>>();
  for (const item of items) {
    if (!batches(item.provider)) {
      steps.push({ batch: false, items: [item] });
      continue;
    }
    const existing = batchOf.get(item.provider);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    const step: RunStep<T> = { batch: true, items: [item] };
    batchOf.set(item.provider, step);
    steps.push(step);
  }
  return steps;
}

export function orderForRun<T extends { provider: ProviderId }>(items: readonly T[]): T[] {
  return [
    ...items.filter((i) => i.provider !== 'softwareupdate'),
    ...items.filter((i) => i.provider === 'softwareupdate'),
  ];
}

export const __test = { hresultOf, classify, WINGET_CODES, touchesShortcuts };
