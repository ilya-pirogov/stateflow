/**
 * The queue behind a pending declared transition: a send made meanwhile waits there (queueBehindTransition) and runs
 * once no transition is pending (drainQueue). flow.ts and background.ts queue; transition-start.ts and abort.ts drain
 * at an end.
 *
 * Its words, defined at the top of index.ts: a declared transition and its end, pending, the queue, an accepted
 * abort.
 */
import type { StateFlowMeta } from "./meta";
import { type Result, Verdict } from "./result";
import type { Signal } from "./signal";
import { deferred } from "./utils";

/** A send made while a transition was pending, by a lock holder or as a background handler's answer: its signal, the
 * dispatch that runs it at its turn, and the settle of its pending result. queueBehindTransition builds it. */
export type QueuedSend = {
  signal: Signal;
  dispatch: () => Result;
  settle: (outcome: Result | Promise<Result>) => void;
};

/** Queues `signal` behind the pending transitions: `dispatch` runs it after the last end, in order (see drainQueue);
 * `signal` names the pending result and the Error a throw of `dispatch` settles it with. */
export function queueBehindTransition(meta: StateFlowMeta, signal: Signal, dispatch: () => Result): Result {
  const { promise, resolve } = deferred<Result>();
  meta.queue.push({ signal, dispatch, settle: resolve });
  return Verdict.pending(promise).withSignal(signal);
}

/**
 * Runs the queued sends in order, once no transition is pending, until the queue is empty or one of them leaves
 * transitions pending, whose last end drains the rest. It is called at the end of a transition or of an accepted
 * abort, where no caller can catch a throw. So a send whose dispatch throws settles with the Error, and the loop goes
 * on.
 */
export function drainQueue(meta: StateFlowMeta): void {
  while (meta.pending.length === 0) {
    const queued = meta.queue.shift();
    if (queued == null) {
      return;
    }
    try {
      // done() is the result itself, or the end of a transition the send declared, and the folds of the background runs
      // its steps started.
      queued.settle(queued.dispatch().done());
    } catch (err) {
      queued.settle(Verdict.error(err).withSignal(queued.signal));
    }
  }
}
