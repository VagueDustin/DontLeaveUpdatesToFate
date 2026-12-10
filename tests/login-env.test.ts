/**
 * login-env.test.ts: picking up the login shell's environment when the app is launched from Finder.
 */

import { describe, expect, it, vi } from 'vitest';

import type { CommandResult } from '../src/main/exec.js';
import {
  LOGIN_SHELL_TIMEOUT_MS,
  fallbackEnv,
  fallbackPathFor,
  parseNulEnv,
  pickEnv,
  readLoginShellEnv,
  type ShellRunner,
} from '../src/main/platform/login-env.js';

const result = (patch: Partial<CommandResult>): CommandResult => ({
  code: 0,
  stdout: '',
  stderr: '',
  lines: [],
  timedOut: false,
  cancelled: false,
  spawnFailed: false,
  durationMs: 1,
  display: '',
  ...patch,
});

describe('parseNulEnv', () => {
  it('parses NUL-separated env output and ignores a banner before it', () => {
    const out = 'Welcome to zsh!\nPATH=/opt/homebrew/bin:/usr/bin\0HOME=/Users/dev\0CARGO_HOME=/Users/dev/.cargo\0';
    const env = parseNulEnv(out);
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin');
    expect(env.CARGO_HOME).toBe('/Users/dev/.cargo');
  });

  it('keeps values that contain = and newlines', () => {
    const env = parseNulEnv('A=x=y\0B=line1\nline2\0');
    expect(env.A).toBe('x=y');
    expect(env.B).toBe('line1\nline2');
  });
});

describe('pickEnv', () => {
  it('keeps only the variables managers need', () => {
    const picked = pickEnv({
      PATH: 'a',
      SECRET_TOKEN: 'x',
      HOMEBREW_PREFIX: '/opt/homebrew',
      UV_CACHE_DIR: 'c',
      PNPM_HOME: 'p',
      RUSTUP_HOME: 'r',
    });
    expect(Object.keys(picked).sort()).toEqual(['HOMEBREW_PREFIX', 'PATH', 'PNPM_HOME', 'RUSTUP_HOME', 'UV_CACHE_DIR']);
  });
});

describe('fallbackEnv', () => {
  it('puts Homebrew and user bins before the system path', () => {
    expect(fallbackEnv('/Users/dev', { PATH: '/usr/bin:/bin' }).PATH).toBe(
      '/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/Users/dev/.cargo/bin:/Users/dev/.local/bin:/usr/bin:/bin',
    );
  });

  it('does not repeat a directory the current PATH already has', () => {
    expect(fallbackEnv('/Users/dev', { PATH: '/opt/homebrew/bin:/usr/bin' }).PATH).toBe(
      '/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/Users/dev/.cargo/bin:/Users/dev/.local/bin:/usr/bin',
    );
  });
});

describe('readLoginShellEnv', () => {
  it('asks the login shell with fixed arguments, the command on stdin, and a 3 second budget', async () => {
    let seen: { file: string; args: string[]; timeoutMs: number; input: string } | null = null;
    const env = await readLoginShellEnv('/bin/zsh', async (o) => {
      seen = o;
      return result({ stdout: 'banner\n__FATE_ENV_BEGIN__\0PATH=/opt/homebrew/bin:/usr/bin\0__FATE_ENV_END__\0' });
    });
    expect(seen!.file).toBe('/bin/zsh');
    expect(seen!.args).toEqual(['-il']);
    expect(seen!.timeoutMs).toBe(3_000);
    expect(seen!.input).toContain('/usr/bin/env -0');
    expect(env?.PATH).toBe('/opt/homebrew/bin:/usr/bin');
  });

  it('returns null when the shell times out', async () => {
    expect(await readLoginShellEnv('/bin/zsh', async () => result({ code: null, timedOut: true }))).toBeNull();
  });

  it('returns null when the output has no PATH', async () => {
    expect(await readLoginShellEnv('/bin/zsh', async () => result({ stdout: 'garbage' }))).toBeNull();
    expect(
      await readLoginShellEnv('/bin/zsh', async () => result({ stdout: '__FATE_ENV_BEGIN__\0HOME=/x\0__FATE_ENV_END__\0' })),
    ).toBeNull();
  });
});

describe('fallbackPathFor', () => {
  it('lists the usual Linux locations, user bins first', () => {
    expect(fallbackPathFor('linux', '/home/dev')).toEqual([
      '/home/dev/.local/bin',
      '/home/dev/.cargo/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/usr/sbin',
      '/var/lib/flatpak/exports/bin',
    ]);
  });

  it('keeps the macOS list Homebrew first', () => {
    expect(fallbackPathFor('mac', '/Users/dev').slice(0, 2)).toEqual(['/opt/homebrew/bin', '/opt/homebrew/sbin']);
  });

  it('feeds fallbackEnv for Linux', () => {
    expect(fallbackEnv('/home/dev', { PATH: '/usr/bin:/opt/x' }, 'linux').PATH).toBe(
      '/home/dev/.local/bin:/home/dev/.cargo/bin:/usr/local/bin:/usr/bin:/usr/sbin:/var/lib/flatpak/exports/bin:/opt/x',
    );
  });
});

describe('readLoginShellEnv deadline', () => {
  it('gives up within the timeout even when the runner ignores its own timeout', async () => {
    vi.useFakeTimers();
    try {
      const slow: ShellRunner = () =>
        new Promise((resolve) => setTimeout(() => resolve(result({ stdout: '__FATE_ENV_BEGIN__\0PATH=/x\0__FATE_ENV_END__\0' })), 5_000));
      const pending = readLoginShellEnv('/bin/bash', slow);
      await vi.advanceTimersByTimeAsync(LOGIN_SHELL_TIMEOUT_MS);
      expect(await pending).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still parses output with a banner ahead of the first NUL entry', async () => {
    const env = await readLoginShellEnv('/bin/bash', async () =>
      result({ stdout: 'Last login: today\nWelcome\n__FATE_ENV_BEGIN__\0PATH=/home/dev/.cargo/bin:/usr/bin\0__FATE_ENV_END__\0' }),
    );
    expect(env?.PATH).toBe('/home/dev/.cargo/bin:/usr/bin');
  });
});
