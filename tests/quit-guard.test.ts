/**
 * quit-guard.test.ts: the app does not exit while a root package transaction is running.
 *
 * The transaction's output pipes have only one reader, this process. Quitting mid-transaction leaves
 * the root tool writing into a closed pipe, and pacman dies of SIGPIPE halfway through an upgrade. So a
 * close or quit request during an uninterruptible command is held, announced once, and carried out by
 * itself when the command exits. With nothing uninterruptible running, a quit goes ahead at once.
 *
 * The only process started is Node itself running a tiny script that stands in for a transaction.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCommand, uninterruptibleRunning, whenUninterruptibleIdle } from '../src/main/exec.js';
import { QuitGuard, decideQuit } from '../src/main/quit-guard.js';

let dir: string;
let transaction: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dlutf-quit-'));
  transaction = join(dir, 'transaction.js');
  await writeFile(
    transaction,
    "console.log('started');\nsetTimeout(() => { console.log('finished'); process.exit(0); }, 600);\n",
  );
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function guardWithSpies() {
  const events: string[] = [];
  const guard = new QuitGuard({
    busy: uninterruptibleRunning,
    whenIdle: whenUninterruptibleIdle,
    announce: () => void events.push('announce'),
    quit: () => void events.push('quit'),
  });
  return { guard, events };
}

describe('decideQuit', () => {
  it('lets a quit through when nothing uninterruptible is running', () => {
    expect(decideQuit(false, false)).toBe('proceed');
    expect(decideQuit(false, true)).toBe('proceed');
  });

  it('defers the first request during an uninterruptible command, and only holds the ones after it', () => {
    expect(decideQuit(true, false)).toBe('defer');
    expect(decideQuit(true, true)).toBe('hold');
  });
});

describe('QuitGuard', () => {
  it('lets a quit through at once when no command is running', () => {
    const { guard, events } = guardWithSpies();
    expect(uninterruptibleRunning()).toBe(false);
    expect(guard.request()).toBe(true);
    expect(events).toEqual([]);
  });

  it('lets a quit through at once while an ordinary command is running', async () => {
    const { guard, events } = guardWithSpies();
    let allowed: boolean | null = null;
    const outcome = await runCommand({
      file: process.execPath,
      args: [transaction],
      timeoutMs: 20_000,
      onLine: (line) => {
        if (line === 'started') allowed = guard.request();
      },
    });
    expect(outcome.code).toBe(0);
    expect(allowed).toBe(true);
    expect(events).toEqual([]);
  });

  it('defers a quit during an uninterruptible command, survives a second request, and quits once it exits', async () => {
    const { guard, events } = guardWithSpies();
    const answers: boolean[] = [];
    let beforeExit: string[] = [];
    const outcome = await runCommand({
      file: process.execPath,
      args: [transaction],
      timeoutMs: 20_000,
      uninterruptible: true,
      onLine: (line) => {
        if (line === 'finished') beforeExit = [...events];
        if (line !== 'started') return;
        answers.push(guard.request());
        answers.push(guard.request());
      },
    });
    // The transaction ran to its own end.
    expect(outcome).toMatchObject({ code: 0, cancelled: false, timedOut: false });
    expect(outcome.lines).toContain('finished');
    expect(answers).toEqual([false, false]);
    // Announced once, and nothing quit while the transaction was still writing.
    expect(beforeExit).toEqual(['announce']);

    // The deferred quit follows the command's exit, without anyone asking again.
    await whenUninterruptibleIdle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(['announce', 'quit']);
    expect(uninterruptibleRunning()).toBe(false);
    // The quit it starts is let through.
    expect(guard.request()).toBe(true);
  });

  it('reports idle at once when nothing uninterruptible is running', async () => {
    await expect(whenUninterruptibleIdle()).resolves.toBeUndefined();
  });
});
