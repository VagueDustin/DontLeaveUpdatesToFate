# AGENTS.md

Guidance for coding agents working in this repository. The README is the long-form reference; this
file is the short version.

## What this is

Don't Leave Updates To Fate is an Electron desktop app for Windows, macOS and Linux (electron-vite,
React 19, TypeScript) that scans each platform's package managers for outdated packages and upgrades
the ones the user selects: winget, Chocolatey and Scoop on Windows; Homebrew, the App Store and macOS
updates on a Mac; dnf5, pacman, the AUR (paru or yay), Flatpak and fwupd on Linux; and npm, pnpm, pip,
cargo, rustup and (macOS, Linux) uv everywhere. It relaunches itself elevated on Windows, asks for
administrator rights through the system dialog on macOS (sudo askpass) and Linux (polkit), and updates
itself from GitHub Releases. Linux is Fedora (dnf5), Arch and CachyOS; a source appears when its manager
owns the system, not by distro name.

## Layout

- `src/main/` - Electron main process. `exec.ts` is the only place a process is started;
  `providers/` has one file per package manager, all implementing the contract in
  `providers/types.ts` (add a manager = one file + one line in `providers/index.ts`);
  `session.ts` owns all app state; `release.ts` / `self-update.ts` / `handover.ts` are the updater.
- `src/preload/` - the `contextBridge` surface: a fixed list of verbs, no generic `invoke()`.
- `src/renderer/` - React UI. `src/renderer/src/styles/brand/` is vendored design tokens (generated,
  do not hand-edit).
- `src/shared/` - types, IPC channel names (`ipc.ts`), brand strings, formatting, used by both sides.
- `tests/` - Vitest suites; `tests/fixtures/` holds verbatim stdout captured from real package managers.
- `src/main/platform/` - everything that differs by OS (`windows.ts`, `mac.ts`, `linux.ts`), including
  elevation and `distro.ts`, which says what dnf or pacman owns.
- `scripts/` - brand lint, icon generation, preview/design harness, and the `check-*-keys.mjs`
  container scripts (need `podman`; they run real dnf, pacman, paru and yay in disposable
  Fedora, Arch and CachyOS images).
- `build/`, `electron-builder.yml` - installer, portable, appx, dmg, rpm, Arch package and AppImage
  packaging.

## Commands

Node 22 (what CI uses). Install with `npm ci` so the lockfile is respected.

```bash
npm ci
npm run dev             # electron-vite dev server with HMR
npm run verify          # typecheck (main + renderer) + brand lint + unit tests - the CI gate
npm run typecheck
npm run lint:brand      # fails on raw colour values in product source
npm test                # vitest run, unit tests only
npm run build           # typecheck + electron-vite build into out/
npm run dist            # build + every Windows artifact into dist/ (nsis, portable, appx)
npm run dist:mac        # the macOS dmg, on a Mac
npm run dist:linux      # the rpm, Arch package and AppImage; needs rpm and bsdtar (libarchive)
node scripts/preview-server.mjs   # design harness at http://localhost:5199/preview.html?state=running
```

Integration tests spawn real package managers and are opt-in:
`FATE_INTEGRATION=1 npx vitest run tests/integration.test.ts`. Adding
`FATE_UPGRADE_TARGET=<id>` makes them upgrade a real package; never run that unasked. The same goes for real dnf, pacman, AUR and firmware
upgrades on a development machine; do those in a disposable podman container.

Run `npm run verify` before declaring a change done. CI runs it on `windows-latest`, `macos-latest`
and `ubuntu-latest`, and it passes on all three under Node 22 (path helpers pick Windows or POSIX rules
from the shape of the path, so the `C:\...` fixtures work on Linux). Node 20 is not enough: four
renderer test files fail to load with `navigator is not defined`, which is not a product failure.
On Linux, if the Wayland dev run misbehaves, use `npx electron-vite dev -- --ozone-platform=x11`.

## Rules

- **No raw colour values in product source.** Hex, `rgb()`, `hsl()` etc. are rejected by
  `npm run lint:brand`. Use the CSS variables from the vendored tokens. Only
  `src/shared/brand-tokens.ts` and `resources/icon*.svg` are exempt.
- **Never kill a root transaction.** A dnf or pacman command run through `elevation.wrap` (pkexec) is
  waited for, by Cancel and by timeout alike; Cancel stops the queue behind it. Killing a package
  transaction midway is the partial upgrade this port exists to avoid. pacman is always one
  `pacman -Syu`, never named packages.
- **A scan never imports a signing key.** Scans run with stdin closed. Upgrades refuse a new key unless
  the user set Settings "New signing keys" to accept, and then log and count each one. Change a key
  prompt's handling only with a container run (`scripts/check-*-keys.mjs`) to prove it.
- **pip never gets `--break-system-packages`,** and the app never installs an AUR helper or a polkit
  policy, never runs as root, and never reads or logs a password.
- **No `shell: true`, and nothing spawned outside `exec.ts`,** except the detached helpers that must
  outlive the app (`handover.ts`, `platform/mac-update.ts`, `platform/linux-update.ts`). Arguments go
  through the metacharacter deny-list and package ids through the allow-list. Scripts reach interpreters via
  stdin or `-EncodedCommand`, never as quoted command-line strings.
- Any path interpolated into a generated PowerShell script goes through `psQuote`
  (`src/main/handover.ts`); keep `tests/handover.test.ts` covering it.
- Keep the renderer contained: `contextIsolation` on, `nodeIntegration` off, CSP `default-src 'none'`,
  no network access from the renderer. New capabilities are new fixed IPC verbs in
  `src/shared/ipc.ts` + the preload, not a generic channel.
- Parser changes need a fixture: capture real tool output into `tests/fixtures/` rather than writing
  idealised samples.
- Fonts are self-hosted via `@fontsource`; do not add CDN or other external origins.
- Electron majors are upgraded deliberately, on their own (Dependabot is configured to ignore them).

## Releases and versioning

- `package.json` `version` must match the release tag (`v<version>`); `release.yml` fails otherwise.
- Pushing a `v*` tag builds the artifacts, writes `SHA256SUMS-<version>.txt` and creates a **draft**
  release. The release notes and the "Release history" section of the README are written by hand.
- Do not bump the version, edit release history, or create tags unless asked.

## Commit style

Short imperative subject lines describing the behaviour change (e.g. "Read all five scoop status
columns, and hold held packages back"). Version bumps use `<version>: <summary>`.
