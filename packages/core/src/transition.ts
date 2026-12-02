/**
 * What a declared transition is and where it stands: the Transition record with the calls of its work, its Stage, and
 * the hand-off of its deadline to the wait of an accepted abort. transition-start.ts starts a transition and runs its
 * work. transition-end.ts ends it.
 *
 * Its words, defined at the top of index.ts: a run, a row, a declared transition, the failed state, the temp step,
 * work, the end step, the failed end, the deadline, pending, the queue, an accepted abort. noOutcome is in outcomes.ts.
 *
 * The life of a transition. Its temp step, its end step and its failed end are each a step of step.ts.
 * - startTransition (transition-start.ts) makes it and runs its temp step (runTempStep). The temp step's commit makes
 *   it pending.
 * - startWork (transition-start.ts) runs its work. A refusal of the work, the end of the whole work, or a work's
 *   deadline ends it (endWhenDecided, onDeadline, in transition-start.ts). After an end, the queue drains.
 * - endTransition (transition-end.ts) runs the end step (reachNext) or the failed end (failEnd).
 * - An accepted abort ends it in endAborted, and disposeFlow (flow.ts) in endPendingAtDispose, both in
 *   transition-end.ts. When an accepted abort commits the failed state: see completeAbort in abort.ts.
 */
import type { HandlerRef, HandlerSpec, noOutcome, Outcome } from "./outcomes";
import type { DeclaredAnswer } from "./reducers";
import type { Result } from "./result";
import type { DispatchRun } from "./run";
import type { HandlerCall } from "./tree";

/** A declared transition from its start to its end. Each transition a dispatch declares has its own work, timer and
 * signal. newTransition makes it, and startTransition starts it (transition-start.ts). */
export type Transition = {
  /** The dispatch that declared it. */
  run: DispatchRun;
  declared: DeclaredAnswer;
  /** Aborts the signal its work's handlers share, with a TransitionAborted: on an accepted abort, the timeout, a
   * failure, or disposeFlow. */
  controller: AbortController;
  /** The end of the wait of an accepted abort that waits for this work (see moveDeadlineToWait). Null until an abort
   * waits. A call after the wait ended does nothing: it resolves a settled promise. */
  endAbortWait: (() => void) | null;
  /** The transition handlers called as its work, in the order of the end's enter calls. */
  works: WorkCall[];
  /** Where it stands. newTransition sets it to declared, and only moveToStage changes it. */
  stage: Stage;
  startTime: number;
  /** Resolves with the end's outcome. The pending result of its dispatch waits on it, with those of the other
   * transitions the dispatch declared. */
  promise: Promise<Result>;
  /** Every end resolves through here. It stamps the outcome with the transition's span (startedAt when it started,
   * finishedAt at the end), then resolves `promise`. */
  resolve: (outcome: Result) => void;
};

/** A transition handler called as part of a transition's work (see startWork in transition-start.ts):
 * - `result`: the Result it settled to, null until it settles.
 * - `answered`: the outcome it answered, which its record reports, null while it has answered none.
 * - `timer`: the timer of its deadline, which calls onDeadline (transition-start.ts); null once it settled or its
 *   deadline passed, and at every end (see clearDeadlines). Each work has its own: a handler may declare its own
 *   bound, its timedOut. */
export type WorkCall = PlannedWork & {
  result: Result | null;
  answered: Outcome | typeof noOutcome | null;
  timer: unknown;
};

/**
 * A transition handler as the work calls it, on the node of `call`. The id of `ref` names it in the log; `spec`, its
 * declaration, gives the row that folds its answer. `invoke` calls it on the snapshot planned for the end, with the
 * transition's signal (see plannedEnd in transition-start.ts).
 */
export type PlannedWork = {
  call: HandlerCall;
  ref: HandlerRef;
  spec: HandlerSpec;
  invoke: () => unknown;
};

/**
 * Where a transition stands:
 * - declared: a row declared it, and its temp step has not committed. A refused temp step leaves it here.
 * - working: its work runs, or, with no work, its end is about to run inside the send. The temp step's commit moves it
 *   here (see commitStep in step.ts).
 * - abortWaits: an accepted abort waits for its work (see abortTransition in abort.ts).
 * - ended: its end ran (see endTransition in transition-end.ts), or disposeFlow ended it (see endPendingAtDispose
 *   in transition-end.ts).
 * - endedByAbort: an accepted abort ended it, and the abort's entry logs its works (see endAborted in
 *   transition-end.ts).
 *
 * Whether `meta.pending` holds it, which moveToStage keeps in step with the stage:
 * - pending: working, abortWaits.
 * - not pending: declared, ended, endedByAbort.
 */
type Stage = "declared" | "working" | "abortWaits" | "ended" | "endedByAbort";

/** Moves `t` to `stage`, and adds it to `meta.pending` or takes it out as the table at Stage says. */
export function moveToStage(t: Transition, stage: Stage): void {
  const { pending } = t.run.meta;
  if (stage === "working") {
    pending.push(t);
  } else if (stage === "ended" || stage === "endedByAbort") {
    pending.splice(pending.indexOf(t), 1);
  }
  t.stage = stage;
}

/**
 * Moves `t` to abortWaits, so from now on its works' deadlines end the returned wait instead of `t`. The wait ends
 * once each work settled or passed its deadline (see onDeadline and onWorkSettled in transition-start.ts): it lasts
 * no longer than the last deadline of a work that has not settled. abortTransition (abort.ts), its only caller, races
 * the wait against disposeFlow. The wait keeps the works' timers: the flow's timers
 * (FlowConfig.timers) cannot tell how much of a timeout is left.
 */
export function moveDeadlineToWait(t: Transition): Promise<void> {
  moveToStage(t, "abortWaits");
  return new Promise((resolve) => {
    t.endAbortWait = resolve;
  });
}

/** Clears the timer of each work of `t` that still runs one. Every end of `t` does. */
export function clearDeadlines(t: Transition): void {
  for (const work of t.works) {
    t.run.meta.timers.clearTimeout(work.timer);
    work.timer = null;
  }
}
