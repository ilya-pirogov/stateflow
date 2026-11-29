/**
 * The declared transition: its temp step, its work, its deadline and its end, each a step of step.ts. Also runPlan,
 * which runs a dispatch's plan as one step (runOk) or as transitions. flow.ts, background.ts and abort.ts run their
 * plans through runPlan. An end drains the queue.
 *
 * Its words, defined at the top of index.ts: a run, a plan, a step, the failed step, a face, the tempFace, an answer,
 * its next, temp and failed states, a declaring node, a row, fold, a commit delegate, a transitional and an
 * asynchronous variant, the queue, a declared transition, the temp step, work, the end step, the failed end, the
 * deadline, pending.
 * noOutcome is in outcomes.ts, FAILURE in symbols.ts, and the step guard is StateFlowMeta.inStep in meta.ts.
 *
 * The temp step runs in runTempStep, the end step in reachNext, the failed end in failEnd.
 * A transition ends in endTransition, in endAborted after an accepted abort, or in endPendingAtDispose when
 * disposeFlow (flow.ts) tears its target down.
 * When an accepted abort commits the failed state: see completeAbort in abort.ts.
 *
 * A state's `.stringRepr()` that throws while a step logs its changes stops that step before its commit (see
 * logChanges in step.ts). Each step here catches that throw and says beside its catch what it makes of it. What
 * runPlan throws on, completeAbort (abort.ts) and takeAnswer (background.ts) make their Error.
 */
import { disposeCarried } from "./disposal";
import { failPath, runFailedStep } from "./failed-step";
import { argsOf, callDeclared, stepRecords } from "./handler-calls";
import { declaredFor, transitionResult } from "./handlers";
import { ResultCollector } from "./log-entry";
import { prepareSnapshot, type StateFlowMeta } from "./meta";
import { answerOutcomes } from "./outcome-answers";
import {
  checkedOutcome,
  type HandlerRef,
  isNoOutcome,
  type noOutcome,
  type Outcome,
  type OutcomeRecord,
} from "./outcomes";
import { findFaceBoxError, type NothingCommits, type Plan, prepareStep, type Step } from "./plan";
import { drainQueue } from "./queue";
import { type DeclaredAnswer, fold, type OutcomeWithData } from "./reducers";
import { HandlerResult, Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish } from "./run";
import type { FlowSnapshot } from "./state";
import { type RefusedStep, runStep } from "./step";
import { VARIANT } from "./symbols";
import { taps, tellTaps } from "./taps";
import { endFace, type HandlerCall, pathName } from "./tree";
import { deferred, StateFlowError, TransitionAborted } from "./utils";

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
  /** The timer of the deadline, which calls onDeadline. Every other end clears it. Set when the work starts. */
  timer: unknown;
  /** The end of the wait of an accepted abort that waits for this work (see moveDeadlineToWait). Null while no abort
   * waits. */
  endAbortWait: (() => void) | null;
  /** The transition handlers called as its work, in the order of the end's enter calls. */
  works: WorkCall[];
  /** Settles when every work has settled. Set when the work starts. */
  settled: Promise<unknown>;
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

/**
 * Where a transition stands:
 * - declared: a row declared it, and its temp step has not committed. A refused temp step leaves it here.
 * - working: its work runs, or, with no work, its end is about to run inside the send. The temp step's commit moves it
 *   here (see commitStep in step.ts).
 * - abortWaits: an accepted abort waits for its work (see abortTransition in abort.ts).
 * - ended: its end ran (see endTransition), or disposeFlow ended it (see endPendingAtDispose).
 * - endedByAbort: an accepted abort ended it, and the abort's entry logs its works (see endAborted).
 */
type Stage = "declared" | "working" | "abortWaits" | "ended" | "endedByAbort";

/**
 * Moves `t` to `stage`. `meta.pending` holds `t` while it is working or abortWaits: it enters at working, which only a
 * declared transition moves to, and leaves at either end.
 */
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
 * Why a transition ends (see endTransition):
 * - succeeded: every work settled OK or Ignored.
 * - refused: a work refused or failed. `refusal` is its result.
 * - timeout: the deadline passed before every work settled.
 */
type EndCause = { kind: "succeeded" } | { kind: "refused"; refusal: Result } | { kind: "timeout" };

/**
 * How a transition that did not succeed fails (see failureOf):
 * - `refusal`: the refusal its failed end takes.
 * - `reason`: the TransitionAborted its work's records carry and its signal aborts with.
 * - `failureKind`: the kind of FAILURE's data. It is timeout at the deadline, and null when the data takes the
 *   refusal's kind.
 */
type Failure = { refusal: Result; reason: TransitionAborted; failureKind: "timeout" | null };

/** What an end did (see endTransition): its outcome, and the TransitionAborted the work's signal aborts with once the
 * end is done, null when the next state committed. */
type Ended = { outcome: Result; abortWith: TransitionAborted | null };

/**
 * Runs `plan`, what a dispatch's reducers decided on `committed`:
 * - a refusal or an Ignored: it is the run's result.
 * - no answer declared a transition: its first step runs (see {@link runOk}).
 * - answers declared transitions: they start (see startTransition).
 */
export function runPlan(run: DispatchRun, committed: FlowSnapshot, plan: Plan | NothingCommits): Result {
  if (plan instanceof Result) {
    return finish(run, committed, plan);
  }
  return plan.reduction.declared.length > 0 ? startTransition(run, plan) : runOk(run, plan);
}

/**
 * Runs a dispatch whose reducers declared no transition: its first step commits the next states. When a handler
 * refuses that step, the failed step follows in the same entry (see failPath in failed-step.ts). Returns the
 * dispatch's result.
 */
function runOk(run: DispatchRun, plan: Plan): Result {
  let outcome: Result = Verdict.ok();
  try {
    const stepped = runStep(run, plan.first, { kind: "first" });
    if (stepped.to === null) {
      outcome = failPath(run, plan, stepped);
    }
  } catch (err) {
    // A `.stringRepr()` that threw as the step logged (see the module's header): it goes on to the caller.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    // The states the target has: the next states, the failed step's, or, refused with no failed state, those it had.
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
  return outcome;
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
  // An end replaces only its declaring node and keeps what stands below it (see endFace in tree.ts). So an end that
  // runs here does not change whether another transition has work.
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
 * (see endFace in tree.ts), and its work. The work is every transition handler of every asynchronous variant that the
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
    endAbortWait: null,
    works: [],
    settled: Promise.resolve(),
    stage: "declared",
    startTime,
    promise,
    resolve: (outcome) => resolve(outcome.withTimestamps(startTime, Date.now())),
  };
}

/**
 * Runs the temp step of `transitions`: a full step with the dispatch's other answers, marked temp in the dispatch's
 * entry.
 * - The transitions are pending from its commit on (see commitStep in step.ts).
 * - It finishes the entry before the work is planned. So the entry records the pending result `ends`, even when a
 *   transition has no work and its end runs inside the send, in an entry of its own.
 * - One that changes nothing makes no call and commits nothing new, as any step.
 * - When a handler refuses it, the failed step runs (see failPath in failed-step.ts), and no transition starts. So no
 *   next state commits: the failed step takes over each next state's face as planned, with what the temp step
 *   carried.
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
      // failPath commits each answer's failed state, where it has one, over what committed before the dispatch. In an
      // abort's dispatch it also commits an aborted transition's failed state where its node would stay transitional.
      outcome = failPath(run, plan, { ...stepped, snapshotsToSweep: [...stepped.snapshotsToSweep, ...nexts] });
      return outcome;
    }
    return stepped.to;
  } catch (err) {
    // A `.stringRepr()` that threw as the step logged: it goes on to the caller, and no transition starts.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
}

/**
 * Starts the work of `t`: calls each planned transition handler at once, with the transition's signal and the
 * arguments its builder makes from `endTo` (see argsOf in handler-calls.ts). `endTo` is the snapshot planned for the
 * end, before any fold (see plannedEnd).
 * - Their synchronous parts run inside the step guard, so none dispatches to or disposes its own target.
 * - Each result goes to onWorkSettled as it settles, unless the deadline ends the transition first (see onTimeout).
 * - The signal aborts at every end that commits none of the work's results, and only there.
 * - As the signal aborts, the DisposableBoxes of `endTo` and of the results settled by then are disposed, unless the
 *   committed states hold them. After a refused end step the failed end has disposed them already (see runFailedStep
 *   in failed-step.ts). onWorkSettled disposes those of a result that settles later.
 */
function startWork(t: Transition, endTo: FlowSnapshot, planned: readonly PlannedWork[]): void {
  const { target, meta } = t.run;
  const { timeoutMs } = t.declared.transition;
  const signal = t.controller.signal;

  signal.addEventListener("abort", () =>
    disposeCarried(meta, [endTo], workResults(t.works), prepareSnapshot(target, meta)),
  );

  t.timer = meta.timers.setTimeout(() => onDeadline(t), timeoutMs);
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
 * Moves `t` to abortWaits, so from now on its deadline ends the returned wait instead of `t` (see onDeadline, and
 * abortTransition in abort.ts). The wait keeps the transition's timer: the flow's timers (FlowConfig.timers) cannot
 * tell how much of a timeout is left.
 */
export function moveDeadlineToWait(t: Transition): Promise<void> {
  moveToStage(t, "abortWaits");
  return new Promise((resolve) => {
    t.endAbortWait = resolve;
  });
}

/**
 * Takes `result`, what `work` of `t` settled to. After the signal aborted, it never commits, so its DisposableBoxes are
 * disposed. Then it goes by the stage of `t`:
 * - endedByAbort: it is reported on the console, since no entry will show it.
 * - ended (the timeout, a failure, disposeFlow): it is dropped.
 * - abortWaits: it is left for the abort's entry.
 * - working: it may end `t` (see endWhenDecided).
 * A work starts once `t` is working, so no result settles while `t` is declared.
 */
function onWorkSettled(t: Transition, work: WorkCall, result: Result): void {
  const { target, meta } = t.run;
  taps.size > 0 && tellTaps(meta, (tap) => tap.handled(target, "transition", work.call, result));

  // The signal aborted: whatever the stage, this result never commits, so its boxes are disposed.
  if (t.controller.signal.aborted) {
    disposeCarried(meta, [], workResults([work]), prepareSnapshot(target, meta));
  }
  switch (t.stage) {
    case "endedByAbort":
      console.error(
        `[SF/${meta.name}] transition handler ${work.ref.id} on ${work.call.name}: dropped after abort: ${String(result)}`,
      );
      return;
    case "ended":
    case "abortWaits":
      return;
    case "working":
      endWhenDecided(t, work, result);
      return;
  }
}

/**
 * Ends `t`, whose work runs, when `result` of `work` decides its end:
 * - A Rejected or an Error ends `t` at once, at its failed state, whatever its other works give.
 * - Once every work settled OK or Ignored, the end reaches the next state (see endTransition).
 *
 * The other transitions of the dispatch go on, each to its own end. After an end, drainQueue (queue.ts) runs. Then,
 * when the end commits none of the work's results, the signal aborts as failed.
 */
function endWhenDecided(t: Transition, work: WorkCall, result: Result): void {
  const { meta } = t.run;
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
 * What the deadline of `t` does when its timer fires. Every other end clears the timer, so `t` has not ended:
 * - An accepted abort waits for the work: that wait ends (see moveDeadlineToWait).
 * - Otherwise `t` ends at its timeout (see onTimeout).
 */
function onDeadline(t: Transition): void {
  if (t.stage === "abortWaits") {
    // abortTransition (abort.ts) moves the deadline to the wait before any user code runs, so the field is set.
    (t.endAbortWait as () => void)();
  } else {
    onTimeout(t);
  }
}

/**
 * Ends `t` at its deadline: the failed end commits the failed state, with an Error whose error is a TransitionAborted
 * of kind timeout. Then drainQueue (queue.ts) runs, and the work's signal aborts with that same reason, so its
 * listeners find the failed end committed. Runs only while no abort waits for the work (see onDeadline).
 */
function onTimeout(t: Transition): void {
  const { abortWith } = endTransition(t, { kind: "timeout" });
  drainQueue(t.run.meta);
  t.controller.abort(abortWith);
}

/**
 * Ends `t` for `cause`, in an entry of its own written by its own run (see endRun), marked final or failed. The end
 * itself runs in reachEnd.
 * - `t` is no longer pending from here on, and resolves with the outcome.
 * - It never throws: a throw while the end step or the failed end logs its changes is the outcome, as an Error (see
 *   reachNext and failEnd). So `t` resolves whatever its end does.
 */
function endTransition(t: Transition, cause: EndCause): Ended {
  const failure = failureOf(t, cause);
  const run = endRun(t, failure?.reason ?? null);
  const { target, meta } = run;
  moveToStage(t, "ended");
  run.collector.setTransition("final");
  const unsettled = `unsettled at ${failure?.failureKind ?? "failure"}`;
  for (const work of t.works) {
    run.collector.logHandler(work.call.name, "transition", work.ref.id, work.result ?? unsettled);
  }
  const { outcome, abortWith } = reachEnd(run, t, failure);
  if (t.works.length > 0) {
    // A work settles after the send that started it returned.
    run.collector.markAsync(t.startTime);
  }
  const result = finish(run, prepareSnapshot(target, meta), outcome);
  t.resolve(result);
  return { outcome: result, abortWith };
}

/** The failure `cause` gives the end of `t`; null when the work succeeded. */
function failureOf(t: Transition, cause: EndCause): Failure | null {
  switch (cause.kind) {
    case "succeeded":
      return null;
    case "refused":
      return { refusal: cause.refusal, reason: transitionFailed(cause.refusal), failureKind: null };
    case "timeout": {
      const { node, next, transition } = t.declared;
      const late = `${pathName(node.path)} did not reach ${String(next[VARIANT])} within ${transition.timeoutMs} ms`;
      const reason = new TransitionAborted("timeout", "SF035", late);
      return { refusal: Verdict.error(reason), reason, failureKind: "timeout" };
    }
  }
}

/**
 * Runs the end of `t` in `run`, from the snapshot committed last, since another transition of the dispatch may have
 * ended since `t` started. It says what the work's signal aborts with:
 * - With `failure`, the failed end runs (see failEnd), and the signal aborts with its reason.
 * - Otherwise the end step to the next state runs (see reachNext), and the signal does not abort.
 * - When that step does not commit, the failed end follows, and the signal aborts as failed.
 */
function reachEnd(run: DispatchRun, t: Transition, failure: Failure | null): Ended {
  const from = prepareSnapshot(run.target, run.meta);
  if (failure !== null) {
    const outcome = failEnd(run, t, from, refusedCarryingNothing(failure.refusal), failure.failureKind);
    return { outcome, abortWith: failure.reason };
  }
  const notReached = reachNext(run, t, prepareStep(run.meta, from, endFace(from, t.declared, t.declared.next)));
  if (notReached === null) {
    return { outcome: Verdict.ok(), abortWith: null };
  }
  // The next state did not commit, so the work's results never will.
  return { outcome: failEnd(run, t, from, notReached, null), abortWith: transitionFailed(notReached.refusal) };
}

/**
 * The run whose entry the end of `t` writes.
 * - Its own: the entry, the works, and the records of the transition handlers as the transition ends with `reason`
 *   (see workRecords). Nothing has committed in it yet.
 * - Shared with the dispatch's run: the target, the lock, whether it is an abort and what it aborts, and the list of
 *   background runs. So the background runs this end starts join the done() of the send that declared the transition,
 *   even after that send returned (see awaitBackgroundRuns in background.ts).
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
  // The end step stops at its first failure, as every step but a failed one does.
  const stopsAtFailure = true;
  // The end step commits no temp state, so it starts no transition.
  const noTransitionStarts: readonly DeclaredAnswer[] = [];
  // answerOutcomes commits nothing: it composes the other states' answers to the outcomes into the fold.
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
 * `refusal` as a refused end that hands the failed end nothing it carried. The work's signal aborts after such an end,
 * and its listener disposes what the end carried (see startWork).
 */
function refusedCarryingNothing(refusal: Result): RefusedStep {
  return { refusal, outcomesToSweep: [], snapshotsToSweep: [] };
}

/**
 * The records of the transition handlers among `works`, in their order, as their transition ends with `reason`.
 * `reason` is the TransitionAborted their signal aborts with, null when it does not abort.
 * - A handler that answered gives its own outcome, as an enter handler does in a refused step. A refusal by another
 *   handler of the work leaves it so.
 * - A handler that has not answered gives a record of kind error carrying `reason`.
 * - A timeout or an abort ends the transition whatever its handlers answered, so then every handler gives that record.
 */
function workRecords(works: readonly WorkCall[], reason: TransitionAborted | null): OutcomeRecord[] {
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
 * `refusedStep` (see runFailedStep in failed-step.ts). `failureKind`, the kind of FAILURE's data, is timeout when the
 * deadline ended the transition, and null when the data takes the refusal's kind. A throw while it logs its changes is
 * its outcome, as an Error.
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
    // runFailedStep commits the declaring node's failed state, with FAILURE folded in (failureOutcomes in
    // failed-step.ts).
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
 * Ends `t`, which the accepted abort of `abortRun` aborted with `reason`, once the abort's wait ended (see completeAbort
 * in abort.ts):
 * - `t` is no longer pending, and resolves Rejected "aborted by <signal>". Its handlers' records carry `reason` (see
 *   workRecords).
 * - The abort's entry lists every work of `t` as dropped.
 * - A result that settles later goes to the console (see onWorkSettled).
 * The abort aborted the signal before its wait, and the wait cleared the timer (see abortTransition in abort.ts).
 */
export function endAborted(t: Transition, abortRun: DispatchRun, reason: TransitionAborted): void {
  const { signal, collector } = abortRun;
  moveToStage(t, "endedByAbort");
  t.resolve(
    Verdict.rejected("SF040", `aborted by ${signal[Symbol.toStringTag]}`)
      .withSignal(t.run.signal)
      .withOutcomes(workRecords(t.works, reason)),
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
    meta.timers.clearTimeout(t.timer);
    const { node, next } = t.declared;
    t.resolve(
      Verdict.error(
        new StateFlowError(
          "SF044",
          `flow disposed during the transition of ${pathName(node.path)} to ${String(next[VARIANT])}`,
        ),
      ).withOutcomes(workRecords(t.works, reason)),
    );
  }
  return ended;
}
