/**
 * How a dispatch's plan runs, and how a declared transition starts and works. runPlan runs every plan, a send's, an
 * abort's and a background handler's outcome's alike: as one step (runOk) or as transitions (startTransition), their
 * temp step, then each transition's work. flow.ts, background.ts and abort.ts run their plans through runPlan.
 *
 * Its words, defined at the top of index.ts: a run, a plan, a step, the failed step, a face, the tempFace, an answer,
 * its next and failed states, a declaring node, a transitional and an asynchronous variant, fold, to carry, to sweep,
 * the queue, a declared transition, the temp step, work, the end step, the failed end, the deadline, pending, an
 * accepted abort. noOutcome is in outcomes.ts, and the step guard is StateFlowMeta.inStep in meta.ts.
 *
 * A state's `.stringRepr()` that throws while a step logs its changes stops that step before its commit (see
 * logChanges in step.ts). Each step of a transition, here and in transition-end.ts, catches that throw and says beside
 * its catch what it makes of it. runPlan lets the throw go on to its caller. completeAbort (abort.ts) and takeAnswer
 * (background.ts) have no caller to hand it to, so each makes it its Error.
 */
import { disposeCarried } from "./disposal";
import { failPath } from "./failed-step";
import { argsOf, callDeclared } from "./handler-calls";
import { declaredFor, transitionResult } from "./handlers";
import { prepareSnapshot } from "./meta";
import { checkedOutcome, isNoOutcome } from "./outcomes";
import { type Plan, prepareStep } from "./plan";
import { drainQueue } from "./queue";
import type { DeclaredAnswer } from "./reducers";
import { HandlerResult, Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish } from "./run";
import type { FlowSnapshot } from "./state";
import { runStep } from "./step";
import { VARIANT } from "./symbols";
import { taps, tellTaps } from "./taps";
import type { PlannedWork, Transition, WorkCall } from "./transition";
import { type EndCause, endTransition, workResults } from "./transition-end";
import { endFace } from "./tree";
import { deferred } from "./utils";

/**
 * Runs `plan`, what a dispatch's reducers decided on `committed`:
 * - an Error for a rule the plan breaks (see prepareDispatch in plan.ts): it is the run's result.
 * - no answer declared a transition: its first step runs (see {@link runOk}).
 * - answers declared transitions: they start (see startTransition).
 */
export function runPlan(run: DispatchRun, committed: FlowSnapshot, plan: Plan | Result): Result {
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
    // A `.stringRepr()` that threw as the step logged (see the module's header): the finally logs it as the run's
    // Error, and it goes on to the caller.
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
    // Its commit moves `transitions` to working (see commitStep in step.ts). The ends and works startTransition runs
    // after this returns need them pending.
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
 * The end of `t`, planned from what committed last: the step to the next state, which changes only the declaring node
 * (see endFace in tree.ts), and its work. The work is every transition handler of every asynchronous variant that the
 * step's enter calls enter, nested states included. They come in the order of the calls, and for each call in the
 * order its variant declares them. endTransition (transition-end.ts) prepares the end again when it runs, since
 * another transition's end may commit first.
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
      spec: declared.spec,
      invoke: () => callDeclared(declared, argsOf(declared.spec, call.instance, call, end.to), signal),
    })),
  );
  return { to: end.to, planned };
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
 * - Once every work settled OK or Ignored, the end reaches the next state (see endTransition in transition-end.ts).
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
    const { abortReason } = endTransition(t, cause);
    drainQueue(meta);
    if (abortReason !== null) {
      t.controller.abort(abortReason);
    }
  }
}

/**
 * What the deadline of `t` does when its timer fires. Every other end clears the timer, so `t` has not ended:
 * - An accepted abort waits for the work: that wait ends (see moveDeadlineToWait in transition.ts).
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
  const { abortReason } = endTransition(t, { kind: "timeout" });
  drainQueue(t.run.meta);
  t.controller.abort(abortReason);
}
