# Linux Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Don't Leave Updates To Fate natively on Fedora, Arch and CachyOS from this codebase, scanning and updating dnf, pacman, the AUR, Flatpak and firmware alongside the shared managers, without changing Windows or macOS behaviour.

**Architecture:** Linux becomes a third `PlatformServices` implementation and a third provider list. Root commands go through `pkexec` behind a new `polkit` elevation kind. Providers may upgrade all their selected items in one command (`upgradeMany`), which the session settles per item with the existing post-run confirmation. Signing-key prompts are answered by the app, not by `-y`, so the strict default holds.

**Tech Stack:** Electron 43, React 19.3, TypeScript 7, Vitest 5, electron-builder 26 (`rpm`, `pacman`, `AppImage` targets), podman for Arch and CachyOS fixtures.

**Spec:** `docs/superpowers/specs/2026-12-09-linux-port-design.md`. Read it first; section numbers below refer to it.

## Global Constraints

- No `shell: true`, and nothing spawned outside `src/main/exec.ts`. Arguments pass `assertSafeArg`; package ids pass `isSafePackageId`.
- Parser fixtures are verbatim captured output in `tests/fixtures/`, never hand-written samples. Replace usernames in paths with `dev`.
- No raw colour values in product source (`npm run lint:brand`).
- No em dashes anywhere: code comments, docs, UI copy, commit messages.
- Windows and macOS behaviour and tests stay unchanged. `npm run verify` passes on `windows-latest`, `macos-latest` and `ubuntu-latest`.
- Node 22 for the gate. The development machine has Node 20, where four renderer test files fail to load with `navigator is not defined`; that is not a product failure. Use `npx -y node@22 node_modules/vitest/vitest.mjs run` or install Node 22.
- The app never runs as root, never installs a polkit policy, and never reads, stores or logs a password.
- A scan never imports a signing key, whatever the setting says. Scans run with stdin closed.
- A dnf or pacman transaction running as root is never killed, by Cancel or by timeout.
- pip never receives `--break-system-packages`. The app never installs an AUR helper.
- Never run a real upgrade on the development machine without Dustin's say-so (`AGENTS.md`). Real upgrades inside disposable podman containers are fine.
- Do not bump `package.json` version, edit release history or create tags.
- Linux artifact names: `DontLeaveUpdatesToFate-<version>-x86_64.<ext>`.
- Commit subjects: short imperative, describing the behaviour change. End each message with `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. This machine has no git identity; commit with `git -c user.name="Dustin Szabo" -c user.email="127912586+VagueDustin@users.noreply.github.com" commit ...` and do not change git config.
- Call Context7 before writing electron-builder configuration (user's global rule).

## Review Focus

1. **A package transaction asks a question the app does not recognise** (a dnf or pacman prompt in another locale, a new wording): strict mode must not answer yes to it. Unknown prompt takes the manager's default for pacman and "no" for dnf, and the run is forced to `LC_ALL=C`. Test in Tasks 8 and 11.
2. **User dismisses the polkit dialog, or no polkit agent is running** (a bare window manager): that batch fails with a plain sentence and the rest of the run continues. Test in Task 4 and Task 5.
3. **Cancel pressed while pacman is mid-transaction:** the transaction finishes, nothing after it starts, and the run is only reported cancelled once it has exited. Test in Task 5.
4. **A stray manager binary** (`pacman` installed on Fedora, `dnf5` on Arch): must not appear as a system source. Test in Tasks 8 and 11.
5. **App launched from a desktop launcher with a slow or noisy login shell** (fish, a banner, a 5 second rc file): the env lookup times out at 3 seconds and falls back to the fixed Linux path list. Test in Task 2.

---

### Task 1: Linux is its own platform

**Files:**
- Modify: `src/main/platform/types.ts`, `src/main/platform/index.ts`, `src/main/providers/index.ts`, `src/shared/types.ts`, `tests/platform.test.ts`, `tests/providers-order.test.ts`, `.github/workflows/ci.yml`
- Create: `src/main/platform/linux.ts`, `tests/linux-platform.test.ts`, `tests/fixtures/os-release-fedora.txt`, `tests/fixtures/os-release-cachyos.txt`

**Interfaces:**
- Produces: `PlatformId = 'windows' | 'mac' | 'linux'`; `linuxPlatform: PlatformServices` (id `'linux'`); `parseOsRelease(text: string, kernel: string): string`; `providersFor('linux')`; `ElevationModel` kind `'polkit'` (type only here, see Task 4); `AppInfo.platform` and `ExportMeta.platform` accept `'linux'`.

- [ ] **Step 1: Failing tests.** In `tests/platform.test.ts` change the selection test to expect `'linux'` when `process.platform === 'linux'`. In `tests/linux-platform.test.ts`:

```ts
expect(linuxPlatform.id).toBe('linux');
expect(linuxPlatform.elevation.kind).toBe('polkit');
expect(parseOsRelease(fixture('os-release-fedora.txt'), '7.3.8-300.fc45.x86_64'))
  .toBe('Fedora Linux 45 (Workstation Edition), kernel 7.3.8-300.fc45.x86_64');
expect(parseOsRelease('', '6.1.0')).toBe('Linux, kernel 6.1.0');
```

In `tests/providers-order.test.ts`: `providersFor('linux').map(p => p.id)` equals `['uv-tool','uv-python','npm','pnpm','pip','cargo','rustup']` for now, and contains no Windows or macOS system source. Capture the Fedora fixture with `cat /etc/os-release`; the CachyOS one comes from Task 11's container (leave a note and add its assertion there).

- [ ] **Step 2: Run** `npx vitest run tests/platform.test.ts tests/linux-platform.test.ts tests/providers-order.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** `platform/index.ts` selects `darwin` → mac, `linux` → linux, else windows. `providersFor` gains a `linuxProviders` list (empty system list for now, plus `uvToolProvider`, `uvPythonProvider`). `linux.ts`: `revealInFileManager: revealWithShell`; `osDescription` reads `/etc/os-release` with `readFile` and `os.release()`; `loginShellEnv`, `takeAppCensus`, `diffBrokenApps` are stubs returning `null` / an empty census until Task 2; `elevation` is a `polkit` object whose `wrap` throws "not implemented" until Task 4. Then grep `platform.id === 'mac'`, `platform.id !== 'mac'`, `process.platform` across `src/` and decide each for Linux; in particular `censusWords`, the mac-only bundle warning in `session.ts`, and `updateTarget()` in `index.ts`.

- [ ] **Step 4: Run** the three test files, then `npm run typecheck`. Expected: PASS.

- [ ] **Step 5: CI.** Add a `verify-linux` job to `ci.yml` on `ubuntu-latest`, same steps as `verify-macos`. Update the file's header comment to name three platforms.

- [ ] **Step 6: Commit** "Give Linux its own platform and provider list".

### Task 2: PATH and the broken-app census on Linux

**Files:**
- Rename: `src/main/platform/mac-env.ts` → `src/main/platform/login-env.ts` (`git mv`), `tests/mac-env.test.ts` → `tests/login-env.test.ts`
- Create: `src/main/platform/desktop-apps.ts`, `tests/desktop-apps.test.ts`, `tests/fixtures/desktop/*.desktop` (copy four real entries from `/usr/share/applications`, including one with `TryExec` and one Flatpak export)
- Modify: `src/main/platform/linux.ts`, `src/main/platform/mac.ts`, `src/main/index.ts`, `src/main/session.ts`

**Interfaces:**
- Produces: `fallbackPathFor(os: 'mac' | 'linux', home: string): string[]`; `parseDesktopEntry(text: string): { name: string; program: string } | null` (program is `TryExec`, else the first word of `Exec`, with field codes and a leading `env VAR=...` skipped; null for `Hidden=true`, `NoDisplay` is still counted); `takeDesktopCensusIn(dirs: string[], pathDirs: string[]): Promise<AppCensus>`.

- [ ] **Step 1: Failing tests.** `fallbackPathFor('linux', '/home/dev')` equals `['/home/dev/.local/bin','/home/dev/.cargo/bin','/usr/local/bin','/usr/bin','/usr/sbin','/var/lib/flatpak/exports/bin']`. Review Focus 5: a fake runner that resolves after 5s makes `readLoginShellEnv` return null within `LOGIN_SHELL_TIMEOUT_MS`; output with a banner before the first NUL entry still parses. `parseDesktopEntry` on each fixture returns the expected program; a census over a temp dir marks an entry unhealthy when its program is missing from `pathDirs`, and `diffBrokenShortcuts(before, after)` reports exactly that entry.

- [ ] **Step 2: Run** the two test files. Expected: FAIL.

- [ ] **Step 3: Implement.** Keep `login-env.ts` exports as they are and move the macOS fallback list behind `fallbackPathFor`. In `index.ts` the startup env adoption runs when `platform.id !== 'windows'`. `linux.ts` wires `loginShellEnv` (default shell `/bin/bash`) and `takeAppCensus` over `/usr/share/applications`, `/usr/local/share/applications`, `~/.local/share/applications`, `/var/lib/flatpak/exports/share/applications`, `~/.local/share/flatpak/exports/share/applications`. In `session.ts` add Linux wording to `censusWords` ("app launchers") and leave `SHORTCUT_WRITING_PROVIDERS` for Tasks 8 to 12 to extend.

- [ ] **Step 4: Run** `npm run verify`. Expected: PASS apart from the Node 20 note above.

- [ ] **Step 5: Commit** "Read the login shell's PATH and census app launchers on Linux".

### Task 3: The window and the renderer know Linux

**Files:**
- Modify: `src/renderer/src/state/app.ts`, `src/shared/keys.ts`, `src/shared/types.ts` (`ElevationState.model` gains `'polkit'`), `src/renderer/src/components/WindowBar.tsx` and any component that branches on `model === 'askpass'` or on `uiPlatform`, `src/renderer/preview.tsx`, `src/main/index.ts`, `tests/keys.test.ts`

**Interfaces:**
- Produces: `UiPlatform` includes `'linux'`; `fileManagerName('linux') === 'Files'`; `shortcutLabel('F', 'linux') === 'Ctrl+F'`.

- [ ] **Step 1: Failing tests** for the two `keys.ts` values above, and a renderer test that with `elevationStore` model `'polkit'` no "Restart as admin" control is rendered.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** User-agent guess: `Macintosh` → mac, `Linux` → linux (`model: 'polkit'`), else windows. The window stays `frame: false` on Linux and uses the Windows title bar buttons. `index.ts` reports `model: 'polkit'`, `isElevated: false`.
- [ ] **Step 4: Run** `npm run verify`, then `npm run dev` on this machine: confirm the window opens, drags by the title bar, resizes from its edges, maximizes and restores, under Wayland. Repeat with `npm run dev -- --ozone-platform=x11`. Record both results in the commit body. If frameless resize fails on either, stop and report.
- [ ] **Step 5: Commit** "Draw the title bar and name the file manager on Linux".

### Task 4: Administrator rights through polkit

**Files:**
- Create: `src/main/platform/polkit.ts`, `tests/polkit.test.ts`
- Modify: `src/main/platform/linux.ts`, `src/main/platform/types.ts`

**Interfaces:**
- Produces:
```ts
export function wrapWithPkexec(pkexec: string, file: string, args: string[]): { file: string; args: string[] };
/** 126: dialog dismissed. 127: not authorized or no agent. */
export function pkexecOutcome(code: number | null): 'declined' | 'unavailable' | null;
export const PKEXEC_DECLINED = 'Administrator password was not entered.';
export const PKEXEC_UNAVAILABLE = 'No password dialog is available in this desktop session, so this needs a terminal.';
// ElevationModel 'polkit': { kind; available(): Promise<boolean>; wrap(file, args); stats(); recordPrompt(declined) }
```

- [ ] **Step 1: Failing tests.** `wrapWithPkexec('/usr/bin/pkexec','/usr/bin/dnf5',['upgrade','vim'])` equals `{ file:'/usr/bin/pkexec', args:['/usr/bin/dnf5','upgrade','vim'] }`; it throws when `file` is not absolute. `pkexecOutcome(126) === 'declined'`, `(127) === 'unavailable'`, `(0) === null`, `(1) === null`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `linux.ts` resolves `pkexec` with `resolveBinary` on first use; `available()` is false when it is missing; `wrap` throws `PKEXEC_UNAVAILABLE` then.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** "Ask for administrator rights through the desktop's own dialog on Linux".

### Task 5: One command per manager

**Files:**
- Modify: `src/main/providers/types.ts`, `src/main/session.ts`, `src/main/exec.ts`
- Create: `tests/session-batch.test.ts`

**Interfaces:**
- Consumes: `pkexecOutcome`, `PKEXEC_DECLINED`, `PKEXEC_UNAVAILABLE`.
- Produces:
```ts
// Provider
upgradeMany?(items: UpdateItem[], info: ProviderInfo, rt: ProviderRuntime): Promise<CommandResult>;
// exec.ts RunOptions
/** Never signal this process: on cancel or timeout, keep waiting and report through onOverrun. */
uninterruptible?: boolean;
onOverrun?: (reason: 'cancel' | 'timeout') => void;
// providers/util.ts RunOptions passes both through.
```

- [ ] **Step 1: Failing tests** with fake providers, in the style of `tests/session-skip.test.ts`:
  - three items of a batch provider produce one `upgradeMany` call with all three, and no `upgrade` call;
  - items of a non-batch provider between them still run one by one, and run order follows provider order then item order;
  - a batch result of code 0 followed by a confirm pass where one item is still behind leaves that one failed and the other two success;
  - batch exit 126 marks all three failed with `PKEXEC_DECLINED`, and the next provider's items still run (Review Focus 2);
  - Review Focus 3: cancel while an `uninterruptible` command is in flight does not call `killTree`, logs "Finishing the transaction, then stopping.", leaves later items `cancelled`, and the run phase becomes `cancelled` only after the command resolves;
  - timeout on an `uninterruptible` command does not resolve it with `timedOut`; `onOverrun('timeout')` fires once.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** In the run loop, group consecutive queued items by provider; when the provider has `upgradeMany`, patch every job to `running`, call it once, classify once, patch every job, and let `confirmUpdates` settle each. Restart-pending rows from batch providers are still confirmed (do not add them to `awaitingRestart`). Retry re-batches only the rows still behind.
- [ ] **Step 4: Run** `npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** "Upgrade a manager's selected packages in one command, and never kill a root transaction".

### Task 6: Rows chosen deliberately

**Files:**
- Modify: `src/shared/types.ts`, `src/main/providers/util.ts` (`BuildItemInput`), `src/renderer/src/state/workbench.ts`, `tests/workbench.test.tsx`

**Interfaces:**
- Produces: `UpdateItem.deliberate?: boolean` (left out of Update all, selectable by hand); `buildItem({ ..., deliberate: true })`.

- [ ] **Step 1: Failing test.** An item with `deliberate: true` is excluded from the Update all selection, `canOverride(item)` is true, and selecting it by hand puts it in the run. An item with `pinned: true` and no `ownerKey` is still not overridable.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run** `npm run verify`.
- [ ] **Step 5: Commit** "Let a row be held out of Update all yet still chosen by hand".

### Task 7: The signing-key setting and answered prompts

**Files:**
- Modify: `src/shared/types.ts` (`AppSettings`), `src/main/settings.ts`, `src/main/providers/types.ts` (`ProviderRuntime.options`), `src/main/exec.ts`, `src/main/providers/util.ts`, `src/renderer/src/components/SettingsSheet.tsx`, `tests/review-fixes.test.ts` or a new `tests/signing-keys.test.ts`

**Interfaces:**
- Produces:
```ts
// AppSettings
signingKeys: 'refuse' | 'accept';            // default 'refuse'; invalid stored values fall back to 'refuse'
// ProviderRuntime.options
signingKeys: 'refuse' | 'accept';
// exec.ts RunOptions
/**
 * Called with the unterminated tail of stdout whenever output pauses on a line with no newline (a
 * prompt). Return the text to write to stdin (include the newline), or null to write nothing.
 */
answer?: (tail: string, recent: string[]) => string | null;
```
`recent` is the last 20 complete lines, so a provider can tell which question it is being asked.

- [ ] **Step 1: Failing tests.** Settings: default is `'refuse'`; a stored `'accept'` round-trips; a stored `'yes'` loads as `'refuse'`. exec: a child (use `process.execPath` with a small script file under `tests/fixtures/prompter.mjs`) that prints `Is this ok [y/N]: ` without a newline and reads a line gets the answer string and its exit code reflects it; with no `answer` option stdin stays `'ignore'` as today.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** When `answer` is given, stdin is a pipe kept open until exit. The setting appears in Settings only when the platform is Linux, labelled "New signing keys", with the two choices "Stop and tell me" and "Accept and log", and the description: "A signing key proves who published a package. Accepting one means trusting that publisher from now on."
- [ ] **Step 4: Run** `npm run verify`. **Step 5: Commit** "Add the signing-key setting, refusing by default".

### Task 8: dnf

**Files:**
- Create: `src/main/providers/dnf.ts`, `tests/dnf.test.ts`, `tests/fixtures/dnf5-*.txt`
- Modify: `src/shared/types.ts` (`PROVIDER_IDS` gains `'dnf'`), `src/main/providers/index.ts`, `src/main/session.ts` (`classify`, `SHORTCUT_WRITING_PROVIDERS`)

**Interfaces:**
- Consumes: `elevation.wrap`, `upgradeMany`, `answer`, `rt.options.signingKeys`.
- Produces: `dnfProvider: Provider` (id `'dnf'`, label "DNF", kind `'system'`, `needsElevation: false` because the model is polkit); `parseDnfUpgrades(text: string): { name: string; arch: string; available: string; repo: string }[]`; `dnfAnswer(mode: 'refuse' | 'accept'): (tail: string, recent: string[]) => string | null`; `parseDnfKeyImports(text: string): { id: string; fingerprint: string; user: string; from: string }[]`.

- [ ] **Step 1: Capture fixtures.** On this machine, as the user, stdin closed, `LC_ALL=C`: the upgrade listing (try `dnf5 check-upgrade` and `dnf5 repoquery --upgrades --queryformat ...`; keep whichever has stable columns), the same with a pending key prompt (this machine has two repos that produce one), `dnf5 --version`, `rpm -q --qf` output for installed versions. In a `registry.fedoraproject.org/fedora:45` podman container, as root: a full `dnf5 upgrade` transcript answered by hand, including the key import prompt and the transaction prompt, and `dnf5 needs-restarting -r` output for both answers.
- [ ] **Step 2: Failing tests.**
  - `parseDnfUpgrades(fixture)` returns the rows in the fixture with exact name, version and repo for the first and last row; header, "Updating and loading repositories" progress lines and blank lines produce no rows.
  - `parseDnfKeyImports(fixture)` returns the FATE key with fingerprint `5E78FD802EB3DDCCAB6F10268B2F82F6B2F71B42`.
  - `dnfAnswer('refuse')`: tail `Is this ok [y/N]: ` after recent lines containing `Importing OpenPGP key` → `'n\n'`; after the transaction summary → `'y\n'`; any other tail ending in `[y/N]: ` → `'n\n'` (Review Focus 1). `dnfAnswer('accept')` answers `'y\n'` to both.
  - probe: unavailable (`'incapable'`) with a reason when `/run/ostree-booted` exists, when only `dnf` 4 is found, and when the rpm database is empty or absent (Review Focus 4; inject the three checks).
  - `upgradeMany` builds `pkexec <abs dnf5> upgrade <names...>` with no `-y`, `extraEnv` `LC_ALL=C`, `uninterruptible: true`.
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement.** Scan runs as the user with stdin closed; items come from `buildItem` with `source` set to the repo. In refuse mode, when the upgrade transcript shows a key was declined, the result is a failure whose detail names the key and repo and says "Accept it once in a terminal with: sudo dnf upgrade". In accept mode each imported key is emitted at `warn` level with id, fingerprint and repo. After success run `needs-restarting -r` and set restart-pending in the verdict. Add `'dnf'` to `SHORTCUT_WRITING_PROVIDERS` and first in `linuxProviders`.
- [ ] **Step 5: Prove the strict default in the container.** Fresh Fedora container, run the provider's exact command line (without pkexec, as root) through `runCommand` with `dnfAnswer('refuse')` from a small script under `scripts/`. Expected: no key imported (`rpm -q gpg-pubkey` unchanged), nothing installed. Repeat with `'accept'`: key imported, packages upgraded. If refuse mode cannot be made to hold, stop and report to Dustin (spec 5.4a).
- [ ] **Step 6: Run** `npm run verify`. **Step 7: Commit** "Scan and update dnf packages on Fedora".

### Task 9: Flatpak

**Files:**
- Create: `src/main/providers/flatpak.ts`, `tests/flatpak.test.ts`, `tests/fixtures/flatpak-*.txt`
- Modify: `src/shared/types.ts`, `src/main/providers/index.ts`, `src/main/session.ts`

**Interfaces:**
- Produces: `flatpakProvider: Provider` (id `'flatpak'`, label "Flatpak"); `parseFlatpakUpdates(text: string): { ref: string; name: string; version: string; branch: string; origin: string; runtime: boolean }[]`. Environments: `user` and `system`, present only when that installation exists.

- [ ] **Step 1: Capture** with `LC_ALL=C`: `flatpak --version`, `flatpak remote-ls --updates --user --columns=...`, the same with `--system`, `flatpak list --columns=application,version,branch` per installation, and one `flatpak update --noninteractive -y` transcript from a container or a user installation. Note: `installation` is not a valid `remote-ls` column on 1.18.6.
- [ ] **Step 2: Failing tests.** Parser returns the fixture's rows and flags runtimes; an empty listing returns `[]`; upgrade args are `['update','--noninteractive','-y','--system', ref]` for a system item and `--user` for a user item, with no pkexec.
- [ ] **Step 3: Run, implement, run** `npm run verify`.
- [ ] **Step 4: Commit** "Scan and update Flatpak apps and runtimes".

### Task 10: Firmware

**Files:**
- Create: `src/main/providers/fwupd.ts`, `tests/fwupd.test.ts`, `tests/fixtures/fwupd-*.json`
- Modify: `src/shared/types.ts`, `src/main/providers/index.ts`, `src/main/session.ts`

**Interfaces:**
- Produces: `fwupdProvider: Provider` (id `'fwupd'`, label "Firmware"); `parseFwupdUpdates(json: string): { deviceId: string; name: string; current: string; available: string }[]`.

- [ ] **Step 1: Capture** `fwupdmgr get-updates --json` here (currently `{"Devices": []}`) and `fwupdmgr get-devices --json`. A fixture with a pending update is needed for the parser: capture one from a machine that has one. If none is reachable, build the test from the fwupd project's own published JSON sample, say so in the fixture's first comment line and in the commit, and flag it for Dustin.
- [ ] **Step 2: Failing tests.** Empty `Devices` → `[]`; malformed JSON → throws a readable error; every item has `deliberate: true`; a successful upgrade's verdict is restart-pending.
- [ ] **Step 3: Run, implement, run** `npm run verify`.
- [ ] **Step 4: Commit** "List firmware updates, chosen deliberately".

### Task 11: pacman

**Files:**
- Create: `src/main/providers/pacman.ts`, `tests/pacman.test.ts`, `tests/fixtures/pacman-*.txt`, `tests/fixtures/os-release-cachyos.txt`
- Modify: `src/shared/types.ts`, `src/main/providers/index.ts`, `src/main/session.ts`, `src/renderer/src/components/Dossier.tsx`

**Interfaces:**
- Produces: `pacmanProvider: Provider` (id `'pacman'`, label "pacman"); `parseCheckupdates(text: string): { name: string; current: string; available: string }[]` (lines `name old -> new`); `pacmanAnswer(mode): (tail, recent) => string | null`; `UpdateItem.contents?: { name: string; current: string; available: string }[]` for the detail pane.

- [ ] **Step 1: Capture** in podman, `LC_ALL=C`: an `archlinux` image pinned to a tag a few weeks old so updates exist, and the CachyOS image (`docker.io/cachyos/cachyos`; if the name differs, find it on the CachyOS wiki). In each: `checkupdates` output (install pacman-contrib), the temp-database fallback without it, a `pacman -Syu` transcript answered by hand, a transcript where a key import is asked (remove a packager key with `pacman-key --delete` first), a lock-file error, `/etc/os-release`.
- [ ] **Step 2: Failing tests.**
  - `parseCheckupdates(fixture)` first and last rows exact; CachyOS fixture includes a package from a `cachyos` repository.
  - scan returns exactly one item: id `system-upgrade`, name "Full system upgrade", `availableVersion` "`N` packages", `contents.length === N`. Zero updates → `[]`.
  - no command the scan issues contains `-Sy` without `--dbpath` (assert on the recorded argv).
  - `pacmanAnswer('refuse')`: tail matching `Import PGP key .*\? \[Y/n\] ` → `'n\n'`; any other tail ending in `[Y/n] `, `[y/N] ` or `(default=1): ` → `'\n'` (the manager's default, Review Focus 1). `'accept'` → `'\n'` for all.
  - `upgradeMany` builds `pkexec <abs pacman> -Syu`, no `--noconfirm`, `uninterruptible: true`, `LC_ALL=C`.
  - probe: `'incapable'` when `/var/lib/pacman/local` is missing or empty (Review Focus 4), and when neither `checkupdates` nor the fallback works.
  - `classify`: output containing `unable to lock database` is failed and retryable with "Another package manager is running."
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement.** `Dossier.tsx` lists `contents` when present. Add `parseOsRelease` assertion for the CachyOS fixture to `tests/linux-platform.test.ts`.
- [ ] **Step 5: Prove both key modes in the containers** as in Task 8 Step 5 (keyring unchanged and nothing upgraded in refuse mode). Same stop condition.
- [ ] **Step 6: Run** `npm run verify`. **Step 7: Commit** "Offer one full system upgrade on Arch and CachyOS".

### Task 12: AUR

**Files:**
- Create: `src/main/providers/aur.ts`, `tests/aur.test.ts`, `tests/fixtures/aur-*.txt`
- Modify: `src/shared/types.ts`, `src/main/providers/index.ts`, `src/main/session.ts`

**Interfaces:**
- Produces: `aurProvider: Provider` (id `'aur'`, label "AUR", command `paru` or `yay`); `parseAurOutdated(text: string): { name: string; current: string; available: string }[]`.

- [ ] **Step 1: Capture** in the Arch and CachyOS containers as a non-root user: `paru -Qua` and `yay -Qua` with an old AUR package installed, each helper's `--version`, and an upgrade transcript. Check each helper's `--help` for the sudo-replacement flag and the PGP fetch flags and record the exact spellings in the fixture names.
- [ ] **Step 2: Failing tests.** Parser rows exact for both helpers; every item `deliberate: true` and `source: 'AUR'`; probe prefers paru, falls back to yay, `'missing'` with "Install paru or yay to see AUR updates." when neither exists; `upgradeMany` runs the helper as the user (no pkexec on the helper itself) with AUR-only upgrade of the selected names, `--noconfirm`, the sudo-replacement flag pointing at pkexec, and the no-PGP-fetch flag in refuse mode or the PGP-fetch flag in accept mode; the log gets "AUR installs may ask for your password more than once." before the command.
- [ ] **Step 3: Run, implement.** In `providersFor('linux')` order is dnf, pacman, aur, flatpak, fwupd, uv-tool, uv-python, shared; update `tests/providers-order.test.ts` to that exact list.
- [ ] **Step 4: Run** `npm run verify`. **Step 5: Commit** "List AUR updates through paru or yay, chosen deliberately".

### Task 13: Shared managers respect what the distro owns

**Files:**
- Modify: `src/main/providers/pip.ts`, `src/main/providers/node.ts`, `src/main/providers/rust.ts`, `src/main/providers/uv.ts` if it has macOS-only paths
- Create: `tests/pip-linux.test.ts`, `tests/node-linux.test.ts`, fixtures captured on Fedora and in the Arch container

**Interfaces:**
- Consumes: `elevation.wrap`.
- Produces: `linuxInterpreterCandidates(pathDirs: string[], uvPythonDir: string | null)`; `linuxManagedBy(interpreter: string, hasMarker: boolean, systemManager: 'dnf' | 'pacman' | null): string | null`.

- [ ] **Step 1: Failing tests.**
  - pip, interpreter `/usr/bin/python3`, no marker (Fedora): system-site packages are held with "Managed by dnf"; user-site packages are offered and upgrade args include `--user`.
  - pip, interpreter `/usr/bin/python3` with `EXTERNALLY-MANAGED` (Arch): system-site held with "Managed by pacman"; user-site rows held with "pip is blocked on this system's Python (PEP 668)."; no argv anywhere contains `--break-system-packages`.
  - uv-managed and `~/.local` interpreters behave as on macOS.
  - npm: prefix writable → upgrade argv unchanged; prefix `/usr/local` not writable → argv wrapped by pkexec with absolute npm; package located under `/usr/lib/node_modules` → held with "Managed by dnf" or "pacman".
  - cargo and rustup resolved under `/usr/bin` → held, same wording.
- [ ] **Step 2: Run, implement** (replace the `process.platform === 'darwin'` branches in `pip.ts` with a three-way choice), **run** `npm run verify`.
- [ ] **Step 3: Commit** "Hold back pip, npm and Rust packages the distro owns".

### Task 14: Packages and self-update

**Files:**
- Modify: `electron-builder.yml`, `package.json` (`dist:linux`, description without "Windows"), `src/shared/types.ts` (`UpdateChannel`), `src/main/index.ts`, `src/main/release.ts`, `src/main/self-update.ts`, `src/renderer/src/components/UpdateBar.tsx`, `tests/release.test.ts`
- Create: `resources/linux/swap-appimage.sh`, `src/main/platform/linux-update.ts`, `tests/self-update-linux.test.ts`

**Interfaces:**
- Produces: `UpdateChannel` gains `'appimage' | 'rpm' | 'pacman'`; `linuxChannel(env: NodeJS.ProcessEnv, owner: 'rpm' | 'pacman' | null): UpdateChannel`; `assetFor(assets, channel, 'linux')` suffixes `-x86_64.AppImage`, `-x86_64.rpm`, and the Arch package extension electron-builder actually emits; `installCommandFor(channel: 'rpm' | 'pacman', file: string): string` (`sudo dnf install <file>` / `sudo pacman -U <file>`); `startAppImageSwap(request: { helper; downloaded; target; log; pid }): boolean`.

- [ ] **Step 1: Context7** for electron-builder Linux, rpm, pacman and AppImage options, then add the `linux` block (targets x64, category `System`, `executableName: dont-leave-updates-to-fate`, icon `resources/icon.png`, `StartupWMClass`, `extraResources` for `resources/linux`). Install build tools if missing (`sudo dnf install rpm-build libarchive` needs Dustin's terminal; ask). Run `npm run dist:linux` and record the three real filenames.
- [ ] **Step 2: Failing tests.** `linuxChannel({APPIMAGE:'/x/a.AppImage'}, null) === 'appimage'`; `({}, 'rpm') === 'rpm'`; `({}, 'pacman') === 'pacman'`. `assetFor` picks the right one of three Linux assets per channel and null for `'dev'`. Self-updater on `'rpm'`: after download and verification it does not spawn anything; state carries the install command; on `'appimage'` with an unwritable folder, `blocked` explains why. Swap helper (run it for real in a temp dir with a fake pid that has exited): target replaced, mode executable, log written; when the downloaded file is missing the old file is untouched.
- [ ] **Step 3: Run, implement.** The helper receives every path through its environment, like `resources/mac/swap-app.sh`. `UpdateBar` shows "Downloaded and verified. Install it with:" and the command, with Reveal.
- [ ] **Step 4: Run** `npm run verify`, rebuild, then launch the built AppImage and the installed rpm on this machine (installing the rpm needs Dustin's say-so). Confirm the dock icon matches the window.
- [ ] **Step 5: Commit** "Build an rpm, an Arch package and an AppImage, and update each the way it was installed".

### Task 15: Release workflow

**Files:**
- Modify: `.github/workflows/release.yml`

- [ ] **Step 1:** Add `build-linux` on `ubuntu-latest`: checkout, Node 22, `npm ci`, fetch Electron, `sudo apt-get install --no-install-recommends -y rpm libarchive-tools`, `npm run verify`, `npm run dist:linux`, upload the three files as artifact `linux-packages` with `if-no-files-found: error`. The Windows job `needs: [build-mac, build-linux]`, downloads it into `dist`, and adds the three exact names to both explicit lists (SHA256SUMS and the draft upload). Update the header comment.
- [ ] **Step 2: Check** with `npx -y action-validator .github/workflows/release.yml` or, failing that, a YAML parse. It cannot be run end to end without a tag; say so in the commit body.
- [ ] **Step 3: Commit** "Build and hash the Linux packages with each release".

### Task 16: Documentation

**Files:**
- Modify: `README.md`, `AGENTS.md`, `SECURITY.md`

- [ ] **Step 1:** README: Linux section covering install per format, the sources, the full-system rule on Arch, deliberate-only AUR and firmware, the signing-key setting, what is not supported (spec section 2), and the known gap from spec section 6 if the Arch desktop pass has not been done. Do not touch "Release history". AGENTS.md: replace "Windows-only" with the three platforms, add `dist:linux`, the fixture containers, and the two rules "never kill a root transaction" and "scans never import a key". SECURITY.md: the polkit model and the key setting.
- [ ] **Step 2:** `git diff | grep '^+' | grep -cP '\x{2014}'` prints 0: no em dash in any line this task added.
- [ ] **Step 3: Commit** "Document the Linux build".

### Task 17: Real-machine pass

- [ ] **Step 1:** With Dustin's go-ahead, on this Fedora machine with the built app: scan; one dnf batch through the polkit dialog; dismiss the dialog once; one Flatpak update; cancel during a dnf transaction; a run with the key setting on each value against the two repos with pending keys here.
- [ ] **Step 2:** Report each result. Anything that cannot be run (Arch or CachyOS desktop) is listed as unverified, in the report and in the README.
