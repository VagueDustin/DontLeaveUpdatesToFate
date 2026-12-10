# Security

## Reporting a vulnerability

Report it privately through GitHub:
**[Open a draft security advisory](https://github.com/VagueDustin/DontLeaveUpdatesToFate/security/advisories/new)**.

That goes to the maintainer and nobody else, and it stays private until there is a fix to go with the
disclosure. Please use it rather than a public issue.

Useful things to include: the version from **Settings → About**, which install kind you are on
(installer, portable, `.rpm`, `.pacman` or `.AppImage`), whether the run was elevated, and the steps that produce the behaviour. An
exported log is close to ideal: it records the app version, the OS build, the elevation state and
every command that ran, which is most of a reproduction already. Read it before you attach it; it also
lists the packages installed on your machine.

Expect an acknowledgement within a week. If a report is valid you will be credited in the advisory
unless you would rather not be.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 1.7.x   | Yes       |
| < 1.7   | No        |

Only the latest release gets fixes. The app checks for updates on launch and can install them itself,
so there is no long tail of old versions to support, and versions before 1.2.0 cannot self-update,
which is its own reason to move off them.

## What this app actually does

Worth stating plainly, because the threat model is unusual for a desktop application and a reporter
deserves to know which behaviours are intentional:

- **It runs other people's installers.** winget, Chocolatey, Scoop, Homebrew, dnf, pacman, the AUR
  helpers, Flatpak, fwupd, npm, pnpm, pip, cargo and rustup all execute code from their own
  registries. AUR packages are build scripts written by strangers, so the app never includes them in
  "Update all". This app chooses *when* they run, not what they contain.
  A malicious package is that registry's problem; this app being tricked into running something the
  user did not select is very much ours.
- **It asks for administrator rights.** winget and Chocolatey install machine-wide. Elevation is opt-in
  behind a button and the app starts without it, but once granted, every package operation inherits it.
- **On Linux, administrator rights come from polkit.** Commands that need root run through `pkexec`,
  which shows the desktop's own password dialog once per privileged command. The password goes from the
  dialog to polkit; the app never sees, stores or logs it. The app is never run as root, installs no
  polkit policy, and uses absolute paths for the commands it wraps itself because pkexec clears the
  environment. An AUR helper is the exception: it runs as the user, is handed pkexec as its sudo
  replacement, and resolves pacman itself. A
  package transaction running as root is never killed, by Cancel or by a timeout, because stopping one
  midway can leave a system half upgraded; the app finishes it and then stops. If you find a way to make
  the app run something as root that the user did not select, that is a genuine vulnerability.
- **On Linux, signing keys are the user's decision.** A scan never imports a repository or packager key.
  By default an upgrade that needs a new key stops and says so (Settings › New signing keys, "Stop and
  tell me"); "Accept and log" accepts keys offered by repositories already configured on the system and
  records each one in the log and the run summary. pip is never given `--break-system-packages`, and the
  app never overwrites files that dnf or pacman own.
- **It builds PowerShell scripts as strings.** The elevated relaunch and the update handover both
  generate a script and run it detached. Every interpolated path goes through `psQuote` first
  (`src/main/handover.ts`); a way past that quoting is a genuine vulnerability, and the unit tests in
  `tests/handover.test.ts` exist to keep it honest.
- **It replaces its own executable, or tells you how to.** On Linux an AppImage replaces itself; an rpm
  or Arch package install downloads and verifies the new package and shows the command to install it,
  leaving the install to your package manager. The updater downloads from GitHub Releases over HTTPS and hashes
  the file while it streams, checking it against the `SHA256SUMS` published alongside it. A mismatch
  deletes the download. If a release publishes no checksum the app says so in the log rather than
  quietly skipping the check.
- **The renderer is contained.** `contextIsolation` on, `nodeIntegration` off, navigation and new
  windows both blocked, and `shell.openExternal` refuses anything that is not `http:` or `https:`. The
  renderer's only reach into the system is the fixed list of IPC verbs in `src/shared/ipc.ts`.

## Out of scope

- Vulnerabilities in the package managers themselves, or in packages they install. Report those
  upstream.
- Anything that requires administrator rights to set up in the first place. An attacker already
  running elevated code does not need this app.
- Windows SmartScreen warnings on the downloaded build. The binaries are unsigned; that warning is
  correct and expected, not a flaw to be worked around.
