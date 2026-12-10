/**
 * signing-keys.test.ts: the Linux signing-key setting, and answering a package manager's prompts.
 *
 * The setting decides what happens when an update needs a repository key the system has not accepted
 * (design 5.4a): refuse by default. Holding that line inside a transaction means running without a
 * blanket `-y` and answering each prompt individually, which is what `answer` in exec.ts is for.
 */

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { runCommand } from '../src/main/exec.js';
import { DEFAULT_SETTINGS, normaliseSettings } from '../src/main/settings.js';

describe('signingKeys setting', () => {
  it('refuses by default', () => {
    expect(DEFAULT_SETTINGS.signingKeys).toBe('refuse');
    expect(normaliseSettings({}).signingKeys).toBe('refuse');
  });

  it('keeps a stored accept', () => {
    expect(normaliseSettings({ signingKeys: 'accept' }).signingKeys).toBe('accept');
  });

  it('reads anything else as refuse', () => {
    expect(normaliseSettings({ signingKeys: 'yes' }).signingKeys).toBe('refuse');
    expect(normaliseSettings({ signingKeys: true }).signingKeys).toBe('refuse');
  });
});

// Run from the fixtures folder by its bare name: the repository path has an apostrophe and spaces,
// which assertSafeArg (rightly) refuses in an argument.
const FIXTURES = join(import.meta.dirname, 'fixtures');
const PROMPTER = 'prompter.mjs';
const PROMPT = 'Is this ok [y/N]:';

function prompter(mode: string, answer?: (tail: string, recent: string[]) => string | null) {
  const lines: string[] = [];
  const calls: { tail: string; recent: string[] }[] = [];
  const result = runCommand({
    file: process.execPath,
    args: [PROMPTER, mode],
    timeoutMs: 10_000,
    cwd: FIXTURES,
    onLine: (line) => lines.push(line),
    answer: answer
      ? (tail, recent) => {
          calls.push({ tail, recent: [...recent] });
          return answer(tail, recent);
        }
      : undefined,
  });
  return { result, lines, calls };
}

describe('runCommand answer', () => {
  it('writes the answer to a prompt left on an unterminated line', async () => {
    const { result, lines, calls } = prompter('plain', () => 'y\n');
    expect((await result).code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tail).toBe(PROMPT);
    expect(calls[0]!.recent).toEqual(['Dependencies resolved.', 'Total size of inbound packages is 1 MiB.']);
    expect(lines).toContain('Is this ok [y/N]: y');
    expect(lines).toContain('Complete!');
  });

  it('declines when the answer says no', async () => {
    const { result, lines } = prompter('plain', () => 'n\n');
    expect((await result).code).toBe(1);
    expect(lines).toContain('Is this ok [y/N]: n');
    expect(lines).toContain('Operation aborted.');
  });

  it('waits for a prompt that arrives in two pieces, and answers it once', async () => {
    const { result, calls } = prompter('split', () => 'y\n');
    expect((await result).code).toBe(0);
    expect(calls.map((c) => c.tail)).toEqual([PROMPT]);
  });

  it('does not take a carriage-return progress redraw for a prompt', async () => {
    const { result, calls } = prompter('progress', () => 'y\n');
    expect((await result).code).toBe(0);
    expect(calls.map((c) => c.tail)).toEqual([PROMPT]);
  });

  it('hears a prompt on stderr', async () => {
    const { result, calls } = prompter('stderr', () => 'y\n');
    expect((await result).code).toBe(0);
    expect(calls.map((c) => c.tail)).toEqual([PROMPT]);
  });

  it('writes nothing when the answer is null, and asks only once', async () => {
    const { result, lines, calls } = prompter('plain', () => null);
    // The child gives up on its own after 1.5 s of silence: stdin stayed open and nothing was written.
    expect((await result).code).toBe(3);
    expect(calls).toHaveLength(1);
    expect(lines.some((l) => l.startsWith('Is this ok [y/N]: '))).toBe(false);
  });

  it('leaves stdin closed when no answer is given', async () => {
    const { result, lines } = prompter('plain');
    // End of input straight away: stdin is 'ignore', as before.
    expect((await result).code).toBe(2);
    // Unanswered, the prompt and the next output share one line, exactly as before this option existed.
    expect(lines).toContain('Is this ok [y/N]: Operation aborted.');
  });

  it('refuses input and answer together', async () => {
    await expect(
      runCommand({
        file: process.execPath,
        args: [PROMPTER, 'plain'],
        timeoutMs: 10_000,
        cwd: FIXTURES,
        input: 'y\n',
        answer: () => 'y\n',
      }),
    ).rejects.toThrow(/input.*answer|answer.*input/);
  });

  it('still answers a command that is never interrupted', async () => {
    const result = await runCommand({
      file: process.execPath,
      args: [PROMPTER, 'plain'],
      timeoutMs: 10_000,
      cwd: FIXTURES,
      uninterruptible: true,
      answer: () => 'n\n',
    });
    expect(result.code).toBe(1);
  });
});
