/**
 * A dispatch's run from its start to its log entry: newRun opens it and tells the taps its signal, finish ends its
 * entry and tells the taps the step ended, and finishEntry delivers an entry to the log handlers. Every path of a send
 * starts and ends here.
 */
import { withGlobalLogHandlers } from "./logger";
import type { DispatchOptions, DispatchRun, StateFlowMeta, Transition } from "./meta";
import { type Result, ResultCollector } from "./result";
import type { Signal } from "./signal";
import type { FlowSnapshot } from "./state";
import { type FlowTapStep, taps, tellTaps } from "./taps";

/** A new dispatch of `signal` on `target` under the lock `lockId`, with its own entry; `aborted` is set on an
 * abort's. */
export function newRun(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  aborted: readonly Transition[] | null,
  lockId: symbol | null,
): DispatchRun {
  // Production never registers a tap, so a dispatch must not pay a call and a closure for one: each place that tells
  // the taps checks the set's size first.
  taps.size > 0 && tellTaps(meta, (tap) => tap.dispatched(target, signal));
  return {
    target,
    meta,
    signal,
    mute: options.mute === true,
    collector: new ResultCollector(meta.name, signal),
    aborted,
    lockId,
    backgroundRuns: [],
    outcomes: [],
  };
}

/** Tags `result` with the run's signal and the records of the outcomes its declared handlers answered, finishes the
 * run's entry with it and `snapshot`, its final states, tells the taps the step ended (see FlowTap.ended), and returns
 * it. Every entry, a muted one too, ends here. */
export function finish(run: DispatchRun, snapshot: FlowSnapshot, result: Result): Result {
  const tagged = result.withSignal(run.signal).withOutcomes(run.outcomes);
  finishEntry(run.meta, run.collector, snapshot, tagged, run.mute);
  if (taps.size > 0) {
    const { entry } = run.collector;
    // The works of the transition this entry ends or drops have not settled since it wrote them: a work settles on a
    // later microtask (see startWork in transition.ts), and everything from there to here runs in one synchronous call.
    const step: FlowTapStep = {
      signal: run.signal,
      abort: run.aborted !== null,
      result: tagged,
      transition: entry.transition,
      pending: run.meta.pending.length > 0,
      changes: run.committed ?? [],
      events: entry.events,
      unsettled: (run.works ?? []).filter((work) => work.result === null).map((work) => work.call),
    };
    tellTaps(run.meta, (tap) => tap.ended(run.target, step));
  }
  return tagged;
}

/**
 * Finishes `collector`'s entry with `result` and delivers it: buffered under a labeled lock (its dispose
 * flushes the group), otherwise after the finish resolves. A muted dispatch writes none.
 */
export function finishEntry(
  meta: StateFlowMeta,
  collector: ResultCollector,
  snapshot: FlowSnapshot,
  result: Result,
  mute: boolean,
): void {
  if (mute) {
    return;
  }
  const finished = collector.finish(snapshot, result);
  const group = meta.logGroup;
  if (group != null) {
    group.pending.push(finished);
  } else {
    finished
      .then((entry) => {
        withGlobalLogHandlers(meta.logHandlers).forEach((handler) => {
          handler(entry);
        });
      })
      .catch(() => {});
  }
}
