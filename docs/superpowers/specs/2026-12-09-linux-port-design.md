# Linux port (Fedora, Arch, CachyOS): design

Date: 2026-12-09
Status: approved 2026-12-09
Branch: `feat/linux-port`

## 1. Intent

Don't Leave Updates To Fate runs on Windows and macOS. It is open source with a public repository, and
it should be just as useful to someone on Linux. This work adds a native Linux build, from this same
codebase, aimed at Fedora and at Arch and its relatives, with CachyOS named explicitly.

"Useful for anyone" is the bar. That means safe defaults for people who did not write it, packages that
install the way each distro expects, and behaviour that does not depend on the author's own machine.

**Success looks like:**

- On Fedora, one Scan lists what is behind across dnf, Flatpak, firmware, npm, pnpm, pip, cargo, rustup
  and uv, and Update installs the selected items without opening a terminal.
- On Arch and CachyOS, the same, with pacman (including the CachyOS repositories) and the AUR in place
  of dnf.
- Admin rights are requested through the desktop's own password dialog. The app never sees a password.
- The app is offered as an `.rpm`, an Arch package and an AppImage on GitHub Releases, each covered by
  the published SHA256SUMS file.
- Windows and macOS keep every current behaviour and their tests keep passing.

## 2. Goals, non-goals, anti-goals

**Goals**

- A third platform beside `windows` and `mac`, using the seam the macOS port created
  (`src/main/platform/`, `providersFor` in `src/main/providers/index.ts`).
- System sources: dnf (dnf5), pacman, AUR (through paru or yay), Flatpak, firmware (fwupd).
- The shared sources carry over: npm, pnpm, pip, cargo, rustup. uv tools and uv Pythons, today listed
  only for macOS, are offered on Linux too.
- Detection is by what is installed, not by distro name. A machine with `pacman` gets the pacman
  source whether it calls itself Arch, CachyOS, EndeavourOS or Manjaro. A machine with `dnf5` gets the
  dnf source.
- Linux verify job in CI, Linux artifacts in the release workflow.

**Non-goals (first release)**

- Snap, Homebrew on Linux, Nix, AppImage files as an update source.
- Fedora Atomic desktops (Silverblue, Kinoite, Bazzite) and `rpm-ostree`. On a machine where
  `/run/ostree-booted` exists, the dnf source reports itself as not able to update this system and says
  why. Flatpak and the language managers still work there.
- dnf 4 (RHEL-family and older Fedora). The dnf source targets dnf5 and reports dnf 4 as not supported.
- Distro release upgrades (Fedora 45 to 46).
- Debian, Ubuntu, openSUSE sources. Nothing blocks adding them later as provider files.
- arm64 builds.
- Publishing to COPR, the AUR or Flathub. An AUR `-bin` package is a natural follow-up.
- Running updates on a schedule.

**Anti-goals (it would be a failure even if it works)**

- Leaving an Arch system partially upgraded.
- pip or npm overwriting files that dnf or pacman own.
- Accepting a repository signing key on the user's behalf, unless they switched that on themselves
  (5.4a).
- The app handling, storing or logging a password.
- Replacing files that the system package manager installed (the rpm and Arch builds of this app).
- Any regression in the Windows or macOS builds.

## 3. Constraints

From `AGENTS.md`, all still binding:

- Nothing is spawned outside `src/main/exec.ts`. No `shell: true`. Arguments pass the metacharacter
  deny-list and package ids the allow-list.
- Parser changes need fixtures captured from real tool output, stored in `tests/fixtures/`.
- No raw colour values in product source. Renderer stays contained; new capabilities are fixed IPC
  verbs.
- No version bump, tag or release-history edit unless asked.
- No em dashes anywhere: code comments, docs, UI copy, commits.

From the environment:

- The development machine is Fedora 45 (GNOME, Wayland) with dnf5 5.4.9, Flatpak 1.18.6, fwupd and
  polkit 127. It has no pacman. Arch and CachyOS fixtures come from podman containers.
- The project targets Node 22; the machine has Node 20. Use Node 22 for the gate.

## 4. Approaches

Three ways of building it were considered.

1. **Talk to each native manager directly (chosen).** One provider file per manager, as winget and
   Homebrew are done today. It fits the existing contract, keeps the per-manager detail the app exists
   to show, and each parser is tested against captured output.
2. **Go through PackageKit.** One integration instead of several. Rejected: support on Arch is poor,
   and it hides which manager owns what.
3. **Ship the app as a Flatpak.** Easy distribution. Rejected: the sandbox cannot reach the host's
   package managers, which is the whole job.

Dustin chose approach 1 on 2026-12-09 and asked that CachyOS be covered. CachyOS is Arch with extra
pacman repositories; its newer storefronts (Shelly, and Package Installer 2.0 in preview since November
2026) are front ends over pacman, the AUR and Flatpak. Covering those three sources covers what they
install. Because the AUR is prominent there, AUR support moved into the first release.

## 5. Design

Everything below this line is the builder's design call unless marked **(decided)**, meaning Dustin
agreed to it in conversation.

### 5.1 Platform seam

`PlatformId` gains `'linux'`. `platform/index.ts` picks by `process.platform`: `darwin`, `linux`, else
Windows. Today everything that is not macOS falls through to Windows, including the provider list, the
renderer's user-agent guess (`src/renderer/src/state/app.ts`) and `AppInfo.platform`. Each of those
gains a Linux case. Search for every `platform.id === 'mac'` and `process.platform` test and decide each
one; do not assume the non-Mac branch is right for Linux.

New file `src/main/platform/linux.ts` implementing `PlatformServices`:

| Service | Linux behaviour |
| --- | --- |
| `revealInFileManager` | The existing `revealWithShell`. UI calls the file manager "Files". |
| `elevation` | New `polkit` model, see 5.2. |
| `takeAppCensus` / `diffBrokenApps` | Census of `.desktop` entries, see 5.8. |
| `loginShellEnv` | Same technique as macOS, see 5.7. |
| `osDescription` | `PRETTY_NAME` from `/etc/os-release` plus the kernel release, e.g. `Fedora Linux 45 (Workstation Edition), kernel 7.3.8`. |

Window: frameless with the renderer-drawn title bar and window buttons, as on Windows. Keyboard labels
use `Ctrl`. Confirm on both Wayland and X11 that the frameless window drags, resizes and maximizes.

### 5.2 Administrator rights: polkit **(decided)**

`ElevationModel` gains a third kind:

```ts
| {
    kind: 'polkit';
    /** Wrap a command so it runs as root through pkexec. */
    wrap(file: string, args: string[]): { file: string; args: string[] };
    stats(): { shown: number; declined: number };
    recordPrompt(declined: boolean): void;
  }
```

`wrap` returns `/usr/bin/pkexec` with the absolute path of the tool as its first argument. pkexec shows
the session's polkit dialog (GNOME, KDE and the common agents all provide one). The app never sees the
password, and a user outside sudoers can authenticate as an administrator.

- pkexec is resolved once at startup. If it is missing, system sources still scan, and an update that
  needs root fails with one plain sentence naming the missing piece.
- pkexec exits 126 when the dialog is dismissed and 127 when authorization fails or no agent is
  running. Map 126 to "Administrator password was not entered" (the macOS wording) and 127 to a
  sentence saying no password dialog is available in this desktop session.
- pkexec clears the environment, so every wrapped command uses absolute paths and takes its options as
  arguments.
- The renderer treats `polkit` like `askpass`: there is no "Restart as admin" control. `ElevationState`
  in `src/shared/types.ts` gains the value.
- The app is never run as root, and no polkit policy file is installed. The generic pkexec action asks
  every time, which is what 5.3 is designed around.

### 5.3 One command per manager: batch upgrades **(decided)**

Today the session calls `provider.upgrade(item)` once per item. With pkexec that would mean one
password prompt per package, and for pacman it would mean partial upgrades.

`Provider` gains an optional method:

```ts
upgradeMany?(items: UpdateItem[], info: ProviderInfo, rt: ProviderRuntime): Promise<CommandResult>;
```

When a provider has it, the session runs all of that provider's selected items as one step: every item
shows as running, one command runs, and the single result is classified once and applied to all of
them. The existing post-run confirmation (`confirmUpdates`, which asks each manager whether the version
actually moved) then settles each item individually, so a transaction that skipped one package does not
report it as updated. Retry re-runs the batch with the items that are still behind. Providers without
`upgradeMany` behave exactly as today.

**Cancel and timeouts for root transactions.** A dnf or pacman transaction running as root is never
interrupted. The app could not signal it anyway (pkexec runs the tool as root, so the kill in
`exec.ts` gets EPERM), and killing a package transaction midway is exactly the partial upgrade this
design exists to avoid. So, for a command run through `elevation.wrap`:

- Cancel before the password dialog is answered abandons the step as today.
- Cancel after the transaction starts stops the queue behind it and says so: "Finishing the dnf
  transaction, then stopping." The run is reported as cancelled only once the command has exited.
- The per-command timeout (`updateTimeoutSec`, sized for one package) does not kill it. When the
  timeout passes, the log says the transaction is still running, and the app keeps waiting.

The AUR batch runs as the user and stays cancellable between packages; the same no-kill rule applies
while one of its pkexec install steps is running.

### 5.4 System sources

Order in the sidebar on Linux: dnf, pacman, AUR, Flatpak, firmware, uv tools, uv Pythons, then the
shared five. New `ProviderId` values: `dnf`, `pacman`, `aur`, `flatpak`, `fwupd`.

A source is only offered on a system it actually manages: a stray `pacman` binary on Fedora or `dnf5`
on Arch (both are installable as ordinary packages) must not light up a second system source. Decide
by whether the manager has a populated local database, not by the binary alone.

"Pinned" below means a deliberate-only row: left out of Update all but selectable by hand. The current
`canOverride` in `src/renderer/src/state/workbench.ts` does not let a plain pinned row be chosen, so
AUR and firmware rows need a row state that does.

Command lines below are the intent. The exact flags and the parsers are settled against captured
fixtures, per the repository rule.

**dnf**

- Probe: `dnf5` on PATH. Not available with a reason when only dnf 4 exists or `/run/ostree-booted`
  exists.
- Scan: as the user, no root. List upgrades with installed and available version and repository
  (`dnf5 check-upgrade`, where exit code 100 means "updates exist", or `dnf5 repoquery --upgrades`
  with a query format, whichever gives stable output).
- Signing keys: observed on the development machine, an unaccepted repository key makes dnf print
  `Importing OpenPGP key ...` and ask `Is this ok [y/N]`. Scans run with stdin closed, so the answer is
  no, whatever the setting in 5.4a says: a scan never imports a key. The scan must recognise that
  prompt and note which repository it came from. What happens next follows 5.4a.
- Upgrade: `upgradeMany`, one `pkexec dnf5 upgrade -y <names>` transaction.
- After a successful upgrade, ask `dnf5 needs-restarting -r`; when it says a reboot is needed, mark the
  affected items restart-pending. Unlike the existing restart-pending rows, these are still settled
  one by one by `confirmUpdates` (rpm reports the new version immediately), so the `awaitingRestart`
  exemption must not swallow them.

### 5.4a Signing keys **(decided)**

An update sometimes needs a repository or packager signing key the system has not accepted. Run
unattended (`dnf5 upgrade -y`, `pacman -Syu --noconfirm`, an AUR helper with `--noconfirm`), the
managers answer yes by themselves. Dustin's decision: the default is best practice, and the user can
change it in Settings.

A new setting, shown only on Linux, with two values:

- **Stop and tell me (default).** The app never accepts a key. An update that needs one does not run:
  the affected rows are held back or the batch stops before anything is installed, and the app names
  the repository and key and says to accept it once in a terminal (for example `sudo dnf upgrade`).
  Nothing else in the run is affected.
- **Accept and log.** Keys offered by repositories already configured on the system are accepted, as
  the managers do unattended. Every key accepted is written to the log with its id, fingerprint and
  repository, at warning level, and the run summary counts them.

The setting's description in the UI states plainly what accepting means. It lives with the other
settings in `src/main/settings.ts` and defaults to the strict value on upgrade and on fresh installs.

Building the strict default is the hard part, and it must hold for keys that only surface inside the
transaction, not just the ones the scan happens to see. A scan-time prompt appears for repositories
with signed metadata (`repo_gpgcheck=1`); Fedora's own repositories, COPR and RPM Fusion check
packages only, so their key prompt appears inside the transaction, where `-y` would answer it. The
builder must therefore, per manager, either prove before running that no key will be requested (dnf:
compare each enabled repository's keys with the rpm keyring; pacman: check the keyring) or run without
a blanket yes and answer the prompts individually, declining any key prompt and failing closed on a
prompt it does not recognise. Which technique each manager gets is settled by experiment and
fixtures. If a manager offers no reliable way to guarantee the strict behaviour, stop and take that
back to Dustin; do not ship a default that only mostly holds.

**pacman** (Arch, CachyOS and relatives)

- Scan: never `pacman -Sy` against the live database, which sets up a partial upgrade. Use
  `checkupdates` from pacman-contrib when present, which syncs a private copy. When it is absent, do the
  same thing directly: sync into a temporary database directory the user owns and query that. If
  neither route works on a machine, the source reports itself unavailable with the reason. CachyOS
  repositories need nothing special; whatever `pacman.conf` lists is what gets read. `IgnorePkg` is
  respected because pacman applies it.
- Presentation **(decided)**: single-package pacman upgrades are unsupported upstream and can break a
  system. The scan produces one row, "Full system upgrade", whose version column reads "N packages".
  The packages and their version changes are written to the log and shown in the row's detail pane.
  The row is selected by Update all like any other.
- Upgrade: `pkexec pacman -Syu --noconfirm`. If a kernel or other package that needs a reboot was in
  the list, mark the row restart-pending.
- A database lock (`/var/lib/pacman/db.lck`) is reported as "another package manager is running", and
  is retryable.

**AUR**

- Probe: `paru`, else `yay`. Not available when neither is installed; the app does not install a
  helper.
- Scan: the helper's AUR-only outdated listing (`-Qua`), as the user.
- Upgrade: `upgradeMany`, the helper's AUR-only upgrade for the selected names, run as the user (AUR
  helpers refuse to run as root) with the helper told to use pkexec for the install step.
- AUR packages are build scripts written by strangers, and an unattended upgrade skips the review step
  the helper normally offers. AUR rows are therefore pinned: left out of Update all and chosen
  deliberately, the way macOS major upgrades are. The row's source chip reads "AUR".
- Expect more than one password prompt in an AUR batch (one per install step). Say so in the log before
  it starts.
- The session upgrades pacman before AUR when both are selected, since AUR builds against the current
  system.

**Flatpak**

- Scan both the user and the system installation, separately (`flatpak remote-ls --updates` has no
  installation column; checked on Flatpak 1.18.6). Each installation is an environment of the provider,
  the way pip has one per interpreter. Runtimes are listed and labelled as runtimes.
- Upgrade: per item, `flatpak update --noninteractive -y <ref>` with `--user` or `--system`. No pkexec:
  Flatpak asks polkit itself for system installs, and normally does not need to for updates.

**Firmware (fwupd)**

- Scan: `fwupdmgr get-updates --json` (already JSON; an empty `Devices` array means nothing to do).
  Refresh metadata first when it is stale.
- Upgrade: per device, non-interactive, without rebooting. fwupd asks polkit itself.
- Firmware rows are pinned (deliberate choice only) and restart-pending after success.

### 5.5 Shared sources on Linux

- **pip.** An interpreter under `/usr` belongs to the system. Fedora does not ship the PEP 668
  `EXTERNALLY-MANAGED` marker (checked on Fedora 45), so ownership is decided by path, not by the
  marker. For a system interpreter, only packages in the user site (`~/.local`) are offered, upgraded
  with `--user`; everything in the system site is held back with "Managed by dnf" or "Managed by
  pacman". Where the interpreter does carry the marker (Arch and CachyOS do), pip refuses `--user`
  installs too, and the app never passes `--break-system-packages`: those user-site rows are held back
  at scan time with the reason, not offered and left to fail. Interpreters found: `python3` and `python3.N` on PATH, and uv-managed Pythons.
- **npm, pnpm.** Packages under a prefix the user can write are upgraded as today. For a global prefix
  the user cannot write (commonly `/usr/local`), the upgrade goes through `elevation.wrap`. Packages
  under `/usr/lib/node_modules` are the distro's and are held back.
- **cargo, rustup, uv.** As on macOS. A rustup or cargo that lives under `/usr` (installed by the
  distro) is the distro's to update and is held back.

### 5.6 Packaging and self-update **(decided)**

electron-builder `linux` targets, x64: `rpm`, `pacman`, `AppImage`. Artifact names follow the existing
slug, `DontLeaveUpdatesToFate-<version>-x86_64.<ext>`. Desktop entry: the product name, category
`System`, the existing PNG icon, and a `StartupWMClass` that matches the window so the dock shows the
right icon. The executable name has no apostrophe or spaces.

How a copy updates itself depends on how it was installed:

| Copy | Detection | Update behaviour |
| --- | --- | --- |
| AppImage | `APPIMAGE` is set | Replaces itself: download, verify against SHA256SUMS, then a shipped helper (`resources/linux/swap-appimage.sh`, never generated) waits for exit, swaps the file, marks it executable and relaunches. Paths travel in the environment, as on macOS. Blocked with a reason when the file's folder is not writable. |
| rpm or Arch package | packaged, no `APPIMAGE` | Announces the new version, downloads the matching package to Downloads, verifies it, reveals it in Files and shows the one command that installs it. It does not install it. |
| dev | not packaged | As today: can check, never installs. |

`UpdateChannel` gains values for these; `assetFor` in `src/main/release.ts` picks the Linux asset by
channel. Which package format a system-installed copy wants is decided by which of `rpm` or `pacman`
owns the running executable, falling back to which tool exists.

### 5.7 PATH on Linux

A desktop launcher starts the app with the session's environment, which usually lacks what the shell rc
files add (`~/.cargo/bin`, `~/.local/bin`, nvm, pnpm). Reuse the macOS login-shell technique
(`platform/mac-env.ts`) for Linux: generalise the module instead of copying it, with a Linux fallback
list (`~/.local/bin`, `~/.cargo/bin`, `/usr/local/bin`, `/usr/bin`, `/usr/sbin`, `/var/lib/flatpak/exports/bin`).
The gate in `src/main/index.ts` that runs this only on macOS becomes "not Windows".

### 5.8 Broken-app check on Linux

Census of `.desktop` files in `/usr/share/applications`, `/usr/local/share/applications`,
`~/.local/share/applications` and the two Flatpak export directories. An entry is healthy when its
`TryExec`, or else the first word of `Exec`, resolves to an executable. Anything healthy before the run
and unhealthy after is reported in the existing notice. Taken only when the run includes dnf, pacman,
AUR or Flatpak items. The existing setting turns it off.

### 5.9 CI and release

- `ci.yml`: a `verify-linux` job on `ubuntu-latest`, same steps as the other two.
- `release.yml`: a `build-linux` job on `ubuntu-latest` that installs the packaging tools
  electron-builder needs (`rpm`, `libarchive-tools` for bsdtar), runs verify, builds the three
  artifacts and uploads them. The existing Windows job downloads them and adds their three names to the
  explicit lists for SHA256SUMS and the draft release.
- `package.json`: `dist:linux`.

### 5.10 Documentation

README gains a Linux section (install per format, what each source does, the Arch all-or-nothing rule,
the AUR and firmware pinning, what is not supported). `AGENTS.md` still says "Windows-only"; correct it
and add the Linux commands. `SECURITY.md` gains the polkit model. The package description stops saying
"your Windows machine". Release history and version stay untouched until a release is requested.

## 6. Testing

- Every parser has fixtures from real output: Fedora from the development machine and a `fedora`
  container; Arch from an `archlinux` container; CachyOS from the CachyOS container image, including
  its extra repositories; paru and yay output from inside those containers.
- Unit tests for: `providersFor('linux')`, the polkit wrap and exit-code mapping, batch grouping and
  per-item settlement, both signing-key modes for dnf, pacman and AUR (strict refuses and installs
  nothing, accept logs each key), pacman scan never touching the live database, pip and
  npm ownership rules, `.desktop` census and diff, os-release parsing, Linux `assetFor` and channel
  detection, the AppImage swap helper.
- The existing suite must pass on Linux. Baseline on the development machine at 1.8.1: 461 tests pass
  and one fails, `tests/platform.test.ts`, because Linux is picked as Windows. Four more test files
  fail to load with `navigator is not defined`, which is Node 20 (the global arrived in Node 21) and
  goes away on Node 22. If any other test fails on Linux for reasons unrelated to this work, fix the
  test's platform assumption, not the product.
- Real upgrades are never run unasked (`AGENTS.md`). Before release, with Dustin's say-so, one real run
  on the Fedora machine: a dnf batch with the polkit dialog, a Flatpak update, a cancelled dialog.
- **Known gap:** the polkit dialog, pacman upgrade and AUR upgrade cannot be exercised end to end in a
  container. They need a real Arch or CachyOS desktop (a VM is enough). Until someone runs that pass,
  the Arch side is verified at parser and command-construction level only, and the release notes should
  say so.

## 7. Suggested order

Each stage leaves the app working and the gate green.

1. Platform seam: the app starts on Linux, scans and updates the shared sources and uv, CI job added.
2. polkit elevation, batch upgrades, dnf.
3. Flatpak and firmware.
4. pacman and AUR.
5. Packaging, self-update, release workflow.
6. Documentation.

## 8. Left to the builder

Exact command flags and output parsing (fixture-led); file and function names; how the pacman row's
package list is carried to the detail pane; the wording of new UI and log lines, in the app's existing
voice; whether `mac-env.ts` is renamed when generalised; the names of the new `UpdateChannel` values;
the precise extension electron-builder gives the Arch package.
