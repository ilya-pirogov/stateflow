/**
 * The declared transition: its temp step, its work, its timeout and its end, which reaches next or the failed end, each
 * a step of step.ts; and runPlan, which runs a dispatch's plan as a step or as transitions. flow.ts, background.ts and
 * abort.ts run their plans through runPlan; an end drains the queue.
 *
 * The words of a declared transition, for a reducer of `audio` that answers
 * `StateResult.transition(audio.muted(a), audio.muting(a), audio.broken(a))`:
 * - declaring node: the node whose reducer answered with the transition, here `audio` (DeclaredAnswer in reducers.ts).
 * - temp: `muting`, the instance the declaring node holds while the work runs; the dispatch's first step, the temp
 *   step, commits it (see runTempStep).
 * - next: `muted`, which the end commits once the work succeeded (see reachNext).
 * - failed: `broken`, which the failed end commits when the work fails or times out (see failEnd). An accepted abort
 *   commits it only where its own answers would leave the node in its temp (see failedStepFace in plan.ts), and a step
 *   a handler refuses commits each answer's failed, transition or not (see failPath in step.ts).
 */
import { madeDisposableBoxes } from "./box";
import { disposeCarried } from "./disposal";
import { declaredFor, transitionResult } from "./handlers";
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
import { HandlerResult, Result, ResultCollector, ResultKind, Verdict } from "./result";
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
 * A transition handler as its transition's work calls it, on the node of `call`: its ref, whose id names it in the log,
 * and `invoke`, which calls it on the snapshot planned for the end, with the transition's signal (see plannedEnd).
 */
type PlannedWork = {
  call: HandlerCall;
  ref: HandlerRef;
  invoke: () => unknown;
};

/** A transition handler called as a transition's work (see startWork), the Result it settled to, null until it
 * settles, and the outcome it answered, which its record reports, null while it has answered none. */
export type WorkCall = PlannedWork & { result: Result | null; answered: Outcome | typeof noOutcome | null };

/** A declared transition from its start to its end (see newTransition and startTransition). Each transition a dispatch
 * declares has its own: its work, its timer and its signal belong to it alone. */
export type Transition = {
  /** The dispatch that declared it. */
  run: DispatchRun;
  declared: DeclaredAnswer;
  /** Aborts the signal its work's handlers share, with a TransitionAborted: on an accepted abort, the timeout, a
   * failure, or disposeFlow. */
  controller: AbortController;
  /** Fires at the deadline and calls `onDeadline`; every other end clears it. Set when the work starts. */
  timer: unknown;
  /** What the timer calls: the timeout's end (see onTimeout). An accepted abort replaces it with the end of its wait
   * for the work (see abortTransition in abort.ts), so the timer then ends that wait instead of the transition. Set
   * when the work starts. */
  onDeadline: () => void;
  /** The transition handlers called as its work, in the order of the end's enter calls. */
  works: WorkCall[];
  /** Settles when every work has settled. Set when the work starts. */
  settled: Promise<unknown>;
  /** Set once an accepted abort's entry logged the works: a work that settles after that is reported on the
   * console, since no entry will show it. */
  dropped: boolean;
  startTime: number;
  /** Resolves with the outcome; the pending result of its dispatch waits on it, with those of the other transitions
   * that dispatch declared. */
  promise: Promise<Result>;
  /** Every end resolves through here, which stamps the outcome with the transition's span (startedAt when it
   * started, finishedAt the end) before it resolves `promise`. */
  resolve: (outcome: Result) => void;
};

/** Runs `plan`, what a dispatch's reducers decided on `committed`: its refusal or Ignored as the run's result; its
 * first step when no answer declared a transition (see runOk in step.ts); or its transitions (see startTransition). */
export function runPlan(run: DispatchRun, committed: FlowSnapshot, plan: Result | Plan): Result {
  if (plan instanceof Result) {
    return finish(run, committed, plan);
  }
  return plan.reduction.declared.length > 0 ? startTransition(run, plan) : runOk(run, plan);
}

/**
 * Starts the transitions the answers of `plan` declared (see StateResult.transition), one per declaring answer. Their
 * first step is one, which commits the tempFace (see plan.ts): temp at each declaring node and every other answer's
 * next (see {@link runTempStep}). Then, in pre-order, each transition without work ends at once, inside this call;
 * and then each other one's work starts (see {@link startWork}), on its end as planned from what committed last (see
 * {@link plannedEnd}), so the snapshot a work runs on holds the ends that ran inside this call.
 *
 * @returns A pending result whose done() resolves, once every transition ended, to the merge of their ends' outcomes;
 *   that merge itself when none has work, as every end then runs inside this call; or the failed path's result when a
 *   handler refused the temp step, which starts no transition.
 */
function startTransition(run: DispatchRun, plan: Plan): Result {
  const transitions = plan.reduction.declared.map((declared) => newTransition(run, declared));
  // done() reports the records of the temp step, then those of every end, in the order of the transitions:
  // run.outcomes is read once the ends resolved, when runTempStep below has written the temp step's records into it.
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
      // No work: the end enters no asynchronous variant, or no transition handler of one runs. The end runs inside this
      // call; no handler got the signal, so a refused end has no signal to abort.
      endedInSend.push(endTransition(t, null).outcome);
    }
  }
  for (const t of working) {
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
 * The end of `t` planned from what committed last, the step to next, which changes only its declaring node (see
 * {@link endFace}): its target, and its work, every transition handler of every asynchronous variant its enter calls
 * enter, nested states included: for each call, its variant's ones in the order it declares them. The end that commits
 * is prepared again when it runs (see {@link endTransition}), since another transition's end may commit first.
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
 * The outcome of a dispatch whose transitions ended in `outcomes`: their merge (see Result.merge, which carries no
 * records). A single end's own Result comes back unchanged, so done() and the tap see the same object.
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
    dropped: false,
    startTime,
    promise,
    resolve: (outcome) => resolve(outcome.withTimestamps(startTime, Date.now())),
  };
}

/**
 * Runs the temp step of the dispatch of `transitions`, a full step with the dispatch's other answers, written to the
 * dispatch's entry, marked temp; one that changes nothing makes no call and commits nothing new, as any step. The
 * transitions are pending from the commit on (see afterCommit in step.ts). The entry is finished before the work is
 * planned, so it records the pending result, `ends`, even when a transition turns out to have no work and its end, in
 * an entry of its own, runs inside the send. A refused temp step follows ok's rules: the failed path runs (see
 * {@link failPath}) and no transition starts, so no next commits: the failed step takes over each next's face as
 * planned with what the temp step carried.
 *
 * @returns What the step committed; or, when a handler refused it, the failed path's result.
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
    // A string form that throws while the step's changes are logged stops it before its commit, so before the
    // transitions are pending: none starts, and the throw goes on to the caller.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
}

/**
 * Starts the work of `t`: each planned transition handler, called on `endTo`, the snapshot planned for the end when the
 * work starts (see {@link plannedEnd}), before any fold, with the arguments its builder makes there (see argsOf in
 * step.ts) and the transition's signal, all at once. Their synchronous parts run inside the step guard, so none
 * dispatches to or disposes its own target. Each work's result goes to {@link onWorkSettled} as it settles, unless the
 * timer ends the transition first (see {@link onTimeout}). The signal aborts at every end that commits none of the
 * work's results, and only there: as it aborts, the DisposableBoxes of `endTo` and of the results settled by then are
 * disposed, unless the committed states hold them or the failed end after a refused end step disposed them already (see
 * {@link runFailedStep}), and onWorkSettled disposes those of a result that settles later.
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
 * Takes `result`, what `work` of `t` settled to. While `t` is pending, the first Rejected or Error ends it at once in
 * its failed, whatever its other works give; once every work of it has settled OK or Ignored, its end reaches next
 * (see {@link endTransition}). The other transitions of its dispatch go on, each to its own end. When the work's
 * result will not commit (a work refused, or the end step did not commit: refused, a fold or another state's answer
 * failed, or a string form threw while it was logged), failed commits, the queue drains once no transition is pending,
 * and then the work's signal aborts as failed, as on a timeout.
 * A result that settles once the signal aborted never commits, so its DisposableBoxes are disposed (see startWork).
 * A result after `t` ended (the timeout, a failure, disposeFlow) is dropped; one while an accepted abort waits is
 * left for the abort's entry; one after that entry is reported on the console, since no entry will show it.
 */
function onWorkSettled(t: Transition, work: WorkCall, result: Result): void {
  const { target, meta } = t.run;
  taps.size > 0 && tellTaps(meta, (tap) => tap.handled(target, "transition", work.call, result));

  // Settled once the work's signal aborted, the result never commits.
  if (t.controller.signal.aborted) {
    disposeCarried(meta, [], workResults([work]), prepareSnapshot(target, meta));
  }

  // After an accepted abort's entry logged the works, no entry will show this result.
  if (t.dropped) {
    console.error(
      `[SF/${meta.name}] transition handler ${work.ref.id} on ${work.call.name}: dropped after abort: ${String(result)}`,
    );
    return;
  }
  // After `t` ended (the timeout, a failure, disposeFlow), or while an accepted abort waits, whose entry takes it.
  if (!meta.pending.includes(t) || meta.aborting?.transitions.includes(t)) {
    return;
  }
  // The first refusal ends `t` at once, whatever its other works give; otherwise its end waits for the last work.
  const refused = result.in(ResultKind.Rejected, ResultKind.Error);
  if (refused || t.works.every((other) => other.result !== null)) {
    meta.timers.clearTimeout(t.timer);
    // A tagged copy, so the refusal names its handler and its node; the handler's own result may be a shared constant.
    const cause = refused
      ? result.copy().withHandlerName(work.ref.id).withStateUpdating(`transition ${work.call.name}`)
      : null;
    const { abortWith } = endTransition(t, cause);
    drainQueue(meta);
    if (abortWith !== null) {
      t.controller.abort(abortWith);
    }
  }
}

/** The reason the work's signal aborts with when `refusal` keeps the work's result from committing. */
function transitionFailed(refusal: Result): TransitionAborted {
  return new TransitionAborted(
    "failed",
    "SF034",
    `failed: ${refusal.message ?? refusal.error?.message ?? String(refusal)}`,
  );
}

/**
 * Ends `t` when its work outlasts its timeout: the node goes to its failed with an Error whose error is a
 * TransitionAborted of kind timeout, the queue drains once no transition is pending, and then the work's signal aborts
 * with that same reason, so its listeners find the failed end committed. Every other end clears the timer, and an
 * accepted abort replaces `onDeadline` for its wait (see abortTransition in abort.ts), so this runs only while `t` is
 * pending and not aborting.
 */
function onTimeout(t: Transition): void {
  const { abortWith } = endTransition(t, "timeout");
  drainQueue(t.run.meta);
  t.controller.abort(abortWith);
}

/**
 * Ends `t` in an entry of its own, marked final or failed, written by its own run (see {@link endRun}). `cause` says
 * why it ends: null when its whole work succeeded, so the end reaches next (see {@link reachNext}); a work's refusal,
 * which ends it before the others settled; or its timeout. A cause, or a refusal on the way to next, takes the node to
 * its failed (see {@link failEnd}). The end is prepared now, from the snapshot committed last: another transition of
 * the dispatch may have ended since `t` started. `t` is pending no more from here on, and is resolved with the outcome.
 * It never throws, since after an asynchronous end no caller is on the stack (see the catch below).
 *
 * @returns The outcome; and `abortWith`, the TransitionAborted the work's signal aborts with once the end is done, of
 *   kind timeout or failed, null when next committed.
 */
function endTransition(
  t: Transition,
  cause: Result | "timeout" | null,
): { outcome: Result; abortWith: TransitionAborted | null } {
  // What a cause makes of the end: the failed end's refusal, the reason the work's records carry and its signal aborts
  // with, and the kind of the FAILURE data, timeout for the timeout and taken from the refusal otherwise.
  let refusal: Result | null = null;
  let reason: TransitionAborted | null = null;
  let failureKind: "timeout" | null = null;
  if (cause === "timeout") {
    const { node, next, transition } = t.declared;
    reason = new TransitionAborted(
      "timeout",
      "SF035",
      `${pathName(node.path)} did not reach ${String(next[VARIANT])} within ${transition.timeoutMs} ms`,
    );
    refusal = Verdict.error(reason);
    failureKind = "timeout";
  } else if (cause !== null) {
    refusal = cause;
    reason = transitionFailed(cause);
  }
  const run = endRun(t, reason);
  const { target, meta } = run;
  meta.pending.splice(meta.pending.indexOf(t), 1);
  run.collector.setTransition("final");
  for (const work of t.works) {
    run.collector.logHandler(
      work.call.name,
      "transition",
      work.ref.id,
      work.result ?? `unsettled at ${failureKind ?? "failure"}`,
    );
  }
  let outcome: Result;
  let refused: Refused | null = null;
  try {
    const from = prepareSnapshot(target, meta);
    if (refusal !== null) {
      // No end step ran, so the failed end takes nothing over: the work's signal aborts on that (see startWork).
      outcome = failEnd(run, t, from, { refusal, outcomesWithData: [], planned: [] }, failureKind);
    } else {
      refused = reachNext(run, t, prepareStep(meta, from, endFace(from, t.declared, t.declared.next)));
      outcome = refused === null ? Verdict.ok() : failEnd(run, t, from, refused, null);
    }
  } catch (err) {
    // A string form that throws while the failed end's changes are logged stops its commit, so the declaring node
    // keeps temp as the temp step committed it, even when its variant is transitional.
    outcome = Verdict.error(err);
  }
  if (t.works.length > 0) {
    // A work settles after the send that started it returned.
    run.collector.markAsync(t.startTime);
  }
  const result = finish(run, prepareSnapshot(target, meta), outcome);
  t.resolve(result);
  return { outcome: result, abortWith: reason ?? (refused === null ? null : transitionFailed(refused.refusal)) };
}

/**
 * The run whose entry `t`'s end writes. Its own: the entry, the works, and the records of its declared transition
 * handlers as the transition ends with `reason`, the TransitionAborted its work's signal aborts with, null when it does
 * not abort (see {@link workRecords}); nothing committed yet. Shared with the dispatch's run: where it goes, its lock,
 * the transitions it aborts, and its background runs, so the runs this end starts join the done() of the send that
 * declared the transition, even after that send returned (see awaitBackgroundRuns in background.ts).
 */
function endRun(t: Transition, reason: TransitionAborted | null): DispatchRun {
  const { target, meta, signal, mute, aborted, lockId, backgroundRuns } = t.run;
  return {
    target,
    meta,
    signal,
    mute,
    aborted,
    lockId,
    backgroundRuns,
    collector: new ResultCollector(meta.name, signal),
    works: t.works,
    outcomes: workRecords(t.works, reason),
  };
}

/**
 * Reaches next once the work of `t` succeeded, in `run`'s entry: the outcomes with data the work answered fold into the
 * target of `end`, the step to next, in the order of the calls that returned them, the other states take them (see
 * {@link answerOutcomes}), and the end step commits what that gives, so its handlers see the fold and the answers. The
 * commit delegates the work's results carry run first when it commits, in the order of the works. Returns null when
 * next committed; otherwise what kept it from committing: the fold's or an answer's failure, a DisposableBox rule the
 * snapshot the end prepared breaks, the end step's refusal, or a throw from the end step as an Error. Only the refused
 * end step hands over what it carried, the work's results and next's face as planned among it, to the failed end (see
 * {@link runFailedStep}): after a failed fold or answer, or a broken box rule, those are disposed as the work's signal
 * aborts (see {@link startWork}), and an end step that threw disposed what it carried already.
 */
function reachNext(run: DispatchRun, t: Transition, end: Step): Refused | null {
  const outcomesWithData = workResults(t.works);
  // The end step stops at its first failure, as every step but a failed one does.
  const stopsAtFailure = true;
  const answered = answerOutcomes(
    run.meta,
    end.from,
    fold(end.to, outcomesWithData, stopsAtFailure),
    stopsAtFailure,
    [],
  );

  // The end puts next on the temp as it committed, which the plan saw only as planned: what the temp step folded or
  // answered may leave next holding a box the temp's commit disposed, or one box twice, also when nothing folds here.
  const failure =
    answered.failure ??
    (madeDisposableBoxes === 0 ? null : findFaceBoxError(answered.snapshot, "at the end of the transition"));
  if (failure !== null) {
    return { refusal: failure, outcomesWithData: [], planned: [] };
  }
  // A fold changes no variant and no nested state, so this step makes the calls `end` prepared, on the folded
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
    // A string form that throws while the end step's changes are logged stops it before its commit, after its
    // handlers ran: next did not commit, as when a handler refuses.
    return { refusal: Verdict.error(err), outcomesWithData: [], planned: [] };
  }
}

/**
 * The records of the transition handlers among `works`, in their order, as their transition ends with `reason`, the
 * TransitionAborted their signal aborts with, null when it does not abort. A handler that answered gives its own
 * outcome, as an enter handler does in a refused step, so a refusal by another handler leaves it so; one that has not
 * answered gives a record of kind error carrying `reason`. A timeout or an abort ends the transition whatever its
 * handlers answered, so then every one gives that record.
 */
export function workRecords(works: readonly WorkCall[], reason: TransitionAborted | null): OutcomeRecord[] {
  const endsWhateverAnswered = reason !== null && reason.kind !== "failed";
  return works.flatMap(({ call, ref, result, answered }) =>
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
 * The failed end of `t`, written to `run`'s entry, marked failed: the declaring node goes from `from`, what committed
 * last, to the failed its reducer declared, so a transitional temp never stays. The other answers of its dispatch
 * committed in the temp step and keep their next. The failed end is a failed step from what committed, after
 * `refused`, with `cause` timeout when the timeout ended the transition (see {@link runFailedStep}).
 */
function failEnd(
  run: DispatchRun,
  t: Transition,
  from: FlowSnapshot,
  refused: Refused,
  cause: "timeout" | null,
): Result {
  run.collector.setTransition("failed");
  const { declared } = t;
  return runFailedStep(run, prepareStep(run.meta, from, endFace(from, declared, declared.failed)), refused, cause);
}
