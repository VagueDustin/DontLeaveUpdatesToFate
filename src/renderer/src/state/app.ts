/**
 * app.ts: the renderer's stores and the one place that talks to the preload bridge.
 *
 * Components read stores and call the action functions here; none of them touch `window.fate`
 * directly. That keeps the IPC surface in one file and makes the data flow one-directional:
 * action → main process → push event → store → render.
 */

import type {
  AppInfo,
  AppSettings,
  ElevationState,
  LogExportFormat,
  LogLine,
  ProviderId,
  ProviderInfo,
  RunSnapshot,
  ScanSnapshot,
  SkipRule,
  UpdateItem,
  UpdateState,
} from '@shared/types';
import { isSkipped, skipKeyFor, skipVersionOf } from '@shared/types';
import { offeredItems } from '@shared/offered';
import { appendLines } from '@shared/loglines';
import { Store } from './store.js';
import { FOLDED_BY_DEFAULT, type RowState } from './workbench.js';

/** Lines held for display. The main process keeps 50k for export; the pane only needs scrollback. */
const RENDERER_LOG_CAP = 20_000;

export type ToastKind = 'success' | 'error' | 'info';

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
  /** Set when the toast offers an action, e.g. "Show in folder" after an export. */
  action?: { label: string; run: () => void };
  /** Playing its exit; removed once that has finished. */
  leaving?: boolean;
}

export interface UiState {
  query: string;
  /** null = every status. */
  statusFilter: RowState | null;
  /** A sidebar source name (a manager, or one Python); null = all of them. */
  sourceFilter: string | null;
  /** Show only rows whose version jump is a major one. */
  majorsOnly: boolean;
  /**
   * Ready rows the user has UNTICKED.
   *
   * Stored as exclusions rather than as a selection because the resting state is "update everything
   * that is ready": a row that arrives from a later scan, or comes back after a cancelled run, is in
   * the queue without anyone having to tick it.
   */
  excluded: ReadonlySet<string>;
  /** The package the Dossier is showing. */
  focusKey: string | null;
  /** Ledger groups the user has folded or unfolded, by name; see FOLDED_BY_DEFAULT. */
  folded: ReadonlySet<string>;
  /** Which face of the right-hand pane is up. */
  dossierTab: 'package' | 'log';
  showSettings: boolean;
  /** True when the terminal is scrolled away from the newest line. */
  terminalDetached: boolean;
}

export const appInfoStore = new Store<AppInfo | null>(null);

/** A manager's display name, for chips; falls back to its id. */
export function providerLabel(id: string, providers: readonly { id: string; label: string }[]): string {
  return providers.find((p) => p.id === id)?.label ?? id;
}

/** The platform from app info, or a user-agent guess before app info has arrived. */
export function uiPlatform(info: AppInfo | null): 'windows' | 'mac' | 'linux' {
  if (info) return info.platform;
  if (navigator.userAgent.includes('Macintosh')) return 'mac';
  return navigator.userAgent.includes('Linux') ? 'linux' : 'windows';
}
export const providersStore = new Store<ProviderInfo[]>([]);
export const scanStore = new Store<ScanSnapshot>({
  phase: 'idle',
  startedAt: null,
  finishedAt: null,
  inFlight: [],
  results: [],
  items: [],
});
export const runStore = new Store<RunSnapshot>({
  id: '',
  phase: 'idle',
  startedAt: null,
  finishedAt: null,
  jobs: [],
  activeKey: null,
  brokenShortcuts: [],
});
export const settingsStore = new Store<AppSettings>({
  disabledProviders: [],
  skipped: [],
  includeUncertain: false,
  scanOnLaunch: true,
  scanTimeoutSec: 180,
  updateTimeoutSec: 900,
  followTerminal: true,
  respectReducedMotion: true,
  glassEffects: true,
  verifyShortcuts: true,
  includeSelfUpdatingApps: false,
  checkForUpdates: true,
  signingKeys: 'refuse',
});
export const elevationStore = new Store<ElevationState>({
  // Until the main process answers, guess from the user agent so a Mac or Linux box never flashes a Windows-only notice.
  model: navigator.userAgent.includes('Macintosh')
    ? 'askpass'
    : navigator.userAgent.includes('Linux')
      ? 'polkit'
      : 'relaunch',
  isElevated: false,
  recommended: false,
});
export const updateStore = new Store<UpdateState>({
  stage: 'idle',
  current: '0.0.0',
  channel: 'dev',
  release: null,
  received: 0,
  total: 0,
  downloaded: null,
  verified: false,
  checkedAt: null,
  error: null,
  blocked: null,
  installCommand: null,
});
export const logStore = new Store<readonly LogLine[]>([]);
export const toastStore = new Store<readonly Toast[]>([]);
export const uiStore = new Store<UiState>({
  query: '',
  statusFilter: null,
  sourceFilter: null,
  majorsOnly: false,
  excluded: new Set(),
  focusKey: null,
  folded: new Set(FOLDED_BY_DEFAULT),
  dossierTab: 'package',
  showSettings: false,
  terminalDetached: false,
});

// ── toasts ────────────────────────────────────────────────────────────────────────────────────

let toastSeq = 0;

/** Most toasts on screen at once. The rest are counted in a "+N more" line, never dropped. */
const MAX_TOASTS = 4;
/** Confirmations get out of the way; errors stay until dismissed (fate-brand Toast spec). */
const TOAST_TTL_MS = 4_500;
/** Matches --dur-base, the exit transition. */
const TOAST_EXIT_MS = 200;

/** Live timers for non-error toasts, with the time each has left, so hovering can pause them. */
const toastTimers = new Map<number, { remaining: number; startedAt: number; timer: ReturnType<typeof setTimeout> | null }>();
let toastsPaused = false;
/** The toast under the pointer. Dismissing it ends the pause: a removed element sends no pointerleave. */
let hoveredToast: number | null = null;

function armToast(id: number, remaining: number): void {
  const timer = toastsPaused ? null : setTimeout(() => dismissToast(id), remaining);
  toastTimers.set(id, { remaining, startedAt: Date.now(), timer });
}

export function toast(kind: ToastKind, text: string, action?: Toast['action']): void {
  const id = ++toastSeq;
  const entry: Toast = action ? { id, kind, text, action } : { id, kind, text };
  toastStore.set((prev) => [...prev, entry]);
  if (kind !== 'error') armToast(id, TOAST_TTL_MS);
}

export function dismissToast(id: number): void {
  if (hoveredToast === id) resumeToasts();
  const timer = toastTimers.get(id);
  if (timer?.timer) clearTimeout(timer.timer);
  toastTimers.delete(id);
  if (!toastStore.get().some((t) => t.id === id && !t.leaving)) return;
  toastStore.set((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
  setTimeout(() => toastStore.set((prev) => prev.filter((t) => t.id !== id)), TOAST_EXIT_MS);
}

/** Pointer over the stack: stop every countdown where it is. */
export function pauseToasts(id: number | null = null): void {
  hoveredToast = id;
  if (toastsPaused) return;
  toastsPaused = true;
  const now = Date.now();
  for (const [id, entry] of toastTimers) {
    if (entry.timer) clearTimeout(entry.timer);
    toastTimers.set(id, { remaining: Math.max(0, entry.remaining - (now - entry.startedAt)), startedAt: now, timer: null });
  }
}

/** Pointer gone: carry on with the time each toast had left. */
export function resumeToasts(): void {
  hoveredToast = null;
  if (!toastsPaused) return;
  toastsPaused = false;
  for (const [id, entry] of toastTimers) armToast(id, entry.remaining);
}

/** The newest MAX_TOASTS toasts, and how many older ones are waiting behind them. */
export function visibleToasts(all: readonly Toast[]): { shown: Toast[]; more: number } {
  const shown = all.slice(-MAX_TOASTS);
  return { shown, more: all.length - shown.length };
}

// ── motion preference ─────────────────────────────────────────────────────────────────────────

const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

/**
 * Reflect the effective motion preference onto <html data-motion>.
 *
 * Every decorative animation is disabled through that one attribute rather than a media query
 * repeated per rule, and `respectReducedMotion: false` lets a user who has the OS switch on for
 * other reasons still see this app's animations.
 */
function applyMotion(): void {
  const respect = settingsStore.get().respectReducedMotion;
  const reduce = respect && motionQuery.matches;
  document.documentElement.dataset.motion = reduce ? 'off' : 'on';
}

motionQuery.addEventListener('change', applyMotion);
settingsStore.subscribe(applyMotion);

// ── glass preference ──────────────────────────────────────────────────────────────────────────

const transparencyQuery = window.matchMedia('(prefers-reduced-transparency: reduce)');

/**
 * Reflect the effective glass preference onto <html data-glass>, exactly as applyMotion does.
 *
 * Either lever turns it off: the setting, or the OS asking for reduced transparency. The setting is
 * the one that can be trusted, Chromium's documented mapping for prefers-reduced-transparency is
 * macOS, and whether it reaches Windows Settings is unverified, so the media query is treated as a
 * bonus rather than the mechanism.
 */
function applyGlass(): void {
  const wanted = settingsStore.get().glassEffects;
  const off = !wanted || transparencyQuery.matches;
  document.documentElement.dataset.glass = off ? 'off' : 'on';
}

transparencyQuery.addEventListener('change', applyGlass);
settingsStore.subscribe(applyGlass);

// ── view helpers ──────────────────────────────────────────────────────────────────────────────

export function setQuery(query: string): void {
  uiStore.set((prev) => ({ ...prev, query }));
}

/** Selecting the filter that is already on turns it off, so one control both sets and clears. */
export function setStatusFilter(statusFilter: RowState | null): void {
  uiStore.set((prev) => ({ ...prev, statusFilter: prev.statusFilter === statusFilter ? null : statusFilter }));
}

export function setSourceFilter(sourceFilter: string | null): void {
  uiStore.set((prev) => ({ ...prev, sourceFilter: prev.sourceFilter === sourceFilter ? null : sourceFilter }));
}

export function toggleMajorsOnly(): void {
  uiStore.set((prev) => ({ ...prev, majorsOnly: !prev.majorsOnly }));
}

/** Escape's "clear what is narrowing the list". Returns false when nothing was. */
export function clearFilters(): boolean {
  const { statusFilter, sourceFilter, majorsOnly } = uiStore.get();
  if (!statusFilter && !sourceFilter && !majorsOnly) return false;
  uiStore.set((prev) => ({ ...prev, statusFilter: null, sourceFilter: null, majorsOnly: false }));
  return true;
}

export function toggleExcluded(key: string): void {
  uiStore.set((prev) => {
    const next = new Set(prev.excluded);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return { ...prev, excluded: next };
  });
}

/** Tick or untick a whole group at once. */
export function setExcluded(keys: Iterable<string>, excluded: boolean): void {
  uiStore.set((prev) => {
    const next = new Set(prev.excluded);
    for (const key of keys) {
      if (excluded) next.add(key);
      else next.delete(key);
    }
    return { ...prev, excluded: next };
  });
}

export function setFocus(focusKey: string | null): void {
  uiStore.set((prev) => (prev.focusKey === focusKey ? prev : { ...prev, focusKey }));
}

export function toggleFolded(group: string): void {
  uiStore.set((prev) => {
    const next = new Set(prev.folded);
    if (next.has(group)) next.delete(group);
    else next.add(group);
    return { ...prev, folded: next };
  });
}

export function setDossierTab(dossierTab: UiState['dossierTab']): void {
  uiStore.set((prev) => (prev.dossierTab === dossierTab ? prev : { ...prev, dossierTab }));
}

export function setShowSettings(showSettings: boolean): void {
  uiStore.set((prev) => ({ ...prev, showSettings }));
}

export function setTerminalDetached(terminalDetached: boolean): void {
  uiStore.set((prev) =>
    prev.terminalDetached === terminalDetached ? prev : { ...prev, terminalDetached },
  );
}

// ── actions ───────────────────────────────────────────────────────────────────────────────────

export async function startScan(): Promise<void> {
  // A new scan is a new list, so yesterday's unticked rows do not carry over.
  uiStore.set((prev) => (prev.excluded.size === 0 ? prev : { ...prev, excluded: new Set() }));
  await window.fate.scan.start();
}

export async function cancelScan(): Promise<void> {
  await window.fate.scan.cancel();
}

/**
 * `continueRun` keeps the finished run on screen and folds these results into it.
 *
 * Used by "Retry failed": the seventy-three rows that already say "Updated" are the record of what
 * just happened, and starting a fresh run to retry one of them threw that record away.
 */
export async function startRun(keys: string[], continueRun = false): Promise<void> {
  if (keys.length === 0) return;
  await window.fate.run.start(keys, continueRun);
}

export async function cancelRun(): Promise<void> {
  await window.fate.run.cancel();
}

export async function refreshProviders(): Promise<void> {
  await window.fate.providers.refresh();
  elevationStore.set(await window.fate.elevation.state());
}

/** macOS: install mas with Homebrew, then refresh the provider list. */
export async function installMas(): Promise<void> {
  await window.fate.providers.installMas();
}

export async function patchSettings(patch: Partial<AppSettings>): Promise<void> {
  settingsStore.set(await window.fate.settings.set(patch));
}

/**
 * Skip a package: for this version only, or for good.
 *
 * A "forever" rule replaces any version-specific rule for the same package, so choosing "never" after
 * "skip this version" does not leave a redundant entry behind in Settings.
 */
export async function skipPackage(item: UpdateItem, scope: 'version' | 'forever'): Promise<void> {
  const key = skipKeyFor(item);
  const version = scope === 'forever' ? null : skipVersionOf(item);
  const existing = settingsStore.get().skipped;

  const kept =
    scope === 'forever'
      ? existing.filter((rule) => rule.key !== key)
      : existing.filter((rule) => !(rule.key === key && rule.version === version));

  const rule: SkipRule = { key, version, name: item.name, at: Date.now() };
  await patchSettings({ skipped: [...kept, rule] });

  toast(
    'info',
    scope === 'forever'
      ? `${item.name} will not be offered again.`
      : item.skipToken
        ? `${item.name} skipped. It will reappear when the set of updates changes.`
        : `${item.name} ${item.availableVersion} skipped. It will reappear when a newer version is released.`,
  );
  // Drop it from the current view straight away rather than waiting for a rescan.
  scanStore.set((prev) => ({
    ...prev,
    items: prev.items.filter((candidate) => !isSkipped(candidate, [rule])),
  }));
}

/** Remove a skip rule, so the package is offered again. */
export async function unskip(rule: SkipRule): Promise<void> {
  const remaining = settingsStore
    .get()
    .skipped.filter((candidate) => !(candidate.key === rule.key && candidate.version === rule.version));
  await patchSettings({ skipped: remaining });
}

export async function toggleProviderEnabled(id: ProviderId): Promise<void> {
  const current = settingsStore.get().disabledProviders;
  const disabled = current.includes(id)
    ? current.filter((p) => p !== id)
    : [...current, id];
  await patchSettings({ disabledProviders: disabled });
}

/**
 * Drop what the main process dropped, and nothing more.
 *
 * Its "Log cleared." line arrives as a push BEFORE this call resolves, so emptying the pane here
 * erased it: the pane said "0 lines" and disabled Export while the transcript still held that line.
 * Keeping everything from the returned seq on also keeps any line that streamed in meanwhile.
 */
export async function clearLog(): Promise<void> {
  const firstKept = await window.fate.log.clear();
  logStore.set((prev) => prev.filter((line) => line.seq >= firstKept));
}

export async function exportLog(format: LogExportFormat): Promise<void> {
  const outcome = await window.fate.log.export(format);
  if (outcome.error) {
    toast('error', `Could not write the log: ${outcome.error}`);
    return;
  }
  if (!outcome.saved || !outcome.path) return;

  const path = outcome.path;
  toast('success', `Log exported to ${basename(path)}`, {
    label: 'Show in folder',
    run: () => void window.fate.reveal(path),
  });
}

/** Open Explorer at a package's install location, telling the user when it is not there. */
export async function revealLocation(path: string, name: string): Promise<void> {
  const shown = await window.fate.reveal(path);
  if (!shown) toast('error', `${name} is not at ${path} any more.`);
}

/** Put a path on the clipboard, via the main process, see `copyText` in the preload. */
export async function copyPath(path: string): Promise<void> {
  if (await window.fate.copyText(path)) toast('success', 'Path copied.');
  else toast('error', 'The clipboard refused the copy.');
}

// ── self-update ───────────────────────────────────────────────────────────────────────────────

/** Ask GitHub now. Used by the Settings button, so failures are surfaced rather than swallowed. */
export async function checkForUpdate(): Promise<void> {
  const state = await window.fate.selfUpdate.check();
  if (state) updateStore.set(state);
  if (state?.stage === 'current') toast('success', `You are on the latest release (${state.current}).`);
  if (state?.stage === 'error' && state.error) toast('error', state.error);
}

export async function downloadUpdate(): Promise<void> {
  const state = await window.fate.selfUpdate.download();
  if (state) updateStore.set(state);
  if (state?.stage === 'error' && state.error) toast('error', state.error);
}

export async function cancelUpdateDownload(): Promise<void> {
  await window.fate.selfUpdate.cancel();
}

/**
 * Hand over to the new build. The window closes; a helper waits for this process to go and then
 * either runs the installer or swaps the portable exe.
 */
export async function installUpdate(): Promise<void> {
  const started = await window.fate.selfUpdate.install();
  if (!started) toast('error', 'This build cannot install an update for itself.');
}

/**
 * Hide the bar without changing anything.
 *
 * Deliberately not persisted: "not now" is about this sitting, and a preference that silently
 * suppresses an update notice forever is how software ends up years behind with the user believing
 * they are current. The next launch asks again.
 */
export function dismissUpdate(): void {
  updateStore.set((prev) => (prev.stage === 'idle' ? prev : { ...prev, stage: 'idle' }));
}

export async function relaunchElevated(): Promise<void> {
  const started = await window.fate.elevation.relaunch();
  if (!started) toast('info', 'Elevation was declined, nothing was changed.');
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

// ── bootstrap ─────────────────────────────────────────────────────────────────────────────────

/** Wire up push events and pull the initial state. Called once from `main.tsx`. */
export async function initialise(): Promise<void> {
  window.fate.providers.onUpdate((list) => providersStore.set(list));
  window.fate.scan.onUpdate((snapshot) => scanStore.set(snapshot));
  window.fate.run.onUpdate((snapshot) => runStore.set(snapshot));
  window.fate.settings.onUpdate((settings) => settingsStore.set(settings));
  window.fate.selfUpdate.onUpdate((state) => updateStore.set(state));

  window.fate.log.onAppend((batch) => {
    logStore.set((prev) => appendLines(prev, batch, RENDERER_LOG_CAP));
  });

  const [info, settings, providers, scan, run, logs, elevation, update] = await Promise.all([
    window.fate.getAppInfo(),
    window.fate.settings.get(),
    window.fate.providers.list(),
    window.fate.scan.snapshot(),
    window.fate.run.snapshot(),
    window.fate.log.snapshot(),
    window.fate.elevation.state(),
    window.fate.selfUpdate.state(),
  ]);

  appInfoStore.set(info);
  settingsStore.set(settings);
  providersStore.set(providers);
  scanStore.set(scan);
  runStore.set(run);
  // Merged, not replaced: lines can stream in while the snapshot is in flight, and `elevation.state`
  // spawns a process, so that window is easily long enough for the launch scan to log into it.
  logStore.set((streamed) => appendLines(logs.slice(-RENDERER_LOG_CAP), streamed, RENDERER_LOG_CAP));
  elevationStore.set(elevation);
  if (update) updateStore.set(update);

  applyMotion();
}

// ── derived reads ─────────────────────────────────────────────────────────────────────────────

/** The only definition of "updates waiting". In `shared` so it can be tested without a DOM. */
export { offeredItems };
