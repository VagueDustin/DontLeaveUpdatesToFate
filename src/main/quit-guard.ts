/**
 * quit-guard.ts: the app does not exit while a root package transaction or an AUR batch is running.
 *
 * A dnf or pacman transaction run through pkexec is never signalled (see `runCommand`), but its stdout
 * and stderr are pipes whose only reader is this process. If the app exits, the root tool's next write
 * gets SIGPIPE, and pacman dies mid-transaction: a half-upgraded system. An AUR helper batch runs as
 * the user, but starts pkexec install steps of its own that write into the same pipes. So while such a
 * command is in flight (`holdsQuit` or `uninterruptible` in exec.ts), closing the window or quitting is
 * held, announced once, and carried out by itself when the command exits.
 *
 * A command that never exits (a password dialog left up, a wedged transaction) would otherwise hold
 * every quit for good. So asking again while a quit is held puts a question: keep waiting, or quit
 * anyway. Only one question is open at a time, and if the command exits while it is open, the app
 * quits as it would have and the answer is ignored.
 *
 * Any other time, including every run on Windows and macOS (which never start a command that holds the
 * quit), a quit goes ahead exactly as before.
 *
 * The decision is the pure `decideQuit`; `QuitGuard` adds the state (a quit is waiting, a question is
 * open, the user chose to quit anyway) and the wait. index.ts wires it to the window's `close` and the
 * app's `before-quit`, and supplies the dialog.
 */

/** What the log and the notice say when a quit is held. */
export const SYSTEM_UPDATE_FINISHING = 'A system update is still finishing. The app will close when it is done.';

/** The question asked when a quit is requested again while one is held. */
export const FORCE_QUIT_MESSAGE = 'A system update is still running.';
export const FORCE_QUIT_DETAIL = 'Quitting now can leave the system half updated. It is safer to wait.';
/** Its buttons, in order: the first is the default and the Escape choice. */
export const FORCE_QUIT_BUTTONS = ['Keep waiting', 'Quit anyway'] as const;
/** What the log says when the user quits anyway. */
export const QUIT_FORCED = 'Quit forced while a system update was still running.';

export interface QuitState {
  /** A command that holds the quit is running. */
  busy: boolean;
  /** A quit was deferred and will happen when that command exits. */
  waiting: boolean;
  /** The keep-waiting-or-quit-anyway question is open. */
  asking: boolean;
  /** The user chose to quit anyway. */
  forced: boolean;
}

/**
 * `proceed`: nothing holds the quit, or the user chose to quit anyway: quit now.
 * `defer`: the first request while busy; hold it, announce it, and quit when the command exits.
 * `ask`: a later request while waiting; hold it and ask whether to quit anyway.
 * `hold`: a request while that question is open; hold it and do nothing else.
 */
export type QuitDecision = 'proceed' | 'defer' | 'ask' | 'hold';

export function decideQuit(state: QuitState): QuitDecision {
  if (state.forced || !state.busy) return 'proceed';
  if (!state.waiting) return 'defer';
  return state.asking ? 'hold' : 'ask';
}

export interface QuitGuardDeps {
  /** True while a command holds the quit (`quitHeld` in exec.ts). */
  busy: () => boolean;
  /** Resolves once none does (`whenQuitUnheld`). */
  whenIdle: () => Promise<void>;
  /** Called once per held quit: log it, show it, and stop the queue behind the transaction. */
  announce: () => void;
  /** Ask keep waiting or quit anyway; true for quit anyway. A rejection counts as keep waiting. */
  confirmForce: () => Promise<boolean>;
  /** The user chose to quit anyway: log it and quit; the request it makes is let through. */
  forceQuit: () => void;
  /** Quit for real; the request it makes comes back through `request` and is let through. */
  quit: () => void;
}

export class QuitGuard {
  private waiting = false;
  private asking = false;
  private forced = false;

  constructor(private readonly deps: QuitGuardDeps) {}

  /** Call for every close or quit request. True when it may go ahead now; false when it is held. */
  request(): boolean {
    const decision = decideQuit({
      busy: this.deps.busy(),
      waiting: this.waiting,
      asking: this.asking,
      forced: this.forced,
    });
    if (decision === 'proceed') return true;
    if (decision === 'defer') {
      this.waiting = true;
      this.deps.announce();
      void this.deps.whenIdle().then(() => {
        this.waiting = false;
        this.deps.quit();
      });
    }
    if (decision === 'ask') this.ask();
    return false;
  }

  private ask(): void {
    this.asking = true;
    let confirmed: Promise<boolean>;
    try {
      confirmed = this.deps.confirmForce();
    } catch {
      confirmed = Promise.resolve(false);
    }
    void confirmed
      .catch(() => false)
      .then((quitAnyway) => {
        this.asking = false;
        // The command exited while the question was open: the app is already quitting.
        if (!quitAnyway || !this.waiting) return;
        this.forced = true;
        this.deps.forceQuit();
      });
  }
}
