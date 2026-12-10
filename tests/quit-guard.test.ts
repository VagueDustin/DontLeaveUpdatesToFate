/**
 * quit-guard.test.ts: the app does not exit while a root package transaction or an AUR batch is running.
 *
 * The transaction's output pipes have only one reader, this process. Quitting mid-transaction leaves
 * the root tool writing into a closed pipe, and pacman dies of SIGPIPE halfway through an upgrade. So a
 * close or quit request during a command that holds the quit is held, announced once, and carried out by
 * itself when the command exits. Asking again offers a deliberate way out ("Quit anyway"), for a command
 * that never exits. With nothing holding the quit, a quit goes ahead at once.
 *
 * The only processes started are Node itself running a tiny script that stands in for a transaction.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { quitHeld, runCommand, uninterruptibleRunning, whenQuitUnheld } from '../src/main/exec.js';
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

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A promise with its resolver outside, for a dialog or a command the test finishes by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A guard over the real exec counter; the confirmation is answered by `answers` in order. */
function guardWithSpies(answers: Array<Promise<boolean>> = []) {
  const events: string[] = [];
  const guard = new QuitGuard({
    busy: quitHeld,
    whenIdle: whenQuitUnheld,
    announce: () => void events.push('announce'),
    confirmForce: () => {
      events.push('ask');
      return answers.shift() ?? new Promise<boolean>(() => undefined);
    },
    forceQuit: () => void events.push('force'),
    quit: () => void events.push('quit'),
  });
  return { guard, events };
}

/** A guard over a hand-driven busy flag and idle promise, so each step can be checked in turn. */
function guardWithFakeWork() {
  const events: string[] = [];
  const work = { busy: true, idle: deferred<void>() };
  const dialogs: Array<ReturnType<typeof deferred<boolean>>> = [];
  const guard = new QuitGuard({
    busy: () => work.busy,
    whenIdle: () => work.idle.promise,
    announce: () => void events.push('announce'),
    confirmForce: () => {
      events.push('ask');
      const dialog = deferred<boolean>();
      dialogs.push(dialog);
      return dialog.promise;
    },
    forceQuit: () => void events.push('force'),
    quit: () => void events.push('quit'),
  });
  const finishWork = async (): Promise<void> => {
    work.busy = false;
    work.idle.resolve();
    await tick();
  };
  return { guard, events, dialogs, finishWork };
}

describe('decideQuit', () => {
  it('lets a quit through when nothing holds it', () => {
    expect(decideQuit({ busy: false, waiting: false, asking: false, forced: false })).toBe('proceed');
    expect(decideQuit({ busy: false, waiting: true, asking: true, forced: false })).toBe('proceed');
  });

  it('defers the first request while busy, asks on the next, and holds while the question is open', () => {
    expect(decideQuit({ busy: true, waiting: false, asking: false, forced: false })).toBe('defer');
    expect(decideQuit({ busy: true, waiting: true, asking: false, forced: false })).toBe('ask');
    expect(decideQuit({ busy: true, waiting: true, asking: true, forced: false })).toBe('hold');
  });

  it('lets every request through once the user chose to quit anyway', () => {
    expect(decideQuit({ busy: true, waiting: true, asking: false, forced: true })).toBe('proceed');
  });
});

describe('QuitGuard escape', () => {
  it('defers the first request and announces it, without asking', () => {
    const { guard, events } = guardWithFakeWork();
    expect(guard.request()).toBe(false);
    expect(events).toEqual(['announce']);
  });

  it('asks on the second request; Keep waiting holds, and a third request asks again', async () => {
    const { guard, events, dialogs } = guardWithFakeWork();
    expect(guard.request()).toBe(false);
    expect(guard.request()).toBe(false);
    expect(events).toEqual(['announce', 'ask']);

    dialogs[0]!.resolve(false);
    await tick();
    expect(events).toEqual(['announce', 'ask']);

    expect(guard.request()).toBe(false);
    expect(events).toEqual(['announce', 'ask', 'ask']);
  });

  it('quits anyway when asked to, and lets the quit it starts through', async () => {
    const { guard, events, dialogs } = guardWithFakeWork();
    guard.request();
    guard.request();
    dialogs[0]!.resolve(true);
    await tick();
    expect(events).toEqual(['announce', 'ask', 'force']);
    // The quit that forceQuit starts comes back through request while the work still runs.
    expect(guard.request()).toBe(true);
  });

  it('opens one dialog at a time: requests while it is open do nothing', () => {
    const { guard, events, dialogs } = guardWithFakeWork();
    guard.request();
    expect(guard.request()).toBe(false);
    expect(guard.request()).toBe(false);
    expect(guard.request()).toBe(false);
    expect(events).toEqual(['announce', 'ask']);
    expect(dialogs).toHaveLength(1);
  });

  it('quits once when the work finishes while the dialog is open, and ignores the answer', async () => {
    const { guard, events, dialogs, finishWork } = guardWithFakeWork();
    guard.request();
    guard.request();
    await finishWork();
    expect(events).toEqual(['announce', 'ask', 'quit']);

    dialogs[0]!.resolve(true);
    await tick();
    expect(events).toEqual(['announce', 'ask', 'quit']);
  });

  it('treats a dialog that fails as Keep waiting, and asks again next time', async () => {
    const events: string[] = [];
    const guard = new QuitGuard({
      busy: () => true,
      whenIdle: () => new Promise<void>(() => undefined),
      announce: () => void events.push('announce'),
      confirmForce: () => {
        events.push('ask');
        return Promise.reject(new Error('no window'));
      },
      forceQuit: () => void events.push('force'),
      quit: () => void events.push('quit'),
    });
    guard.request();
    guard.request();
    await tick();
    expect(events).toEqual(['announce', 'ask']);
    guard.request();
    expect(events).toEqual(['announce', 'ask', 'ask']);
  });
});

describe('QuitGuard', () => {
  it('lets a quit through at once when no command is running', () => {
    const { guard, events } = guardWithSpies();
    expect(quitHeld()).toBe(false);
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

  it('defers a quit during an uninterruptible command, asks on a second request, and quits once it exits', async () => {
    // The question is left unanswered: the command's own exit is what quits.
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
    // Announced once, asked once, and nothing quit while the transaction was still writing.
    expect(beforeExit).toEqual(['announce', 'ask']);

    // The deferred quit follows the command's exit, without anyone asking again.
    await whenQuitUnheld();
    await tick();
    expect(events).toEqual(['announce', 'ask', 'quit']);
    expect(quitHeld()).toBe(false);
    // The quit it starts is let through.
    expect(guard.request()).toBe(true);
  });

  it('defers a quit during a command that only holds the quit, the same way', async () => {
    const { guard, events } = guardWithSpies();
    let answer: boolean | null = null;
    let uninterruptible: boolean | null = null;
    const outcome = await runCommand({
      file: process.execPath,
      args: [transaction],
      timeoutMs: 20_000,
      holdsQuit: true,
      onLine: (line) => {
        if (line !== 'started') return;
        answer = guard.request();
        uninterruptible = uninterruptibleRunning();
      },
    });
    expect(outcome.code).toBe(0);
    expect(answer).toBe(false);
    expect(uninterruptible).toBe(false);
    await whenQuitUnheld();
    await tick();
    expect(events).toEqual(['announce', 'quit']);
  });

  it('never leaks a hold when starting the command throws', async () => {
    // A NUL byte in the file name makes spawn throw synchronously.
    await expect(
      runCommand({ file: 'no\0such', args: [], timeoutMs: 1_000, holdsQuit: true }),
    ).rejects.toThrow();
    await expect(
      runCommand({ file: 'no\0such', args: [], timeoutMs: 1_000, uninterruptible: true }),
    ).rejects.toThrow();
    expect(quitHeld()).toBe(false);
    expect(uninterruptibleRunning()).toBe(false);
  });

  it('reports idle at once when nothing holds the quit', async () => {
    await expect(whenQuitUnheld()).resolves.toBeUndefined();
  });
});
