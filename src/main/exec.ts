/**
 * exec.ts: the one place this app starts a process.
 *
 * Everything a provider wants to run goes through `runCommand`. That concentrates four problems
 * that are each easy to get subtly wrong on Windows:
 *
 *  1. INJECTION. No `shell: true`, ever. Arguments are validated against a deny-list of shell
 *     metacharacters before a command line is assembled, so there is nothing left to inject with.
 *  2. `.cmd` SHIMS. `npm`, `pnpm` and `scoop` are batch shims. Since the fix for CVE-2024-27980,
 *     Node refuses to spawn `.cmd`/`.bat` without a shell, so those go through `cmd.exe /d /s /c`
 *     with `windowsVerbatimArguments` and quoting we control.
 *  3. ENCODING. Console tools emit UTF-8, UTF-8-with-BOM or UTF-16LE depending on the tool and on
 *     whether output is redirected. A wrong guess produces mojibake or NUL-riddled text, so the
 *     first chunk is sniffed and the rest is decoded as a stream.
 *  4. PROGRESS REWRITES. winget and choco animate with `\r` and ANSI. See `text.ts`.
 */

import { spawn } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
// Imported explicitly rather than relying on the global: the main process compiles without the DOM
// lib, so the global `TextDecoder` exists as a value but has no type.
import { TextDecoder } from 'node:util';
import { cleanLine, isNoiseLine } from './text.js';

/** Thrown when an argument contains something that could break out of the command line. */
export class UnsafeArgumentError extends Error {
  constructor(public readonly argument: string) {
    super(`Refusing to run a command with an unsafe argument: ${JSON.stringify(argument)}`);
    this.name = 'UnsafeArgumentError';
  }
}

/**
 * Characters that can change the meaning of a `cmd.exe` command line, plus the control characters
 * that could smuggle a second command in.
 *
 * Whitespace is on the list because no argument this app builds needs it: flags are fixed strings
 * and package ids come from `isSafePackageId`. The one value that legitimately contains spaces is an
 * interpreter path (`C:\Program Files\...\python.exe`), and that is always passed as `file`, where
 * Node: or `quoteForCmd` on the `.cmd` path, does the quoting.
 */
const FORBIDDEN_IN_ARG = /["'`&|<>^%!()\s;,]/;

/**
 * On POSIX nothing passes through a shell: `spawn` hands each argument to the program as-is, so a plain
 * space cannot split or inject anything. macOS needs it, because softwareupdate labels have spaces
 * ("macOS Tahoe 26.7.1-25G241"). Every other character stays refused, and tabs and newlines too.
 */
const FORBIDDEN_IN_ARG_POSIX = /["'`&|<>^%!()\t\n\r\f\v;,]/;

export function assertSafeArg(arg: string, os: NodeJS.Platform = process.platform): void {
  const forbidden = os === 'win32' ? FORBIDDEN_IN_ARG : FORBIDDEN_IN_ARG_POSIX;
  if (arg.length === 0 || forbidden.test(arg)) throw new UnsafeArgumentError(arg);
}

/**
 * Validate a package identifier that came out of parsed CLI output before it goes back into a CLI.
 *
 * Every id this app passes to an upgrade command has been through here first. The allowed set is the
 * union of what winget (`Publisher.Product`), npm (`@scope/name`), pip (`pkg-name`), choco
 * (`pkg.extension`) and cargo actually use.
 */
export function isSafePackageId(id: string): boolean {
  return id.length > 0 && id.length <= 214 && /^[A-Za-z0-9@][A-Za-z0-9._+@/-]*$/.test(id);
}

// ── binary resolution ─────────────────────────────────────────────────────────────────────────

const resolveCache = new Map<string, string | null>();

/**
 * Locate a command on PATH the way the shell would, without spawning `where.exe`.
 *
 * Done by hand because it runs once per provider at startup, and a subprocess each would add
 * ~40ms × 8 providers to first paint. Results are cached for the process lifetime.
 */
export async function resolveBinary(command: string): Promise<string | null> {
  const cached = resolveCache.get(command);
  if (cached !== undefined) return cached;
  const found = await resolveBinaryUncached(command);
  resolveCache.set(command, found);
  return found;
}

/** Forget every resolved command, after PATH changes (the Mac login shell lookup does this). */
export function clearResolveCache(): void {
  resolveCache.clear();
}

async function resolveBinaryUncached(command: string): Promise<string | null> {
  // POSIX has no PATHEXT: a command is a bare file name that must be executable.
  if (process.platform !== 'win32') return resolvePosix(command);

  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean);

  const candidates: string[] = [];
  const hasExt = extname(command) !== '';

  if (isAbsolute(command)) {
    candidates.push(command);
    if (!hasExt) for (const ext of exts) candidates.push(command + ext);
  } else {
    const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
    for (const dir of dirs) {
      // PATH entries are frequently quoted and occasionally have a trailing separator.
      const clean = dir.replace(/^"|"$/g, '').trim();
      if (!clean) continue;
      const base = join(clean, command);
      if (hasExt) candidates.push(base);
      else for (const ext of exts) candidates.push(base + ext);
    }
  }

  for (const candidate of candidates) {
    try {
      await access(candidate, FS.F_OK);
      return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

async function resolvePosix(command: string): Promise<string | null> {
  const candidates = isAbsolute(command)
    ? [command]
    : (process.env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, command));

  for (const candidate of candidates) {
    try {
      await access(candidate, FS.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

// ── output decoding ───────────────────────────────────────────────────────────────────────────

/**
 * Streaming decoder that picks its encoding from the first bytes it sees.
 *
 * UTF-16LE with no BOM is the case that matters: some Windows tools switch to it when output is
 * redirected, and decoding that as UTF-8 yields text with a NUL between every character. The tell is
 * that ASCII text in UTF-16LE has a zero byte at every odd offset.
 */
export class StreamDecoder {
  private decoder: TextDecoder | null = null;
  private sniffed = false;

  write(chunk: Buffer): string {
    if (!this.sniffed) {
      this.sniffed = true;
      const { encoding, skip } = sniffEncoding(chunk);
      this.decoder = new TextDecoder(encoding, { fatal: false });
      if (skip > 0) chunk = chunk.subarray(skip);
    }
    return this.decoder!.decode(chunk, { stream: true });
  }

  /** Flush any partial multi-byte sequence still held by the decoder. */
  end(): string {
    if (!this.decoder) return '';
    return this.decoder.decode(new Uint8Array(0), { stream: false });
  }
}

export function sniffEncoding(buf: Buffer): { encoding: string; skip: number } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: 'utf-8', skip: 3 };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { encoding: 'utf-16le', skip: 2 };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { encoding: 'utf-16be', skip: 2 };
  }

  // No BOM: look for the UTF-16LE signature in the first 128 bytes.
  const sample = Math.min(buf.length, 128);
  if (sample >= 4) {
    let oddZeros = 0;
    let oddTotal = 0;
    for (let i = 1; i < sample; i += 2) {
      oddTotal++;
      if (buf[i] === 0x00) oddZeros++;
    }
    if (oddTotal >= 2 && oddZeros / oddTotal > 0.6) return { encoding: 'utf-16le', skip: 0 };
  }
  return { encoding: 'utf-8', skip: 0 };
}

/**
 * Arguments that run `script` in Windows PowerShell with its output in UTF-8.
 *
 * Windows PowerShell writes redirected output in the console's code page. This app is a GUI process
 * with no console to hand down, so each child gets a fresh one on the system default, 437 or 850 on
 * most machines rather than UTF-8. A DisplayName of "Café" then arrived as a lone 0x82 byte, which
 * decodes as U+FFFD, and a Japanese one as "??", lost inside PowerShell before it was written at all.
 * Setting the output encoding first makes the bytes UTF-8, which is what `sniffEncoding` assumes.
 *
 * `-EncodedCommand` because its base64 contains none of the characters `assertSafeArg` refuses, so the
 * script needs no quoting and no temp file (a `-File` path would break on a username with a space).
 */
export function powershellArgs(script: string): string[] {
  const full = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${script}`;
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')];
}

// ── running ───────────────────────────────────────────────────────────────────────────────────

/*
  Commands that hold the quit, in flight. A root package transaction writes into pipes whose only
  reader is this process, so the app must not exit while one runs; an AUR helper batch starts pkexec
  install steps of its own, which a quit could cut off. The quit guard in index.ts reads this.
  `uninterruptible` implies holding the quit; `holdsQuit` holds it without changing how Cancel works.
  Only Linux sets either, so on Windows and macOS both counts are always zero.
*/
let quitHoldsInFlight = 0;
let uninterruptibleInFlight = 0;
let idleWaiters: Array<() => void> = [];

/** True while a command that holds the quit (a root transaction, an AUR batch) has started and not finished. */
export function quitHeld(): boolean {
  return quitHoldsInFlight > 0;
}

/** Resolves once no command holds the quit; at once when none does. */
export function whenQuitUnheld(): Promise<void> {
  if (quitHoldsInFlight === 0) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

/** True while an uninterruptible command (a root package transaction) has started and not finished. */
export function uninterruptibleRunning(): boolean {
  return uninterruptibleInFlight > 0;
}

function quitHoldEnded(): void {
  quitHoldsInFlight = Math.max(0, quitHoldsInFlight - 1);
  if (quitHoldsInFlight > 0) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const wake of waiters) wake();
}

/**
 * How long an uninterruptible command's result waits for its pipes after the command has exited. A
 * grandchild it left behind can hold them open indefinitely; the exit code is what matters.
 */
const UNINTERRUPTIBLE_DRAIN_MS = 2_000;

export type StreamName = 'stdout' | 'stderr';

export interface RunOptions {
  /** Absolute path to the executable, as returned by `resolveBinary`. */
  file: string;
  args: string[];
  /** Milliseconds before the process tree is killed. */
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called for every clean, non-noise line as it arrives. */
  onLine?: (line: string, stream: StreamName) => void;
  cwd?: string;
  /** Extra environment on top of the inherited one. */
  extraEnv?: NodeJS.ProcessEnv;
  /**
   * Text to write to the child's stdin, which is then closed.
   *
   * This is how a helper SCRIPT is handed to an interpreter without going near the argument
   * validator: `python -` and `node -` both read a program from stdin, so the whole program travels
   * out-of-band instead of being squeezed through a command line that (correctly) refuses spaces and
   * quotes. Without it the only options are `-c "…"`, which needs the very characters
   * `assertSafeArg` exists to reject, or a temp file, whose path breaks on a username with a space.
   */
  input?: string;
  /**
   * Finish as soon as the output so far satisfies this, without waiting for the pipe to close. The
   * login shell lookup needs it: an rc file that backgrounds a job leaves that job holding stdout, and
   * `close` would then wait for the job, not the shell. The process group is stopped once it settles.
   */
  settleWhen?: (stdout: string) => boolean;
  /**
   * Answer the command's interactive prompts one by one, instead of a blanket `-y`.
   *
   * Called with the unterminated tail of stdout or stderr (cleaned, trailing space trimmed) whenever
   * output pauses on a line with no newline: that is what a prompt looks like, `Is this ok [y/N]: `
   * from dnf or `:: Proceed with installation? [Y/n] ` from pacman. Return the text to write to stdin
   * (include the newline), or null to write nothing. `recent` is the last 20 complete lines from both
   * streams, so a provider can tell which question it is being asked.
   *
   * With this set, stdin is a pipe kept open until the command exits. Cannot be combined with `input`.
   */
  answer?: (tail: string, recent: string[]) => string | null;
  /** Never signal this process: on cancel or timeout, keep waiting and report through onOverrun. */
  uninterruptible?: boolean;
  /**
   * Hold a quit of the app until this command exits, as an uninterruptible command does, while Cancel
   * and the timeout still stop it. For an AUR helper batch, which runs as the user but starts its own
   * pkexec install steps. `uninterruptible` implies it.
   */
  holdsQuit?: boolean;
  onOverrun?: (reason: 'cancel' | 'timeout') => void;
}

export interface CommandResult {
  /** Exit code, or null when the process was killed or failed to start. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Clean lines from both streams, in arrival order. */
  lines: string[];
  timedOut: boolean;
  cancelled: boolean;
  /** True when the executable could not be started at all. */
  spawnFailed: boolean;
  durationMs: number;
  /** The command line as a human would type it, for the log header. */
  display: string;
  /**
   * True when the command ran through polkit's `pkexec` (the elevation model's `wrap`). Set by the
   * provider that wrapped it, not here: it is what tells the session that exit 126 and 127 are pkexec's
   * own answers (dialog dismissed, no dialog available) rather than the package manager's.
   */
  viaPkexec?: boolean;
  /**
   * Set by a provider that read the transcript and knows why a failed command failed, in a sentence
   * fit for the row (dnf: which signing key was refused, and how to accept it). Not retryable: the
   * same command would fail the same way.
   */
  failureDetail?: string;
  /** Set by a provider after a successful command when the system must restart to finish (dnf). */
  restartPending?: boolean;
  /** Set by a provider: how many signing keys the command imported, as the manager confirmed (dnf). */
  keysAccepted?: number;
}

/** Quote for a `cmd.exe /c` verbatim command line. Safe because `"` can never appear in an arg. */
/**
 * How long an unterminated line must sit unchanged before it is taken for a prompt. Long enough that a
 * chunk boundary inside a line being written does not look like one, short enough not to be noticed.
 */
const PROMPT_QUIET_MS = 150;

/** How many complete lines `answer` is shown, to tell one question from another. */
const RECENT_LINES = 20;

function quoteForCmd(part: string): string {
  return /\s/.test(part) ? `"${part}"` : part;
}

/**
 * Build the single argument that follows `cmd.exe /d /s /c`.
 *
 * `cmd /s /c` strips the first and the last quote character of everything after `/c` and runs the
 * rest verbatim. So passing `"C:\Program Files\nodejs\npm.cmd" --version` gets those two quotes
 * removed, leaving an unquoted path with a space in it, cmd then tries to run `C:\Program`. Wrapping
 * the whole command line in one MORE pair of quotes is what makes `/s` strip the right ones.
 *
 * Verified against `npm.cmd --version` on this machine: unwrapped exits 1 with
 * "'C:\Program' is not recognized"; wrapped prints the version.
 */
function cmdCommandLine(file: string, args: string[]): string {
  return `"${[quoteForCmd(file), ...args.map(quoteForCmd)].join(' ')}"`;
}

export function displayCommand(file: string, args: string[]): string {
  const base = file.split(/[\\/]/).pop() ?? file;
  return [base, ...args].map(quoteForCmd).join(' ');
}

/**
 * Environment applied to every child: no colour, no progress animation, no interactive prompts.
 *
 * Without these, `npm` writes a spinner, `pip` writes upgrade notices with ANSI colour, and `winget`
 * can block forever waiting for an agreement prompt that nobody can see.
 */
function childEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CLICOLOR: '0',
    TERM: 'dumb',
    npm_config_color: 'false',
    npm_config_progress: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    WINGET_DISABLE_INTERACTIVITY: '1',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    ...extra,
  };
}

export async function runCommand(options: RunOptions): Promise<CommandResult> {
  const { uninterruptible = false, holdsQuit = false } = options;
  if (!uninterruptible && !holdsQuit) return execute(options);

  // Counted before anything can throw, and released in finally, so no outcome can leak a hold.
  quitHoldsInFlight++;
  if (uninterruptible) uninterruptibleInFlight++;
  try {
    return await execute(options);
  } finally {
    if (uninterruptible) uninterruptibleInFlight = Math.max(0, uninterruptibleInFlight - 1);
    quitHoldEnded();
  }
}

async function execute(options: RunOptions): Promise<CommandResult> {
  const {
    file,
    args,
    timeoutMs,
    signal,
    onLine,
    cwd,
    input,
    answer,
    settleWhen,
    uninterruptible = false,
    onOverrun,
  } = options;

  if (input !== undefined && answer) {
    throw new Error('runCommand takes input or answer, not both: input closes stdin, answer keeps it open.');
  }
  for (const arg of args) assertSafeArg(arg);

  const startedAt = Date.now();
  const display = displayCommand(file, args);

  const abortedResult = (): CommandResult => ({
    code: null,
    stdout: '',
    stderr: '',
    lines: [],
    timedOut: false,
    cancelled: true,
    spawnFailed: false,
    durationMs: Date.now() - startedAt,
    display,
  });

  if (signal?.aborted) return abortedResult();

  const ext = extname(file).toLowerCase();
  const viaCmd = ext === '.cmd' || ext === '.bat';
  const env = childEnv(options.extraEnv);

  const stdin: 'ignore' | 'pipe' = input === undefined && !answer ? 'ignore' : 'pipe';

  const child = viaCmd
    ? spawn('cmd.exe', ['/d', '/s', '/c', cmdCommandLine(file, args)], {
        windowsVerbatimArguments: true,
        windowsHide: true,
        stdio: [stdin, 'pipe', 'pipe'],
        cwd,
        env,
      })
    : spawn(file, args, {
        windowsHide: true,
        // On POSIX the child leads its own process group, so cancel can signal everything it started.
        detached: process.platform !== 'win32',
        stdio: [stdin, 'pipe', 'pipe'],
        cwd,
        env,
      });

  if (input !== undefined && child.stdin) {
    // A child that exits before reading raises EPIPE on this write; that is a normal outcome, not an
    // error worth surfacing, so it is swallowed and the exit code speaks for the run.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input, 'utf8');
  }
  // A prompt answered just as the command exits raises EPIPE; the exit code speaks for the run.
  if (answer && child.stdin) child.stdin.on('error', () => undefined);
  const running = (): boolean => child.exitCode === null && child.signalCode === null;

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const lines: string[] = [];

  let timedOut = false;
  let cancelled = false;
  let settled = false;

  /** Incremental line splitter: buffers a partial trailing line until the next chunk completes it. */
  const attach = (
    stream: NodeJS.ReadableStream | null,
    name: StreamName,
    sink: string[],
  ): void => {
    if (!stream) return;
    const decoder = new StreamDecoder();
    let pending = '';

    const emit = (raw: string): void => {
      const line = cleanLine(raw);
      if (isNoiseLine(line)) return;
      lines.push(line);
      onLine?.(line, name);
    };

    /*
      Prompt detection. A prompt is output that stopped on an unterminated line. A chunk boundary can
      also fall mid-line, so the tail must sit unchanged for PROMPT_QUIET_MS first; any new output on
      this stream restarts the wait, and once it has fired it does not fire again until new output
      arrives, so one prompt is never answered twice. A tail ending in a carriage return is a progress
      redraw, not a question.
    */
    let quiet: NodeJS.Timeout | null = null;
    const watchForPrompt = (): void => {
      if (quiet) clearTimeout(quiet);
      quiet = null;
      if (!answer || pending.length === 0 || pending.endsWith('\r')) return;
      quiet = setTimeout(promptPaused, PROMPT_QUIET_MS);
    };
    const promptPaused = (): void => {
      quiet = null;
      if (!answer || settled || !running()) return;
      const tail = cleanLine(pending);
      if (tail.length === 0) return;
      let reply: string | null;
      try {
        reply = answer(tail, lines.slice(-RECENT_LINES));
      } catch {
        // A broken answerer must not leave the command waiting forever (an uninterruptible one would
        // wait for good). End of input is read as "no" by the package managers that prompt.
        child.stdin?.end();
        return;
      }
      if (reply === null) return;
      child.stdin?.write(reply, 'utf8');
      // The answer stands in for what a terminal would have echoed: it ends the prompt's line, and the
      // transcript shows the question and the answer together.
      pending = '';
      const shown = `${tail} ${reply.replace(/\r?\n$/, '')}`.trimEnd();
      lines.push(shown);
      onLine?.(shown, name);
    };

    stream.on('data', (chunk: Buffer) => {
      const text = decoder.write(chunk);
      if (!text) return;
      sink.push(text);
      pending += text;
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      for (const part of parts) emit(part);
      watchForPrompt();
    });

    stream.on('end', () => {
      if (quiet) clearTimeout(quiet);
      quiet = null;
      const rest = decoder.end();
      if (rest) sink.push(rest);
      const leftover = pending + rest;
      pending = '';
      if (leftover.length > 0) emit(leftover);
    });

    stream.on('error', () => {
      /* the close handler reports the outcome */
    });
  };

  attach(child.stdout, 'stdout', stdoutChunks);
  attach(child.stderr, 'stderr', stderrChunks);

  const stop = (): void => {
    if (settled) return;
    // sudo relays SIGTERM to the root command it runs, which this process cannot signal itself. A
    // SIGKILL would take sudo down and orphan that command mid-install, so sudo only ever gets SIGTERM.
    killTree(child.pid, { gentle: file === '/usr/bin/sudo' });
  };

  /** Resolves the run early: settleWhen matched, or the command exited after a cancel or timeout. */
  let finishEarly: (code: number | null) => void = () => undefined;
  if (settleWhen && child.stdout) {
    child.stdout.on('data', () => {
      if (!settled && settleWhen(stdoutChunks.join(''))) {
        finishEarly(0);
        killTree(child.pid);
      }
    });
  }

  /*
    A package transaction running as root (dnf, pacman through pkexec) is never signalled, by Cancel or
    by the timeout. Killing one midway is how a system ends up half upgraded, and the kill would fail
    with EPERM anyway, since pkexec runs the tool as root. So an uninterruptible command only reports
    the cancel or the timeout through onOverrun and goes on waiting; the result is the command's own.

    The app cannot tell when pkexec's password dialog has been answered, so the transaction is treated
    as possibly started from the moment the command is spawned, and Cancel never signals it at all. A
    cancel that arrives before the spawn still abandons the step (the early return above). While the
    dialog is still showing, the user can dismiss it themselves, and pkexec then exits 126.
  */
  const overrun = (reason: 'cancel' | 'timeout'): void => {
    if (!settled) onOverrun?.(reason);
  };

  const timer = setTimeout(() => {
    if (uninterruptible) {
      overrun('timeout');
      return;
    }
    timedOut = true;
    stop();
  }, timeoutMs);

  const onAbort = (): void => {
    if (uninterruptible) {
      overrun('cancel');
      return;
    }
    cancelled = true;
    stop();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let spawnFailed = false;

  const code = await new Promise<number | null>((resolve) => {
    finishEarly = resolve;
    // After a cancel or timeout, a detached grandchild can keep the pipes open long after the command
    // itself has gone. Give the output half a second to drain, then report rather than wait on it.
    // An uninterruptible command is never cancelled or timed out, so it gets the same treatment on
    // every exit, with longer to drain: its exit code is the transaction's result.
    child.on('exit', (exitCode) => {
      // Nothing is left to answer: release the pipe kept open for prompts.
      if (answer) child.stdin?.destroy();
      if (cancelled || timedOut) setTimeout(() => resolve(exitCode), 500).unref();
      else if (uninterruptible) setTimeout(() => resolve(exitCode), UNINTERRUPTIBLE_DRAIN_MS).unref();
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnFailed = true;
      const message =
        err.code === 'ENOENT'
          ? `${file} is no longer on this system.`
          : `Failed to start ${file}: ${err.message}`;
      stderrChunks.push(`${message}\n`);
      lines.push(message);
      onLine?.(message, 'stderr');
      resolve(null);
    });
    child.on('close', (exitCode) => {
      if (spawnFailed) return;
      resolve(exitCode);
    });
  });

  settled = true;
  clearTimeout(timer);
  signal?.removeEventListener('abort', onAbort);

  return {
    code,
    stdout: stdoutChunks.join(''),
    stderr: stderrChunks.join(''),
    lines,
    timedOut,
    cancelled,
    spawnFailed,
    durationMs: Date.now() - startedAt,
    display,
  };
}

/**
 * Kill a process and everything it started.
 *
 * `child.kill()` on Windows only signals the immediate child, which leaves winget's installer
 * subprocess and choco's embedded PowerShell running after a cancel. `taskkill /T` walks the tree.
 */
export function killTree(pid: number | undefined, options: { gentle?: boolean } = {}): void {
  if (!pid) return;
  if (process.platform !== 'win32') {
    killGroup(pid, options.gentle ?? false);
    return;
  }
  try {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    }).on('error', () => {
      /* nothing left to do */
    });
  } catch {
    /* nothing left to do */
  }
}

/**
 * POSIX equivalent of `taskkill /T`: signal the child's whole process group (the child was spawned
 * `detached`, so its pid is the group id). SIGTERM first so installers can clean up, then SIGKILL for
 * anything still there after 3 seconds.
 */
function killGroup(pid: number, gentle: boolean): void {
  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      /* the group is already gone */
    }
  };
  signalGroup('SIGTERM');
  if (!gentle) setTimeout(() => signalGroup('SIGKILL'), 3_000).unref();
}
