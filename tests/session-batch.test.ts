/**
 * session-batch.test.ts: one command per manager, and a root transaction is never killed.
 *
 * Through pkexec, one `upgrade` per package would mean one password prompt per package, and for pacman
 * a partial upgrade. A manager with `upgradeMany` therefore gets all of its selected packages in one
 * command, and the post-run check settles each row. A dnf or pacman transaction running as root is
 * never signalled, by Cancel or by the timeout, because killing one midway is how systems get broken.
 *
 * The providers are stubbed. The only processes started are Node itself running a tiny script that
 * stands in for a long transaction.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, LogLine, ProviderId, RunSnapshot, UpdateItem } from '../src/shared/types.js';
import { runCommand, type CommandResult } from '../src/main/exec.js';
import { PKEXEC_DECLINED, PKEXEC_UNAVAILABLE } from '../src/main/platform/polkit.js';
import { providers, type Provider, type ProviderRuntime } from '../src/main/providers/index.js';
import { FINISHING_TRANSACTION, run } from '../src/main/providers/util.js';
import { Session, planRunSteps } from '../src/main/session.js';
import { DEFAULT_SETTINGS, normaliseSettings, type SettingsStore } from '../src/main/settings.js';

const { recordPrompt } = vi.hoisted(() => ({ recordPrompt: vi.fn() }));

// Every OS gets the Linux elevation model here, so the polkit prompt count can be checked on all three.
vi.mock('../src/main/platform/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/platform/index.js')>();
  return {
    ...real,
    platform: {
      ...real.platform,
      elevation: {
        kind: 'polkit',
        available: async () => true,
        wrap: (file: string, args: string[]) => ({ file: '/usr/bin/pkexec', args: [file, ...args] }),
        stats: () => ({ shown: 0, declined: 0 }),
        recordPrompt: (declined: boolean) => recordPrompt(declined),
      },
    },
  };
});

/** npm and cargo stand in for dnf and pacman (they batch); pip stands in for everything else. */
const BATCHING: ProviderId[] = ['npm', 'cargo'];
const USABLE: ProviderId[] = ['npm', 'pip', 'cargo'];

const item = (provider: ProviderId, id: string): UpdateItem => ({
  key: `${provider}:-:${id}`,
  provider,
  environment: null,
  id,
  name: id,
  currentVersion: '1.0.0',
  availableVersion: '2.0.0',
  source: null,
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
});

const result = (patch: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout: '',
  stderr: '',
  lines: [],
  timedOut: false,
  cancelled: false,
  spawnFailed: false,
  durationMs: 1,
  display: 'stub',
  ...patch,
});

function fakeSettings(): SettingsStore {
  let value: AppSettings = { ...DEFAULT_SETTINGS, skipped: [], verifyShortcuts: false };
  return {
    get value() {
      return value;
    },
    patch: async (partial: Partial<AppSettings>) => (value = normaliseSettings({ ...value, ...partial })),
  } as unknown as SettingsStore;
}

type Stubbed = Pick<Provider, 'probe' | 'scan' | 'upgrade' | 'upgradeMany'>;
const originals = new Map<Provider, Stubbed>();

/** What each manager lists as outdated. An upgrade removes a package, unless it is in `stuck`. */
let outdated: UpdateItem[] = [];
let stuck = new Set<string>();
/** Every upgrade call, in order: "one <key>" or "many <key>,<key>". */
let calls: string[] = [];
/** What a batch command returns; a test replaces it. */
let batchResult: (items: UpdateItem[], rt: ProviderRuntime) => Promise<CommandResult>;

const take = (items: UpdateItem[]): void => {
  const done = new Set(items.filter((i) => !stuck.has(i.id)).map((i) => i.key));
  outdated = outdated.filter((entry) => !done.has(entry.key));
};

beforeEach(() => {
  outdated = [
    item('npm', 'a'),
    item('npm', 'b'),
    item('npm', 'c'),
    item('pip', 'p1'),
    item('pip', 'p2'),
    item('cargo', 'x'),
    item('cargo', 'y'),
  ];
  stuck = new Set();
  calls = [];
  recordPrompt.mockClear();
  batchResult = async () => result();

  for (const provider of providers) {
    originals.set(provider, {
      probe: provider.probe,
      scan: provider.scan,
      upgrade: provider.upgrade,
      upgradeMany: provider.upgradeMany,
    });
    const usable = USABLE.includes(provider.id);
    provider.probe = async () => ({
      available: usable,
      binary: usable ? '/stub/tool' : null,
      version: usable ? '1.0.0' : null,
      unavailable: usable ? null : 'missing',
      unavailableDetail: usable ? null : 'stubbed out',
      environments: [],
    });
    provider.scan = async () => outdated.filter((entry) => entry.provider === provider.id);
    provider.upgrade = async (target) => {
      calls.push(`one ${target.key}`);
      take([target]);
      return result();
    };
    if (BATCHING.includes(provider.id)) {
      provider.upgradeMany = async (targets, _info, rt) => {
        calls.push(`many ${targets.map((t) => t.key).join(',')}`);
        const outcome = await batchResult(targets, rt);
        if (outcome.code === 0) take(targets);
        return outcome;
      };
    } else {
      delete provider.upgradeMany;
    }
  }
});

afterEach(() => {
  for (const [provider, methods] of originals) {
    Object.assign(provider, methods);
    if (!methods.upgradeMany) delete provider.upgradeMany;
  }
  originals.clear();
  vi.restoreAllMocks();
});

async function ready(onRun: (snapshot: RunSnapshot) => void = () => undefined) {
  const log: LogLine[] = [];
  const session = new Session(fakeSettings(), {
    onLog: (batch) => void log.push(...batch),
    onScan: () => undefined,
    onRun,
    onProviders: () => undefined,
  });
  await session.refreshProviders();
  await session.startScan();
  return { session, log };
}

const ALL = ['npm:-:a', 'npm:-:b', 'npm:-:c', 'pip:-:p1', 'pip:-:p2', 'cargo:-:x', 'cargo:-:y'];
const statusOf = (snapshot: RunSnapshot, key: string) => snapshot.jobs.find((job) => job.key === key);

describe('a manager with upgradeMany', () => {
  it('gets all of its selected packages in one call, and upgrade is never called for them', async () => {
    const { session } = await ready();
    await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    expect(calls).toEqual(['many npm:-:a,npm:-:b,npm:-:c']);
    expect(session.runSnapshot.jobs.map((job) => job.status)).toEqual(['success', 'success', 'success']);
    session.dispose();
  });

  it('runs in provider order then item order, with a non-batch manager one package at a time', async () => {
    const { session } = await ready();
    await session.startRun(ALL);
    expect(calls).toEqual([
      'many npm:-:a,npm:-:b,npm:-:c',
      'one pip:-:p1',
      'one pip:-:p2',
      'many cargo:-:x,cargo:-:y',
    ]);
    session.dispose();
  });

  it('shows every row of the batch as running while the one command runs', async () => {
    const seen: string[][] = [];
    batchResult = async () => result();
    const { session } = await ready((snapshot) => {
      const running = snapshot.jobs.filter((job) => job.status === 'running').map((job) => job.key);
      if (running.length > 0) seen.push(running);
    });
    await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    expect(seen).toContainEqual(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    session.dispose();
  });

  it('counts the signing keys a run accepted in a warn line after the summary', async () => {
    batchResult = async () => result({ keysAccepted: 1 });
    const { session, log } = await ready();
    await session.startRun(['npm:-:a', 'npm:-:b', 'cargo:-:x']);
    const summary = log.findIndex((line) => line.text.startsWith('Run complete'));
    expect(log[summary + 1]).toMatchObject({ text: '2 signing key(s) accepted during this run.', level: 'warn' });
    session.dispose();
  });

  it('says nothing about signing keys when none were accepted', async () => {
    const { session, log } = await ready();
    await session.startRun(['npm:-:a', 'cargo:-:x']);
    expect(log.some((line) => /signing key/.test(line.text))).toBe(false);
    session.dispose();
  });

  it('lets the post-run check fail the one package the transaction left behind', async () => {
    stuck = new Set(['b']);
    const { session } = await ready();
    const run = await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    expect(statusOf(run, 'npm:-:a')).toMatchObject({ status: 'success' });
    expect(statusOf(run, 'npm:-:c')).toMatchObject({ status: 'success' });
    expect(statusOf(run, 'npm:-:b')).toMatchObject({
      status: 'failed',
      retryable: true,
      detail: expect.stringMatching(/reported success, but 1\.0\.0 is still installed/),
    });
    session.dispose();
  });

  it('retries by re-batching only the rows still behind', async () => {
    stuck = new Set(['b']);
    const { session } = await ready();
    await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    stuck = new Set();
    calls = [];
    const retried = await session.startRun(['npm:-:b'], true);
    expect(calls).toEqual(['many npm:-:b']);
    expect(retried.jobs.map((job) => job.status)).toEqual(['success', 'success', 'success']);
    session.dispose();
  });

  it('still confirms a batch that reported "restart pending"', async () => {
    stuck = new Set(['b']);
    const { session } = await ready();
    // 3010 is not 0, so the stub's `take` would not run: do it here, as a real transaction would.
    batchResult = async (targets) => {
      take(targets);
      return result({ code: 3010 });
    };
    const run = await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    expect(statusOf(run, 'npm:-:a')).toMatchObject({ status: 'success' });
    expect(statusOf(run, 'npm:-:b')).toMatchObject({ status: 'failed', retryable: true });
    session.dispose();
  });

  it('marks every row declined when the password dialog was dismissed, and goes on to the next manager', async () => {
    batchResult = async () => result({ code: 126, viaPkexec: true });
    const { session } = await ready();
    const run = await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c', 'pip:-:p1', 'pip:-:p2']);
    for (const key of ['npm:-:a', 'npm:-:b', 'npm:-:c']) {
      expect(statusOf(run, key)).toMatchObject({ status: 'failed', detail: PKEXEC_DECLINED, retryable: true });
    }
    expect(statusOf(run, 'pip:-:p1')).toMatchObject({ status: 'success' });
    expect(statusOf(run, 'pip:-:p2')).toMatchObject({ status: 'success' });
    expect(calls).toEqual(['many npm:-:a,npm:-:b,npm:-:c', 'one pip:-:p1', 'one pip:-:p2']);
    expect(recordPrompt.mock.calls).toEqual([[true]]);
    session.dispose();
  });

  it('says plainly when no password dialog is available, and does not offer a retry', async () => {
    batchResult = async () => result({ code: 127, viaPkexec: true });
    const { session } = await ready();
    const run = await session.startRun(['npm:-:a', 'npm:-:b', 'npm:-:c']);
    for (const key of ['npm:-:a', 'npm:-:b', 'npm:-:c']) {
      expect(statusOf(run, key)).toMatchObject({ status: 'failed', detail: PKEXEC_UNAVAILABLE, retryable: false });
    }
    expect(recordPrompt.mock.calls).toEqual([[false]]);
    session.dispose();
  });

  it('counts an accepted prompt, and leaves 126 alone when the command did not go through pkexec', async () => {
    batchResult = async () => result({ code: 126 });
    const { session } = await ready();
    const run = await session.startRun(['npm:-:a']);
    expect(statusOf(run, 'npm:-:a')?.detail).not.toBe(PKEXEC_DECLINED);
    expect(recordPrompt).not.toHaveBeenCalled();

    batchResult = async () => result({ code: 0, viaPkexec: true });
    await session.startRun(['npm:-:b']);
    expect(recordPrompt.mock.calls).toEqual([[false]]);
    session.dispose();
  });
});

describe('planRunSteps', () => {
  it('keeps a batch manager in one step even when the selection interleaves managers', () => {
    const queue = [
      { provider: 'npm', key: 'a' },
      { provider: 'pip', key: 'p1' },
      { provider: 'npm', key: 'b' },
      { provider: 'cargo', key: 'x' },
      { provider: 'pip', key: 'p2' },
      { provider: 'npm', key: 'c' },
    ] as Array<{ provider: ProviderId; key: string }>;
    const steps = planRunSteps(queue, (id) => BATCHING.includes(id));
    // A batch sits where its first item stood; everything else keeps its relative order.
    expect(steps.map((step) => `${step.batch ? 'many' : 'one'} ${step.items.map((i) => i.key).join(',')}`)).toEqual([
      'many a,b,c',
      'one p1',
      'many x',
      'one p2',
    ]);
  });

  it('is one step per item when nothing batches', () => {
    const queue = [
      { provider: 'pip', key: 'p1' },
      { provider: 'npm', key: 'a' },
    ] as Array<{ provider: ProviderId; key: string }>;
    expect(planRunSteps(queue, () => false).map((step) => step.items.map((i) => i.key))).toEqual([['p1'], ['a']]);
  });
});

// ── never killing a root transaction ──────────────────────────────────────────────────────────

let dir: string;
let transaction: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dlutf-batch-'));
  // Stands in for a dnf transaction: says it started, works for a while, then exits 0 on its own.
  transaction = join(dir, 'transaction.js');
  await writeFile(
    transaction,
    "console.log('started');\nsetTimeout(() => { console.log('finished'); process.exit(0); }, 800);\n",
  );
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Every signal sent to a process group, which is how killTree stops a command on POSIX. */
function watchGroupKills(): Array<[number, unknown]> {
  const sent: Array<[number, unknown]> = [];
  const real = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    if (pid < 0) sent.push([pid, signal]);
    return real(pid, signal);
  });
  return sent;
}

describe('an uninterruptible command', () => {
  it('is not killed by the timeout, and reports the overrun once', async () => {
    const groupKills = watchGroupKills();
    const emitted: string[] = [];
    const rt: ProviderRuntime = {
      signal: new AbortController().signal,
      timeoutMs: 150,
      emit: (text) => void emitted.push(text),
      emitStream: (text) => void emitted.push(text),
      options: { includeSelfUpdatingApps: false, signingKeys: 'refuse' },
    };
    const overruns: string[] = [];
    const outcome = await run(rt, process.execPath, [transaction], {
      uninterruptible: true,
      onOverrun: (reason) => overruns.push(reason),
    });
    expect(outcome).toMatchObject({ code: 0, timedOut: false, cancelled: false });
    expect(emitted).toContain('finished');
    expect(overruns).toEqual(['timeout']);
    expect(emitted.some((line) => /Still running after/.test(line))).toBe(true);
    expect(groupKills).toEqual([]);
  });

  it('is not killed by Cancel, and runs to its own exit code', async () => {
    const groupKills = watchGroupKills();
    const controller = new AbortController();
    const overruns: string[] = [];
    const outcome = await runCommand({
      file: process.execPath,
      args: [transaction],
      timeoutMs: 20_000,
      signal: controller.signal,
      uninterruptible: true,
      onOverrun: (reason) => overruns.push(reason),
      onLine: (line) => {
        if (line === 'started') controller.abort();
      },
    });
    expect(outcome).toMatchObject({ code: 0, timedOut: false, cancelled: false });
    expect(outcome.lines).toContain('finished');
    expect(overruns).toEqual(['cancel']);
    expect(groupKills).toEqual([]);
  });

  it('is still abandoned when Cancel came before it was started', async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await runCommand({
      file: process.execPath,
      args: [transaction],
      timeoutMs: 20_000,
      signal: controller.signal,
      uninterruptible: true,
    });
    expect(outcome).toMatchObject({ cancelled: true, code: null });
  });

  it('holds the run open through Cancel, then stops the queue behind it', async () => {
    const groupKills = watchGroupKills();
    const snapshots: RunSnapshot[] = [];
    let finishedAt = -1;
    let phaseAtCancel: string | null = null;
    let cancel: () => void = () => undefined;

    batchResult = (_targets, rt) =>
      run(
        {
          ...rt,
          emitStream: (text, stream) => {
            rt.emitStream(text, stream);
            if (text === 'started') cancel();
            if (text === 'finished') finishedAt = snapshots.length;
          },
        },
        process.execPath,
        [transaction],
        { uninterruptible: true },
      ).then((outcome) => ({ ...outcome, viaPkexec: true }));

    const { session, log } = await ready((snapshot) => snapshots.push(snapshot));
    cancel = () => {
      session.cancelRun();
      phaseAtCancel = session.runSnapshot.phase;
    };
    const final = await session.startRun(ALL);
    session.dispose();

    expect(groupKills).toEqual([]);
    expect(phaseAtCancel).toBe('running');
    expect(log.some((line) => line.text === FINISHING_TRANSACTION)).toBe(true);
    // The transaction ran to its end, so its own result stands.
    for (const key of ['npm:-:a', 'npm:-:b', 'npm:-:c']) expect(statusOf(final, key)).toMatchObject({ status: 'success' });
    // Nothing behind it started.
    for (const key of ['pip:-:p1', 'pip:-:p2', 'cargo:-:x', 'cargo:-:y']) {
      expect(statusOf(final, key)).toMatchObject({ status: 'cancelled' });
    }
    expect(calls).toEqual(['many npm:-:a,npm:-:b,npm:-:c']);
    expect(final.phase).toBe('cancelled');
    // Reported cancelled only once the command had exited.
    const firstCancelled = snapshots.findIndex((snapshot) => snapshot.phase === 'cancelled');
    expect(finishedAt).toBeGreaterThanOrEqual(0);
    expect(firstCancelled).toBeGreaterThanOrEqual(finishedAt);
  });
});
