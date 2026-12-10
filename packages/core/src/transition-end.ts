/**
 * How a declared transition ends. endTransition ends it once its work decided or its deadline passed: the end step
 * reaches the next state (reachNext), or the failed end commits the failed state (failEnd). endAborted ends it after
 * an accepted abort, and endPendingAtDispose when disposeFlow (flow.ts) tears its target down. Each end gives the
 * records of its work's handlers (workRecords).
 *
 * Its words, defined at the top of index.ts: a run, a step, the failed step, an answer, its next, temp and failed
 * states, a declaring node, fold, a commit delegate, to carry, to sweep, a transitional variant, a declared
 * transition, work, the end step, the failed end, the deadline, pending, an accepted abort. noOutcome is in
 * outcomes.ts.
 */
import { runFailedStep } from "./failed-step";
import { stepRecords } from "./handler-calls";
import { ResultCollector } from "./log-entry";
import { prepareSnapshot, type StateFlowMeta } from "./meta";
import { answerOutcomes } from "./outcome-answers";
import { type noOutcome, type Outcome, type OutcomeRecord, type Row, rowOf } from "./outcomes";
import { findFaceBoxError, prepareStep, type Step } from "./plan";
import { fold, type OkToFold } from "./reducers";
import { HandlerResult, type Result, Verdict } from "./result";
import { type DispatchRun, finish } from "./run";
import type { FlowSnapshot } from "./state";
import { type RefusedStep, runStep } from "./step";
import { VARIANT } from "./symbols";
import { clearDeadlines, moveToStage, type Transition, type WorkCall } from "./transition";
import { endFace, pathName } from "./tree";
import { StateFlowError, TransitionAborted } from "./utils";

/**
 * Why a transition ends (see endTransition):
 * - succeeded: every work settled OK or Ignored.
 * - refused: a work refused or failed. `refusal` is its result.
 * - timeout: a work's deadline, `ms` after the work started, passed before it settled (see onDeadline in
 *   transition-start.ts). `answered` is the engine's answer of that work's timedOut, as its refusal; null when the
 *   transition's timeoutMs ran out.
 */
export type EndCause =
  | { kind: "succeeded" }
  | { kind: "refused"; refusal: Result }
  | { kind: "timeout"; ms: number; answered: Result | null };

/**
 * Ends `t` for `cause`, in an entry of its own, marked final or failed. It never throws: a throw while the end step or
 * the failed end logs its changes (see logChanges in step.ts) is the outcome, as an Error (see reachNext and failEnd).
 * So `t` resolves whatever its end does.
 *
 * @returns The outcome, and `abortReason`: the reason the work's signal aborts with once the end is done. It is null
 *   when the next state committed, since the work's results committed with it.
 */
export function endTransition(
  t: Transition,
  cause: EndCause,
): { outcome: Result; abortReason: TransitionAborted | null } {
  const { target, meta } = t.run;

  // 1. Why it ends. A work's refusal or a deadline fails the transition: the failed end takes `refusal`, and the
  //    work's records carry `reason`.
  const timedOut = cause.kind === "timeout";
  // The failure's data takes the kind timeout at a deadline, and the refusal's kind otherwise (see failEnd).
  const failureKind = timedOut ? "timeout" : null;
  let failure: { refusal: Result; reason: TransitionAborted } | null = null;
  if (cause.kind === "refused") {
    failure = { refusal: cause.refusal, reason: transitionFailed(cause.refusal) };
  } else if (timedOut) {
    const { node, next } = t.declared;
    const late = `${pathName(node.path)} did not reach ${String(next[VARIANT])} within ${cause.ms} ms`;
    const reason = new TransitionAborted("timeout", "SF035", late);
    failure = { refusal: cause.answered ?? Verdict.error(reason), reason };
  }

  // 2. Its run (see endRun). From here on `t` is no longer pending, and no deadline of its works runs.
  // The transition's timeoutMs ends it whatever its handlers answered; a handler's timedOut is that handler's record.
  const endsWhateverAnswered = timedOut && cause.answered === null;
  const run = endRun(t, workRecords(t.works, failure?.reason ?? null, { endsWhateverAnswered }));
  moveToStage(t, "ended");
  clearDeadlines(t);
  run.collector.setTransition("final");
  const unsettled = `unsettled at ${failureKind ?? "failure"}`;
  for (const work of t.works) {
    run.collector.logHandler(work.call.name, "transition", work.ref.id, work.result ?? unsettled);
  }

  // 3. The end step, or the failed end, which also follows an end step that does not commit.
  // From the snapshot committed last: another transition of the dispatch may have ended since `t` started.
  const from = prepareSnapshot(target, meta);
  let outcome: Result;
  let abortReason: TransitionAborted | null;
  if (failure !== null) {
    outcome = failEnd(run, t, from, refusedCarryingNothing(failure.refusal), failureKind);
    abortReason = failure.reason;
  } else {
    const notReached = reachNext(run, t, prepareStep(meta, from, endFace(from, t.declared, t.declared.next)));
    if (notReached === null) {
      outcome = Verdict.ok();
      abortReason = null;
    } else {
      // The next state did not commit, so the work's results never will.
      outcome = failEnd(run, t, from, notReached, null);
      abortReason = transitionFailed(notReached.refusal);
    }
  }

  // 4. Resolve.
  if (t.works.length > 0) {
    // A work settles after the send that started it returned.
    run.collector.markAsync(t.startTime);
  }
  const result = finish(run, prepareSnapshot(target, meta), outcome);
  t.resolve(result);
  return { outcome: result, abortReason };
}

/**
 * The run whose entry the end of `t` writes.
 * - Its own: the entry, the works, and `records`, those of the transition handlers (see workRecords). Nothing has
 *   committed in it yet.
 * - From the dispatch's run: the target, the lock, whether it is an abort and what it aborts, and the list of
 *   background runs.
 */
function endRun(t: Transition, records: OutcomeRecord[]): DispatchRun {
  const { target, meta, signal, mute, abort, aborted, lockId, backgroundRuns } = t.run;
  return {
    target,
    meta,
    signal,
    mute,
    abort,
    aborted,
    lockId,
    // The send's own list, shared on purpose: the background runs this end starts join the done() of the send that
    // declared the transition, even after that send returned (see awaitBackgroundRuns in background.ts).
    backgroundRuns,
    collector: new ResultCollector(meta.name, signal),
    works: t.works,
    outcomes: records,
  };
}

/**
 * Reaches the next state once the work of `t` succeeded, in the entry of `run`. `end` is the step to the next state.
 * - The outcomes with data the work answered fold into the target of `end`, in the order of the calls that returned
 *   them.
 * - The other states take them (see answerOutcomes in outcome-answers.ts).
 * - The end step commits what that gives, so its handlers see the fold and the answers.
 * - When it commits, the commit delegates of the work's results run first, in the order of the works.
 *
 * @returns null when the next state committed. Otherwise what kept it from committing:
 *   - The fold's or an answer's failure, or a DisposableBox rule the end's snapshot breaks.
 *   - The end step's refusal. It hands the failed end what it carried (see runFailedStep in failed-step.ts).
 *   - A throw from the end step, as an Error. The end step has disposed what it carried already.
 */
function reachNext(run: DispatchRun, t: Transition, end: Step): RefusedStep | null {
  const outcomesWithData = workResults(t.works);
  // The end step stops at its first failure, as every step but a failed one does. It commits no temp state, so it
  // declares no transition. answerOutcomes commits nothing: it composes the other states' answers into the fold.
  const answered = answerOutcomes(run.meta, end.from, fold(end.to, outcomesWithData, { stopsAtFailure: true }), {
    stopsAtFailure: true,
    declared: [],
  });

  // The plan saw the next state only as planned on the temp state. What the temp step folded or answered may leave
  // the next state holding a box the temp state's commit disposed, or one box twice. So the check runs even when
  // nothing folds here.
  const failure = answered.failure ?? findFaceBoxError(answered.snapshot, "at the end of the transition");
  if (failure !== null) {
    return refusedCarryingNothing(failure);
  }
  // A fold changes no variant and no nested state. So this step makes the calls `end` prepared, on the folded
  // instances, and those of the nodes the other states' answers change.
  const step = prepareStep(run.meta, end.from, answered.snapshot);

  // Every work settled OK or Ignored, so its result is the HandlerResult its handler returned (see transitionResult).
  const delegates = t.works.flatMap(({ call, ref, result }) =>
    (result as HandlerResult).delegates.map((delegate) => ({ call, name: ref.id, delegate })),
  );
  try {
    const stepped = runStep(run, step, {
      kind: "end",
      delegates,
      outcomesToSweep: outcomesWithData,
      snapshotsToSweep: [end.to],
    });
    return stepped.to === null ? stepped : null;
  } catch (err) {
    // A `.stringRepr()` that threw as the end step logged: a refusal, so the failed end follows.
    return refusedCarryingNothing(Verdict.error(err));
  }
}

/**
 * The failed end of `t`, written to the entry of `run`, marked failed: the declaring node goes from `from`, what
 * committed last, to the failed state its reducer declared. So a transitional temp state never stays. The other
 * answers of the dispatch committed in the temp step and keep their next states. The failed end is a failed step after
 * `refusedStep` (see runFailedStep in failed-step.ts). `failureKind`, the kind of the failure's data, is timeout when
 * the deadline ended the transition, and null when the data takes the refusal's kind. A throw while it logs its
 * changes is its outcome, as an Error.
 */
function failEnd(
  run: DispatchRun,
  t: Transition,
  from: FlowSnapshot,
  refusedStep: RefusedStep,
  failureKind: "timeout" | null,
): Result {
  run.collector.setTransition("failed");
  const { declared } = t;
  try {
    // runFailedStep commits the declaring node's failed state, with the failure folded in by its `failure` row
    // (failureOutcomes in failed-step.ts).
    return runFailedStep(
      run,
      prepareStep(run.meta, from, endFace(from, declared, declared.failed)),
      refusedStep,
      failureKind,
    );
  } catch (err) {
    // A `.stringRepr()` that threw as the failed end logged: an Error. The node keeps its temp state, even one of a
    // transitional variant.
    return Verdict.error(err);
  }
}

/**
 * `refusal` as a refused end that hands the failed end nothing it carried. The work's signal aborts after such an end,
 * and its listener disposes what the end carried (see startWork in transition-start.ts).
 */
function refusedCarryingNothing(refusal: Result): RefusedStep {
  return { refusal, outcomesToSweep: [], snapshotsToSweep: [] };
}

/** The reason the work's signal aborts with when `refusal` keeps the work's results from committing. */
function transitionFailed(refusal: Result): TransitionAborted {
  return new TransitionAborted(
    "failed",
    "SF034",
    `failed: ${refusal.message ?? refusal.error?.message ?? String(refusal)}`,
  );
}

/**
 * The records of the transition handlers among `works`, in their order, as their transition ends with `reason`.
 * `reason` is the TransitionAborted their signal aborts with, null when it does not abort.
 * - A handler that answered gives its own outcome, as an enter handler does in a refused step. A refusal by another
 *   handler of the work leaves it so.
 * - A handler that has not answered gives a record of kind error carrying `reason`.
 * - With `endsWhateverAnswered`, every handler gives that record: a timeout, an abort or disposeFlow ends the
 *   transition whatever its handlers answered.
 */
function workRecords(
  works: readonly WorkCall[],
  reason: TransitionAborted | null,
  { endsWhateverAnswered }: { endsWhateverAnswered: boolean },
): OutcomeRecord[] {
  return works.flatMap(({ call, ref, result, answered }) =>
    // `answered` is null only for a work that has not answered, which gets an Error. stepRecords does not read
    // `answered` for an Error.
    stepRecords(
      ref,
      call,
      answered as Outcome | typeof noOutcome,
      result === null || endsWhateverAnswered ? Verdict.error(reason) : result,
    ),
  );
}

/** The outcomes with data among the results `works` settled to, in their order, each with its work's call and its
 * declaration's row. */
export function workResults(works: readonly WorkCall[]): OkToFold[] {
  return works.flatMap(({ call, ref, spec, result }) => {
    if (!(result instanceof HandlerResult) || result.named === null) {
      return [];
    }
    const { name, data } = result.named;
    // An ok outcome with data of a transition handler carries its row: defineFlow's type requires it.
    return [{ call, handler: ref.id, name, data, row: rowOf(spec.outcomes[name]) as Row }];
  });
}

/**
 * Ends `t`, which the accepted abort of `abortRun` aborted with `reason`, once the abort's wait ended (see
 * completeAbort in abort.ts):
 * - `t` is no longer pending, and resolves Rejected "aborted by <signal>". Its handlers' records carry `reason` (see
 *   workRecords).
 * - The abort's entry lists every work of `t` as dropped.
 * - A result that settles later goes to the console (see onWorkSettled in transition-start.ts).
 * The abort aborted the signal before its wait, and each work's timer had fired or been cleared before the wait ended
 * (see moveDeadlineToWait in transition.ts).
 */
export function endAborted(t: Transition, abortRun: DispatchRun, reason: TransitionAborted): void {
  const { signal, collector } = abortRun;
  moveToStage(t, "endedByAbort");
  t.resolve(
    Verdict.rejected("SF040", `aborted by ${signal[Symbol.toStringTag]}`)
      .withSignal(t.run.signal)
      .withOutcomes(workRecords(t.works, reason, { endsWhateverAnswered: true })),
  );
  for (const work of t.works) {
    collector.logHandler(
      work.call.name,
      "transition",
      work.ref.id,
      `dropped after abort: ${work.result ?? "unsettled"}`,
    );
  }
}

/**
 * Ends every pending transition of `meta` as disposeFlow (flow.ts) tears its target down with `reason`, a
 * TransitionAborted of kind disposed. No step runs. Each resolves to an Error (SF044), and its handlers' records carry
 * `reason` (see workRecords).
 *
 * @returns The transitions it ended, whose signals disposeFlow aborts once the teardown is done.
 */
export function endPendingAtDispose(meta: StateFlowMeta, reason: TransitionAborted): Transition[] {
  const ended = [...meta.pending];
  // All leave the list before the first timer is cleared: the flow's timers (FlowConfig.timers) are the application's
  // code, and a send they make must find no transition pending.
  for (const t of ended) {
    moveToStage(t, "ended");
  }
  for (const t of ended) {
    clearDeadlines(t);
    const { node, next } = t.declared;
    t.resolve(
      Verdict.error(
        new StateFlowError(
          "SF044",
          `flow disposed during the transition of ${pathName(node.path)} to ${String(next[VARIANT])}`,
        ),
      ).withOutcomes(workRecords(t.works, reason, { endsWhateverAnswered: true })),
    );
  }
  return ended;
}
