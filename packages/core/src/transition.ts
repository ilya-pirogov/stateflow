/**
 * The declared transition: its temp step, its work, its deadline and its end, each a step of step.ts. Also runPlan,
 * which runs a dispatch's plan as one step or as transitions. flow.ts, background.ts and abort.ts run their plans
 * through runPlan. An end drains the queue.
 *
 * The words it takes from other modules:
 * - a run (run.ts): one dispatch, from its reducers to its last commit, with the log entry it writes.
 * - a plan (plan.ts): what a dispatch's reducers decided, with its first step.
 * - a step (step.ts): the unit that commits. Its handlers run in rounds, and their outcomes fold into it.
 * - the failed step (step.ts, runFailedStep): the step that commits the failed states after a refusal.
 * - FAILURE (symbols.ts): the outcome a failed step folds first into each failed state with a row for it. Its data's
 *   kind says why the step failed (see failureOutcomes in step.ts).
 * - a face (tree.ts): a snapshot with one side of every answer put in. endFace (plan.ts) puts one declaring node at
 *   one of its states.
 * - the tempFace (plan.ts): the committed snapshot with every declaring node at its temp state and every other answer
 *   at its next state.
 * - a transitional variant (state.ts): one a node holds only as a temp state.
 * - an asynchronous variant (state.ts): one a node enters only as the next state of a declared transition.
 * - a row (rows.ts): a function of a variant's defineFlow block that answers a signal, a fact or an outcome.
 * - to fold (reducers.ts): to take an outcome with data into its node by its variant's row.
 * - noOutcome (outcomes.ts): what a stand-in answers to do nothing.
 * - a commit delegate (outcomes.ts, DelegatingOutcome.onCommit): a function an outcome carries, run once its step
 *   committed.
 * - the queue (queue.ts): the sends made while a transition is pending. They run once none is.
 * - the step guard (meta.ts, StateFlowMeta.inStep): set while a step runs, it refuses a dispatch to the target.
 *
 * The words of a declared transition, for a reducer of `audio` that answers
 * `StateResult.transition(audio.muted(a), audio.muting(a), audio.broken(a))`, where `muting` is transitional:
 * - declaring node: the node whose reducer answered with the transition, here `audio` (DeclaredAnswer in reducers.ts).
 * - temp state: `muting`. The node holds it while the work runs. The temp step, the dispatch's first step, commits it.
 * - work: the transition handlers of the asynchronous variants the end enters. They run at once and share one signal.
 * - next state: `muted`. The end step commits it once the work succeeded (see reachNext).
 * - failed state: `broken`. The failed end commits it when the work fails or outlasts its timeout (see failEnd).
 * - deadline: the moment the transition's timeoutMs runs out, counted from the start of its work.
 *
 * Two other steps commit a failed state. A step a handler refuses commits each answer's failed state, transition or
 * not (see failPath in step.ts). An accepted abort whose own step a handler refuses commits the aborted transition's
 * failed state only where that step would leave the node in its temp state (see failedStepFace in plan.ts). Two aborts
 * of `audio` while it is `muting`, each refused by an enter handler of the variant it answers:
 * - `broken` commits: the abort's row answers `audio.unmuted(a)`, with no failed state. Its failed step would keep
 *   `muting`, which commits only as a temp state.
 * - `broken` does not commit: the abort's row answers `StateResult.ok(audio.unmuted(a), audio.idle(a))`, whose failed
 *   state is `idle`. Its failed step commits `idle`.
 */
import { disposeCarried } from "./disposal";
import { declaredFor, transitionResult } from "./handlers";
import { ResultCollector } from "./log-entry";
import { prepareSnapshot } from "./meta";
import {
  checkedOutcome,
  type HandlerRef,
  isNoOutcome,
  type noOutcome,
  type Outcome,
  type OutcomeRecord,
} from "./outcomes";
import { endFace, findFaceBoxError, type Plan, prepareStep, type Step } from "./plan";
import { drainQueue } from "./queue";
import { type DeclaredAnswer, fold, type OutcomeWithData } from "./reducers";
import { HandlerResult, Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish } from "./run";
import type { FlowSnapshot } from "./state";
import {
  answerOutcomes,
  argsOf,
  callDeclared,
  failPath,
  type Refused,
  runFailedStep,
  runOk,
  runStep,
  stepRecords,
} from "./step";
import { VARIANT } from "./symbols";
import { taps, tellTaps } from "./taps";
import { type HandlerCall, pathName } from "./tree";
import { deferred, TransitionAborted } from "./utils";

/**
 * A transition handler as the work calls it, on the node of `call`. The id of `ref` names it in the log. `invoke`
 * calls it on the snapshot planned for the end, with the transition's signal (see plannedEnd).
 */
type PlannedWork = {
  call: HandlerCall;
  ref: HandlerRef;
  invoke: () => unknown;
};

/** A transition handler called as part of a transition's work (see startWork):
 * - `result`: the Result it settled to, null until it settles.
 * - `answered`: the outcome it answered, which its record reports, null while it has answered none. */
export type WorkCall = PlannedWork & { result: Result | null; answered: Outcome | typeof noOutcome | null };

/** A declared transition from its start to its end. Each transition a dispatch declares has its own work, timer and
 * signal. newTransition makes it, and startTransition starts it. */
export type Transition = {
  /** The dispatch that declared it. */
  run: DispatchRun;
  declared: DeclaredAnswer;
  /** Aborts the signal its work's handlers share, with a TransitionAborted: on an accepted abort, the timeout, a
   * failure, or disposeFlow. */
  controller: AbortController;
  /** The timer of the deadline. Every other end clears it. Set when the work starts. */
  timer: unknown;
  /** What the deadline does: it ends the transition (see onTimeout). An accepted abort points it at the abort's wait
   * instead (see moveDeadlineToWait). Set when the work starts. */
  onDeadline: () => void;
  /** The transition handlers called as its work, in the order of the end's enter calls. */
  works: WorkCall[];
  /** Settles when every work has settled. Set when the work starts. */
  settled: Promise<unknown>;
  /** Whether an accepted abort's entry has logged the works (see completeAbort in abort.ts). */
  worksLoggedByAbort: boolean;
  startTime: number;
  /** Resolves with the end's outcome. The pending result of its dispatch waits on it, with those of the other
   * transitions the dispatch declared. */
  promise: Promise<Result>;
  /** Every end resolves through here. It stamps the outcome with the transition's span (startedAt when it started,
   * finishedAt at the end), then resolves `promise`. */
  resolve: (outcome: Result) => void;
};

/**
 * Why a transition ends (see endTransition):
 * - succeeded: every work settled OK or Ignored.
 * - refused: a work refused or failed. `refusal` is its result.
 * - timeout: the deadline passed before every work settled.
 */
type EndCause = { kind: "succeeded" } | { kind: "refused"; refusal: Result } | { kind: "timeout" };

/**
 * Runs `plan`, what a dispatch's reducers decided on `committed`:
 * - a refusal or an Ignored: it is the run's result.
 * - no answer declared a transition: its first step runs (see runOk in step.ts).
 * - answers declared transitions: they start (see startTransition).
 */
export function runPlan(run: DispatchRun, committed: FlowSnapshot, plan: Result | Plan): Result {
  if (plan instanceof Result) {
    return finish(run, committed, plan);
  }
  return plan.reduction.declared.length > 0 ? startTransition(run, plan) : runOk(run, plan);
}

/**
 * Starts the transitions the answers of `plan` declared (see StateResult.transition), one per declaring answer:
 * - Their temp step commits the tempFace (see runTempStep). When a handler refuses it, the failed step runs instead and
 *   no transition starts.
 * - Then each transition with no work ends at once, inside this call, in the order of the declaring nodes, parents
 *   first.
 * - Then each other transition's work starts, on its end as planned from what committed last (see plannedEnd). So a
 *   work runs on a snapshot that holds the ends that ran inside this call.
 *
 * @returns A pending result whose done() resolves, once every transition ended, to the merge of their ends' outcomes.
 *   When no transition has work, that merge itself. When a handler refused the temp step, the failed step's result.
 */
function startTransition(run: DispatchRun, plan: Plan): Result {
  const transitions = plan.reduction.declared.map((declared) => newTransition(run, declared));
  // done() reports the records of the temp step, then those of every end, in the order of the transitions.
  // run.outcomes is read once the ends resolved: runTempStep below has written the temp step's records into it by then.
  const ends = Promise.all(transitions.map((t) => t.promise)).then((outcomes) =>
    mergeEnds(outcomes).withOutcomes([...run.outcomes, ...outcomes.flatMap((end) => end.outcomes)]),
  );
  const committed = runTempStep(run, plan, transitions, ends);
  if (committed instanceof Result) {
    return committed;
  }
  const endedInSend: Result[] = [];
  const working: Transition[] = [];
  for (const t of transitions) {
    if (plannedEnd(t).planned.length > 0) {
      working.push(t);
    } else {
      // No work: the end enters no asynchronous variant, or no transition handler of one runs. The end runs inside
      // this call. No handler got the signal, so a refused end has no signal to abort.
      endedInSend.push(endTransition(t, { kind: "succeeded" }).outcome);
    }
  }
  for (const t of working) {
    // Planned again: the ends that ran in the loop above changed the snapshot.
    const { to, planned } = plannedEnd(t);
    startWork(t, to, planned);
  }
  // The send reports the records of the steps it ran: the temp step's, then those of the ends that ran inside it.
  const records = [...run.outcomes, ...endedInSend.flatMap((end) => end.outcomes)];
  return (working.length === 0 ? mergeEnds(endedInSend) : Verdict.pending(ends).withSignal(run.signal)).withOutcomes(
    records,
  );
}

/**
 * The end of `t`, planned from what committed last: the step to the next state, which changes only the declaring node
 * (see endFace in plan.ts), and its work. The work is every transition handler of every asynchronous variant that the
 * step's enter calls enter, nested states included. They come in the order of the calls, and for each call in the
 * order its variant declares them. endTransition prepares the end again when it runs, since another transition's end
 * may commit first.
 */
function plannedEnd(t: Transition): { to: FlowSnapshot; planned: PlannedWork[] } {
  const { target, meta } = t.run;
  const now = prepareSnapshot(target, meta);
  const end = prepareStep(meta, now, endFace(now, t.declared, t.declared.next));
  const { signal } = t.controller;
  const planned = end.enter.flatMap((call): PlannedWork[] =>
    declaredFor(meta, call.instance[VARIANT], "transition", call.name).map((declared) => ({
      call,
      ref: declared.ref,
      invoke: () => callDeclared(declared, argsOf(declared.spec, call.instance, call, end.to), signal),
    })),
  );
  return { to: end.to, planned };
}

/**
 * The merge of the outcomes the ends of a dispatch's transitions gave (see Result.merge, which carries no records).
 * A single end's own Result comes back unchanged, so done() and the tap see the same object.
 */
function mergeEnds(outcomes: readonly Result[]): Result {
  return outcomes.reduce((merged, outcome) => merged.merge(outcome));
}

/** A transition of `declared`, in `run`, before anything of it ran. */
function newTransition(run: DispatchRun, declared: DeclaredAnswer): Transition {
  const { promise, resolve } = deferred<Result>();
  const startTime = Date.now();
  return {
    run,
    declared,
    controller: new AbortController(),
    timer: undefined,
    onDeadline: () => {},
    works: [],
    settled: Promise.resolve(),
    worksLoggedByAbort: false,
    startTime,
    promise,
    resolve: (outcome) => resolve(outcome.withTimestamps(startTime, Date.now())),
  };
}

/**
 * Runs the temp step of `transitions`: a full step with the dispatch's other answers, marked temp in the dispatch's
 * entry.
 * - The transitions are pending from its commit on (see afterCommit in step.ts).
 * - It finishes the entry before the work is planned. So the entry records the pending result `ends`, even when a
 *   transition has no work and its end runs inside the send, in an entry of its own.
 * - One that changes nothing makes no call and commits nothing new, as any step.
 * - When a handler refuses it, the failed step runs (see failPath in step.ts), and no transition starts. So no next
 *   state commits: the failed step takes over each next state's face as planned, with what the temp step carried.
 *
 * @returns What the step committed; or, when a handler refused it, the failed step's result.
 */
function runTempStep(
  run: DispatchRun,
  plan: Plan,
  transitions: readonly Transition[],
  ends: Promise<Result>,
): FlowSnapshot | Result {
  run.collector.setTransition("temp");
  let outcome: Result = Verdict.pending(ends);
  try {
    const stepped = runStep(run, plan.first, { kind: "temp", starting: transitions });
    if (stepped.to === null) {
      const nexts = transitions.map(({ declared }) => endFace(plan.first.to, declared, declared.next));
      outcome = failPath(run, plan, { ...stepped, planned: [...stepped.planned, ...nexts] });
      return outcome;
    }
    return stepped.to;
  } catch (err) {
    // A state's `.stringRepr()` that throws while the step logs its changes stops the step before its commit, so
    // before the transitions are pending. None starts, and the throw goes on to the caller.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
}

/**
 * Starts the work of `t`: calls each planned transition handler at once, with the transition's signal and the
 * arguments its builder makes from `endTo` (see argsOf in step.ts). `endTo` is the snapshot planned for the end, before
 * any fold (see plannedEnd).
 * - Their synchronous parts run inside the step guard, so none dispatches to or disposes its own target.
 * - Each result goes to onWorkSettled as it settles, unless the deadline ends the transition first (see onTimeout).
 * - The signal aborts at every end that commits none of the work's results, and only there.
 * - As the signal aborts, the DisposableBoxes of `endTo` and of the results settled by then are disposed, unless the
 *   committed states hold them. After a refused end step the failed end has disposed them already (see runFailedStep in
 *   step.ts). onWorkSettled disposes those of a result that settles later.
 */
function startWork(t: Transition, endTo: FlowSnapshot, planned: readonly PlannedWork[]): void {
  const { target, meta } = t.run;
  const { timeoutMs } = t.declared.transition;
  const signal = t.controller.signal;

  signal.addEventListener("abort", () =>
    disposeCarried(meta, [endTo], workResults(t.works), prepareSnapshot(target, meta)),
  );

  t.onDeadline = () => onTimeout(t);
  t.timer = meta.timers.setTimeout(() => t.onDeadline(), timeoutMs);
  const settled: Array<Promise<Result>> = [];
  meta.inStep = true;
  try {
    for (const plannedWork of planned) {
      const work: WorkCall = { ...plannedWork, result: null, answered: null };
      t.works.push(work);
      const name = work.ref.id;
      // The promised outcome becomes the HandlerResult the end takes, as in a step (see runMoment in step.ts).
      const result = transitionResult(
        work.invoke,
        (answered) => {
          // A stand-in's noOutcome is a work that went OK and names no outcome.
          if (isNoOutcome(answered)) {
            work.answered = answered;
            return HandlerResult.none();
          }
          work.answered = checkedOutcome(answered, name);
          return HandlerResult.of(work.answered);
        },
        name,
      );
      settled.push(
        result.then((r) => {
          work.result = r;
          onWorkSettled(t, work, r);
          return r;
        }),
      );
    }
  } finally {
    meta.inStep = false;
  }
  t.settled = Promise.all(settled);
}

/**
 * From now on the deadline of `t` ends the returned wait instead of `t` (see abortTransition in abort.ts). The wait
 * keeps the transition's timer: the flow's timers (FlowConfig.timers) cannot tell how much of a timeout is left.
 */
export function moveDeadlineToWait(t: Transition): Promise<void> {
  return new Promise((resolve) => {
    t.onDeadline = resolve;
  });
}

/**
 * Takes `result`, what `work` of `t` settled to. What becomes of the result depends on when it settles:
 * - After the signal aborted: it never commits, so its DisposableBoxes are disposed. The cases below still apply.
 * - After an accepted abort's entry logged the works: it is reported on the console, since no entry will show it.
 * - After `t` ended (the timeout, a failure, disposeFlow): it is dropped.
 * - While an accepted abort waits for the works: it is left for the abort's entry.
 * - While `t` is pending: a Rejected or an Error ends `t` at once, at its failed state, whatever its other works give.
 *   Once every work settled OK or Ignored, the end reaches the next state (see endTransition).
 *
 * The other transitions of the dispatch go on, each to its own end. After an end, drainQueue (queue.ts) runs. Then,
 * when the end commits none of the work's results, the signal aborts as failed.
 */
function onWorkSettled(t: Transition, work: WorkCall, result: Result): void {
  const { target, meta } = t.run;
  taps.size > 0 && tellTaps(meta, (tap) => tap.handled(target, "transition", work.call, result));

  const signalAborted = t.controller.signal.aborted;
  // Not a return: the guards below still say whether the result is reported.
  if (signalAborted) {
    disposeCarried(meta, [], workResults([work]), prepareSnapshot(target, meta));
  }
  if (t.worksLoggedByAbort) {
    console.error(
      `[SF/${meta.name}] transition handler ${work.ref.id} on ${work.call.name}: dropped after abort: ${String(result)}`,
    );
    return;
  }
  const ended = !meta.pending.includes(t);
  const abortWaits = meta.aborting?.transitions.includes(t) === true;
  if (ended || abortWaits) {
    return;
  }
  const workRefused = result.in(ResultKind.Rejected, ResultKind.Error);
  const allSettled = t.works.every((other) => other.result !== null);
  if (workRefused || allSettled) {
    meta.timers.clearTimeout(t.timer);
    // A tagged copy, so the refusal names its handler and its node; the handler's own result may be a shared constant.
    const cause: EndCause = workRefused
      ? {
          kind: "refused",
          refusal: result.copy().withHandlerName(work.ref.id).withStateUpdating(`transition ${work.call.name}`),
        }
      : { kind: "succeeded" };
    const { abortWith } = endTransition(t, cause);
    drainQueue(meta);
    if (abortWith !== null) {
      t.controller.abort(abortWith);
    }
  }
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
 * Ends `t` at its deadline: the failed end commits the failed state, with an Error whose error is a TransitionAborted
 * of kind timeout. Then drainQueue (queue.ts) runs, and the work's signal aborts with that same reason, so its
 * listeners find the failed end committed. Runs only while `t` is pending and no abort waits for it:
 * every other end clears the timer, and an accepted abort moves the deadline to its wait (see moveDeadlineToWait).
 */
function onTimeout(t: Transition): void {
  const { abortWith } = endTransition(t, { kind: "timeout" });
  drainQueue(t.run.meta);
  t.controller.abort(abortWith);
}

/**
 * Ends `t` for `cause`, in an entry of its own written by its own run (see endRun), marked final or failed:
 * - succeeded: the end step to the next state runs (see reachNext). When it does not commit, the failed end follows.
 * - refused or timeout: the failed end runs at once (see failEnd).
 * - The end is prepared from the snapshot committed last: another transition of the dispatch may have ended since `t`
 *   started.
 * - `t` is no longer pending from here on, and resolves with the outcome.
 * - It never throws, since after an asynchronous end no caller is on the stack (see the catch below).
 *
 * @returns The outcome, and `abortWith`: the TransitionAborted the work's signal aborts with once the end is done, of
 *   kind timeout or failed; null when the next state committed.
 */
function endTransition(t: Transition, cause: EndCause): { outcome: Result; abortWith: TransitionAborted | null } {
  // What the cause gives the end: the refusal the failed end takes, the reason the work's records carry, and the kind
  // of FAILURE's data when it is not the refusal's. All are null when the work succeeded.
  let refusal: Result | null = null;
  let reason: TransitionAborted | null = null;
  let failureKind: "timeout" | null = null;
  switch (cause.kind) {
    case "succeeded":
      break;
    case "refused":
      refusal = cause.refusal;
      reason = transitionFailed(cause.refusal);
      break;
    case "timeout": {
      const { node, next, transition } = t.declared;
      const late = `${pathName(node.path)} did not reach ${String(next[VARIANT])} within ${transition.timeoutMs} ms`;
      reason = new TransitionAborted("timeout", "SF035", late);
      refusal = Verdict.error(reason);
      failureKind = "timeout";
      break;
    }
  }
  const run = endRun(t, reason);
  const { target, meta } = run;
  meta.pending.splice(meta.pending.indexOf(t), 1);
  run.collector.setTransition("final");
  const unsettled = `unsettled at ${failureKind ?? "failure"}`;
  for (const work of t.works) {
    run.collector.logHandler(work.call.name, "transition", work.ref.id, work.result ?? unsettled);
  }
  let outcome: Result;
  // The signal aborts with `reason`, or as failed when the end step to the next state does not commit below.
  let abortWith = reason;
  try {
    const from = prepareSnapshot(target, meta);
    if (refusal !== null) {
      outcome = failEnd(run, t, from, refusedCarryingNothing(refusal), failureKind);
    } else {
      const notReached = reachNext(run, t, prepareStep(meta, from, endFace(from, t.declared, t.declared.next)));
      if (notReached === null) {
        outcome = Verdict.ok();
      } else {
        // The next state did not commit, so the work's results never will.
        abortWith = transitionFailed(notReached.refusal);
        outcome = failEnd(run, t, from, notReached, null);
      }
    }
  } catch (err) {
    // A state's `.stringRepr()` that throws while the failed end logs its changes stops its commit. So the declaring
    // node keeps the temp state the temp step committed, even when its variant is transitional.
    outcome = Verdict.error(err);
  }
  if (t.works.length > 0) {
    // A work settles after the send that started it returned.
    run.collector.markAsync(t.startTime);
  }
  const result = finish(run, prepareSnapshot(target, meta), outcome);
  t.resolve(result);
  return { outcome: result, abortWith };
}

/**
 * The run whose entry the end of `t` writes.
 * - Its own: the entry, the works, and the records of the transition handlers as the transition ends with `reason`
 *   (see workRecords). Nothing has committed in it yet.
 * - Shared with the dispatch's run: the target, the lock, whether it is an abort and what it aborts, and the list of
 *   background runs. So the runs this end starts join the done() of the send that declared the transition, even after
 *   that send returned (see awaitBackgroundRuns in background.ts).
 */
function endRun(t: Transition, reason: TransitionAborted | null): DispatchRun {
  const { target, meta, signal, mute, abort, aborted, lockId, backgroundRuns } = t.run;
  return {
    target,
    meta,
    signal,
    mute,
    abort,
    aborted,
    lockId,
    backgroundRuns,
    collector: new ResultCollector(meta.name, signal),
    works: t.works,
    outcomes: workRecords(t.works, reason),
  };
}

/**
 * Reaches the next state once the work of `t` succeeded, in the entry of `run`. `end` is the step to the next state.
 * - The outcomes with data the work answered fold into the target of `end`, in the order of the calls that returned
 *   them.
 * - The other states take them (see answerOutcomes in step.ts).
 * - The end step commits what that gives, so its handlers see the fold and the answers.
 * - When it commits, the commit delegates of the work's results run first, in the order of the works.
 *
 * @returns null when the next state committed. Otherwise what kept it from committing:
 *   - The fold's or an answer's failure, or a DisposableBox rule the end's snapshot breaks.
 *   - The end step's refusal. It hands the failed end what it carried (see runFailedStep in step.ts).
 *   - A throw from the end step, as an Error. The end step has disposed what it carried already.
 */
function reachNext(run: DispatchRun, t: Transition, end: Step): Refused | null {
  const outcomesWithData = workResults(t.works);
  // The end step stops at its first failure, as every step but a failed one does.
  const stopsAtFailure = true;
  // The end step commits no temp state, so it starts no transition.
  const noTransitionStarts: readonly DeclaredAnswer[] = [];
  const answered = answerOutcomes(
    run.meta,
    end.from,
    fold(end.to, outcomesWithData, stopsAtFailure),
    stopsAtFailure,
    noTransitionStarts,
  );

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
    const stepped = runStep(run, step, { kind: "end", delegates, outcomesWithData, planned: [end.to] });
    return stepped.to === null ? stepped : null;
  } catch (err) {
    // A state's `.stringRepr()` that throws while the end step logs its changes stops it before its commit, after its
    // handlers ran. The next state did not commit, as when a handler refuses.
    return refusedCarryingNothing(Verdict.error(err));
  }
}

/**
 * `refusal` as a refused end that hands the failed end nothing it carried. The work's signal aborts after such an end,
 * and its listener disposes what the end carried (see startWork).
 */
function refusedCarryingNothing(refusal: Result): Refused {
  return { refusal, outcomesWithData: [], planned: [] };
}

/**
 * The records of the transition handlers among `works`, in their order, as their transition ends with `reason`.
 * `reason` is the TransitionAborted their signal aborts with, null when it does not abort.
 * - A handler that answered gives its own outcome, as an enter handler does in a refused step. A refusal by another
 *   handler of the work leaves it so.
 * - A handler that has not answered gives a record of kind error carrying `reason`.
 * - A timeout or an abort ends the transition whatever its handlers answered, so then every handler gives that record.
 */
export function workRecords(works: readonly WorkCall[], reason: TransitionAborted | null): OutcomeRecord[] {
  const endsWhateverAnswered = reason !== null && reason.kind !== "failed";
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

/** The outcomes with data among the results `works` settled to, in their order, each with its work's call. */
function workResults(works: readonly WorkCall[]): OutcomeWithData[] {
  return works.flatMap(({ call, result }) =>
    result instanceof HandlerResult && result.named !== null
      ? [{ call, name: result.named.name, data: result.named.data }]
      : [],
  );
}

/**
 * The failed end of `t`, written to the entry of `run`, marked failed: the declaring node goes from `from`, what
 * committed last, to the failed state its reducer declared. So a transitional temp state never stays. The other
 * answers of the dispatch committed in the temp step and keep their next states. The failed end is a failed step after
 * `refused` (see runFailedStep in step.ts). `failureKind`, the kind of FAILURE's data, is timeout when the deadline
 * ended the transition, and null when the data takes the refusal's kind.
 */
function failEnd(
  run: DispatchRun,
  t: Transition,
  from: FlowSnapshot,
  refused: Refused,
  failureKind: "timeout" | null,
): Result {
  run.collector.setTransition("failed");
  const { declared } = t;
  return runFailedStep(
    run,
    prepareStep(run.meta, from, endFace(from, declared, declared.failed)),
    refused,
    failureKind,
  );
}
