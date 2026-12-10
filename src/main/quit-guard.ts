/**
 * quit-guard.ts: the app does not exit while a root package transaction is running.
 *
 * A dnf or pacman transaction run through pkexec is never signalled (see `runCommand`), but its stdout
 * and stderr are pipes whose only reader is this process. If the app exits, the root tool's next write
 * gets SIGPIPE, and pacman dies mid-transaction: a half-upgraded system. So while such a command is in
 * flight, closing the window or quitting is held, announced once, and carried out by itself when the
 * command exits. Any other time, including every run on Windows and macOS (which never start an
 * uninterruptible command), a quit goes ahead exactly as before.
 *
 * The decision is the pure `decideQuit`; `QuitGuard` adds the one piece of state (a quit is waiting)
 * and the wait. index.ts wires it to the window's `close` and the app's `before-quit`.
 */

/** What the log and the notice say when a quit is held. */
export const SYSTEM_UPDATE_FINISHING = 'A system update is still finishing. The app will close when it is done.';

/**
 * `proceed`: nothing uninterruptible is running, quit now.
 * `defer`: the first request during one; hold it, announce it, and quit when the command exits.
 * `hold`: a later request while already waiting; hold it and do nothing else.
 */
export type QuitDecision = 'proceed' | 'defer' | 'hold';

export function decideQuit(busy: boolean, waiting: boolean): QuitDecision {
  if (!busy) return 'proceed';
  return waiting ? 'hold' : 'defer';
}

export interface QuitGuardDeps {
  /** True while an uninterruptible command is running (`uninterruptibleRunning` in exec.ts). */
  busy: () => boolean;
  /** Resolves once none is (`whenUninterruptibleIdle`). */
  whenIdle: () => Promise<void>;
  /** Called once per held quit: log it, show it, and stop the queue behind the transaction. */
  announce: () => void;
  /** Quit for real; the request it makes comes back through `request` and is let through. */
  quit: () => void;
}

export class QuitGuard {
  private waiting = false;

  constructor(private readonly deps: QuitGuardDeps) {}

  /** Call for every close or quit request. True when it may go ahead now; false when it is held. */
  request(): boolean {
    const decision = decideQuit(this.deps.busy(), this.waiting);
    if (decision === 'proceed') return true;
    if (decision === 'defer') {
      this.waiting = true;
      this.deps.announce();
      void this.deps.whenIdle().then(() => {
        this.waiting = false;
        this.deps.quit();
      });
    }
    return false;
  }
}
