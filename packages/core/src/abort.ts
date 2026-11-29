/**
 * The abort of pending declared transitions (DispatchOptions.abort): which transitions an abort's answers end, its wait
 * for their work, and its own dispatch once the wait ended, a step or new transitions. flow.ts calls abortTransition
 * from dispatch and from a lock's send.
 */
import { awaitBackgroundRuns } from "./background";
import {
  type DispatchOptions,
  type DispatchRun,
  type Plan,
  prepareSnapshot,
  type StateFlowMeta,
  type Transition,
} from "./meta";
import { askedCalls, prepareDispatch, prepareStep, replaces } from "./plan";
import { drainQueue } from "./queue";
import { type Answer, type Decided, type DeclaredAnswer, type Reduction, reduce } from "./reducers";
import { Result, ResultKind, Verdict } from "./result";
import { finish, newRun } from "./run";
import type { Signal } from "./signal";
import type { FlowSnapshot, StateInstance } from "./state";
import { runOk } from "./step";
import { startTransition, workRecords } from "./transition";
import { adopt, face, instanceAt, type Path, pathName, within } from "./tree";
import { StateFlowError, TransitionAborted } from "./utils";

/**
 * Aborts the pending transitions with `signal` (see {@link DispatchOptions}): every reducer the signal reaches runs on
 * the committed snapshot, which holds each pending transition's temp, and the abort is for the transitions its answers
 * answer for (see {@link answeredBy}). It is refused when the reducers refuse or change nothing, when they answer for
 * no pending transition, when they break a rule of the plan (see {@link prepareDispatch}), and when another abort is in
 * progress; every transition then continues. Accepted, the signal of each aborted transition's work aborts with a
 * TransitionAborted of kind aborted, "aborted by <signal>", and the abort waits for each one's work to settle, no
 * longer than what is left of its timeout and not past a disposeFlow, then runs its own dispatch (see
 * {@link completeAbort}). The transitions it leaves pending go on meanwhile and end on their own.
 */
export function abortTransition(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): Result {
  const run = newRun(target, meta, signal, options, [], lockId);
  const committed = prepareSnapshot(target, meta);
  const name = signal[Symbol.toStringTag];
  if (meta.aborting !== null) {
    return finish(
      run,
      committed,
      Verdict.rejected("SF036", `an abort of ${pathsOf(meta.aborting.transitions)} is already in progress`),
    );
  }
  const reduction = reduce(meta.states, committed, signal, meta.reducers, meta.byValue);
  const aborted = reduction instanceof Result ? [] : answeredBy(reduction, meta.pending);
  const plan = prepareDispatch(meta, committed, reduction, aborted);
  if (plan instanceof Result) {
    let refusal: Result;
    if (plan.kind === ResultKind.Ignored) {
      refusal = Verdict.rejected("SF037", `${name} changes nothing; the transition continues`);
    } else if (plan.kind === ResultKind.Rejected) {
      // A refusal may carry no message (`StateResult.rejected("")`); the signal's name then says what was refused.
      refusal = Verdict.rejected("SF038", `${plan.message ?? `${name} was rejected`}; the transition continues`);
    } else {
      // An Error result always carries an Error: every way to build one goes through toError (result.ts). Its
      // message may be empty (`throw new Error()`), as a refusal's may.
      const error = plan.error as Error;
      refusal = Verdict.error(
        new StateFlowError("SF039", `${error.message || `${name} failed`}; the transition continues`, error),
      );
    }
    return finish(run, committed, refusal);
  }
  if (aborted.length === 0) {
    return finish(
      run,
      committed,
      Verdict.rejected("SF098", `${name} answers for none of the pending transitions; they continue`),
    );
  }
  if (plan.reduction.declared.length === 0 && plan.first.changes.length === 0) {
    return finish(run, committed, Verdict.rejected("SF037", `${name} changes nothing; the transition continues`));
  }

  run.aborted = aborted;
  run.collector.setAborted(aborted.map((t) => pathName(t.declared.node.path)));
  meta.aborting = { transitions: aborted, answers: plan.reduction.answers };
  // Each waits for its own work, no longer than what is left of its own timeout: only its timer knows that on the
  // flow's timers, so from here it ends this wait at the deadline instead of the transition. Every timer is swapped
  // before the first abort() runs a work's listeners, so a timer that fires in one of them ends a wait, not a
  // transition.
  const waits = aborted.map((t) => {
    const deadline = new Promise<void>((resolve) => {
      t.expire = resolve;
    });
    // `t.promise` resolves during the wait only through disposeFlow (the work's result is dropped while aborting),
    // and then the work no longer matters.
    return Promise.race([t.settled, deadline, t.promise]).then(() => {
      // When the work won, the timer would otherwise keep the event loop or a simulated clock busy until the deadline.
      meta.timers.clearTimeout(t.timer);
    });
  });
  // abort() runs the work's abort listeners inside the call. A send they make queues behind the abort, a second
  // abort meets `aborting`, and a disposeFlow ends the transitions with no step.
  const reason = new TransitionAborted("aborted", "SF040", `aborted by ${name}`);
  for (const t of aborted) {
    t.controller.abort(reason);
  }

  const outcome = Promise.all(waits).then(() => completeAbort(aborted, plan, run, reason));
  return Verdict.pending(outcome).withSignal(signal);
}

/**
 * The transitions of `pending` that `reduction`, an abort's, answered for. An answer answers for the transition of the
 * deepest pending node at or above it, so an answer inside a temp answers for that temp's transition and not for that
 * of a pending node above it. It also answers for each pending node it replaces or removes (see {@link replaces}),
 * whose transition could not end at a node that is gone.
 */
function answeredBy(reduction: Reduction, pending: readonly Transition[]): Transition[] {
  const owners = reduction.answers.map(({ node }) => deepestAt(node.path, pending));
  return pending.filter(
    (t) => owners.includes(t) || reduction.answers.some((answer) => replaces(answer, t.declared.node.path)),
  );
}

/** The transition of the deepest node of `pending` at or above the node at `path`; undefined when none is. */
function deepestAt(path: Path, pending: readonly Transition[]): Transition | undefined {
  const above = pending.filter((t) => within(path, t.declared.node.path));
  // The nodes at or above one node lie on one line from its top-level state, so the deepest is below all the others.
  return above.find((t) => above.every((other) => within(t.declared.node.path, other.declared.node.path)));
}

/** The paths of the declaring nodes of `transitions`, as the log names them, joined for a message. */
function pathsOf(transitions: readonly Transition[]): string {
  return transitions.map((t) => pathName(t.declared.node.path)).join(", ");
}

/**
 * Completes an accepted abort once the work of each transition it aborts settled or its deadline passed: each of
 * `aborted` ends Rejected "aborted by <signal>", its declared handlers' records carrying `reason`, the
 * TransitionAborted its work's signal aborted with (see {@link workRecords}), the abort's entry lists every work of
 * theirs as dropped, with what it settled to or as unsettled, and the abort's own dispatch runs its plan: a step, or
 * new transitions its reducers declared, which join those pending. The plan's answers stay as its reducers gave them
 * when the abort was accepted, and its step is prepared now, from the snapshot committed last (see
 * {@link adoptReduction}): a transition the abort left pending may have ended during the wait. When disposeFlow ran
 * during the wait, no step runs.
 *
 * @returns The abort's result: its step's, or the merged ends of the transitions it declared.
 */
function completeAbort(
  aborted: readonly Transition[],
  plan: Plan,
  run: DispatchRun,
  reason: TransitionAborted,
): Result | Promise<Result> {
  const { target, meta, signal } = run;
  meta.aborting = null;
  if (meta.disposed) {
    // disposeFlow ran during the wait: the target is torn down, so no step runs.
    return finish(
      run,
      plan.C,
      Verdict.error(new StateFlowError("SF041", `flow disposed during the abort of ${pathsOf(aborted)}`)),
    );
  }
  for (const t of aborted) {
    meta.pending.splice(meta.pending.indexOf(t), 1);
    t.resolve(
      Verdict.rejected("SF040", `aborted by ${signal[Symbol.toStringTag]}`)
        .withSignal(t.run.signal)
        .withOutcomes(workRecords(t.works, reason)),
    );
    for (const work of t.works) {
      run.collector.logHandler(
        work.call.name,
        "transition",
        work.ref.id,
        `dropped after abort: ${work.result ?? "unsettled"}`,
      );
    }
    t.dropped = true;
  }
  run.works = aborted.flatMap((t) => t.works);
  const C = prepareSnapshot(target, meta);
  const reduction = adoptReduction(plan.reduction, C);
  const now: Plan = {
    C,
    reduction,
    first: {
      ...prepareStep(
        meta,
        C,
        face(C, reduction.decided, (answer) => answer.transition?.temp ?? answer.next),
      ),
      call: askedCalls(reduction),
    },
  };
  let outcome: Result | Promise<Result>;
  try {
    const result = reduction.declared.length > 0 ? startTransition(run, now) : runOk(run, now);
    // As for any send, the abort's done() waits for the background runs its own steps started.
    outcome = awaitBackgroundRuns(result, run.backgroundRuns).done();
  } catch (err) {
    // The step threw before its commit (a string form that throws while its changes are logged); no caller is on
    // the stack to take it.
    outcome = Verdict.error(err).withSignal(signal);
  }
  // Does nothing while a transition is pending, one the abort's reducers declared or one it left pending; the last
  // end drains.
  drainQueue(meta);
  return outcome;
}

/**
 * `reduction`, an accepted abort's, with each answer put on `C`, what committed during the abort's wait, as an end is
 * put on what committed last (see adoptAt in plan.ts): its node's instance in `C` becomes its instance before, and its
 * next, temp and failed take what they share with the instance the reducer ran on from that one (see {@link adopt}). No
 * reducer runs again, and the checks made when the abort was accepted still hold: what commits during the wait is the
 * ends of the transitions the abort left pending, each of which changes only its own node, which these answers keep (or
 * they would have answered for it, see answeredBy), and the other states' answers in those ends, which may not decide a
 * node these answers decide (see answerOutcome in step.ts). So each answer's node stands as the reducer saw it, or
 * holds an end below it, which the answer then keeps.
 */
function adoptReduction(reduction: Reduction, C: FlowSnapshot): Reduction {
  const answers: Answer[] = [];
  const put = (was: Decided): Decided => {
    const node: Decided = { path: was.path, answer: null, below: [] };
    const answer = was.answer;
    if (answer !== null) {
      const before = instanceAt(C, was.path) as StateInstance;
      const onC = (x: StateInstance) => adopt(x, answer.before, before);
      node.answer = {
        ...answer,
        node,
        before,
        next: onC(answer.next),
        failed: answer.failed === undefined ? undefined : onC(answer.failed),
        transition: answer.transition === null ? null : { ...answer.transition, temp: onC(answer.transition.temp) },
      };
      answers.push(node.answer);
    }
    node.below = was.below.map(({ position, decided }) => ({ position, decided: put(decided) }));
    return node;
  };
  const decided = new Map([...reduction.decided].map(([state, was]) => [state, put(was)]));
  return {
    decided,
    answers,
    declared: answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null),
  };
}
