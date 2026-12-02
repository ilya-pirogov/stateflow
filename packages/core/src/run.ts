/**
 * A run from its start to its log entry. newRun opens it and tells the taps its signal; finish ends its entry and tells
 * the taps the step ended; finishEntry delivers an entry to the log handlers. Every path of a send starts and ends
 * here.
 *
 * Its words, defined at the top of index.ts: a run, a step, a plan, a tap, a declared transition and its work.
 */
import type { BackgroundRun } from "./background";
import { ResultCollector } from "./log-entry";
import { withGlobalLogHandlers } from "./logger";
import type { DispatchOptions, StateFlowMeta } from "./meta";
import type { OutcomeRecord } from "./outcomes";
import { type Result, ResultKind } from "./result";
import type { Signal } from "./signal";
import type { FlowSnapshot } from "./state";
import { type FlowTapStep, taps, tellTaps } from "./taps";
import type { Transition, WorkCall } from "./transition";
import type { StateChange } from "./tree";

/**
 * One run: where its steps go, and what its log entry records. There are three kinds:
 * - a send's, opened by newRun: a lock's send, a bare dispatch, a queued send at its turn, a background handler's
 *   answer. `abort` is false, `aborted` empty and `works` absent.
 * - an abort's, opened by newRun in abortTransition (abort.ts): `abort` is true. Once the abort is accepted,
 *   `aborted` holds the transitions it aborts and `works` their works.
 * - a transition's end's, opened by endRun (transition-end.ts): its own entry, `works` and `outcomes`; the rest, its
 *   list of background runs included, comes from the run of the dispatch that declared the transition.
 */
export type DispatchRun = {
  target: object;
  meta: StateFlowMeta;
  signal: Signal;
  /** Which of its entries are not written; see {@link DispatchOptions}. */
  mute: boolean | "ignored";
  /** The entry its steps write. */
  collector: ResultCollector;
  /** Whether it was sent as an abort of a pending transition, accepted or refused (see FlowTapStep.abort). The ends
   * of the transitions that dispatch declares keep it. */
  abort: boolean;
  /** The transitions it aborts once the abort is accepted (see answeredBy in abort.ts). The ends of the transitions
   * that dispatch declares keep them. Empty on any other run. */
  aborted: readonly Transition[];
  /** The works of the transition whose end, or whose drop by an accepted abort, this run's entry writes; absent on
   * any other run. finish tells the taps those still unsettled, and commitStep (step.ts) reads from it that an
   * accepted abort's step ends a transition. */
  works?: readonly WorkCall[];
  /** The changes the run's step committed, as the engine commits them; unset while nothing committed. */
  changes?: readonly StateChange[];
  /** The id of the lock whose send made the run, null for a bare dispatch; a queued send keeps the id it was queued
   * under. The background runs its steps start fold under that lock while it is held (see sendAnswer in
   * background.ts). */
  lockId: symbol | null;
  /** The background runs its steps started, which the done() of its result waits for (see awaitBackgroundRuns in
   * background.ts). The run of a transition's end shares its send's list (see endRun in transition-end.ts), so the
   * runs an end starts join it, even after the send returned. */
  backgroundRuns: BackgroundRun[];
  /** The records of the outcomes its steps' declared exit, update, enter and call handlers answered, in the order of
   * their calls, which the result of its entry reports (see finish). */
  outcomes: OutcomeRecord[];
};

/** A new dispatch of `signal` on `target` under the lock `lockId`, with its own entry. It aborts nothing until
 * abortTransition (abort.ts) sets what it aborts. */
export function newRun(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): DispatchRun {
  // Production never registers a tap, so a dispatch must not pay a call and a closure for one: each place that tells
  // the taps checks the set's size first.
  if (taps.size > 0) {
    tellTaps(meta, (tap) => tap.dispatched(target, signal));
  }
  return {
    target,
    meta,
    signal,
    mute: options.mute ?? false,
    collector: new ResultCollector(meta.name, signal),
    abort: false,
    aborted: [],
    lockId,
    backgroundRuns: [],
    outcomes: [],
  };
}

/**
 * Tags `result` with the run's signal and the records of the outcomes its declared handlers answered, and returns it.
 * Before that, it finishes the run's entry with it and `snapshot`, its final states, and tells the taps the step
 * ended (see FlowTap.ended). Every entry, a muted one too, ends here; a muted one is not written.
 */
export function finish(run: DispatchRun, snapshot: FlowSnapshot, result: Result): Result {
  const tagged = result.withSignal(run.signal).withOutcomes(run.outcomes);
  const mute = run.mute === true || (run.mute === "ignored" && tagged.kind === ResultKind.Ignored);
  if (!mute) {
    finishEntry(run.meta, run.collector, snapshot, tagged);
  }
  if (taps.size > 0) {
    const { entry } = run.collector;
    // The works of the transition this entry ends or drops have not settled since it wrote them: a work settles on a
    // later microtask (see startWork in transition-start.ts), and everything from there to here runs in one synchronous
    // call.
    const step: FlowTapStep = {
      signal: run.signal,
      abort: run.abort,
      result: tagged,
      transition: entry.transition,
      pending: run.meta.pending.length > 0,
      changes: run.changes ?? [],
      events: entry.events,
      unsettled: (run.works ?? []).filter((work) => work.result === null).map((work) => work.call),
    };
    tellTaps(run.meta, (tap) => tap.ended(run.target, step));
  }
  return tagged;
}

/**
 * Finishes `collector`'s entry with `result` and delivers it: buffered under a labeled lock, whose release flushes the
 * group, otherwise once the finish resolves.
 */
export function finishEntry(
  meta: StateFlowMeta,
  collector: ResultCollector,
  snapshot: FlowSnapshot,
  result: Result,
): void {
  const finished = collector.finish(snapshot, result);
  const group = meta.logGroup;
  if (group != null) {
    group.entries.push(finished);
  } else {
    finished
      .then((entry) => {
        withGlobalLogHandlers(meta.logHandlers).forEach((handler) => {
          handler(entry);
        });
      })
      // The dispatch has returned, so no caller can take an error here, and the log only observes. A state's
      // `.stringRepr()` that throws while the entry is finished drops the entry, as a labeled lock's release drops it
      // (see emitLogGroup in flow.ts). A log handler's throw skips the handlers after it. Neither reaches the page as
      // an unhandled rejection.
      .catch(() => {});
  }
}
