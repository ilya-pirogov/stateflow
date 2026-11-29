/**
 * The abort of pending declared transitions (DispatchOptions.abort): which transitions an abort's answers end, its wait
 * for their work, and its own dispatch once the wait ended, run as any plan (see runPlan in transition.ts). flow.ts
 * calls abortTransition from dispatch and from a lock's send.
 *
 * The words it takes from other modules:
 * - a declared transition, its declaring node, temp state, work and deadline (transition.ts).
 * - a run (run.ts): one dispatch, from its reducers to its last commit, with the log entry it writes.
 * - an answer (reducers.ts): what one reducer decided for its node, with the node's instance before the signal. The
 *   decided tree (reducers.ts, Decided) holds the answers at their nodes.
 * - a plan (plan.ts): what a dispatch's reducers decided, with its first step.
 * - the tempFace (plan.ts): the committed snapshot with every declaring node at its temp state and every other answer
 *   at its next state.
 * - to adopt (tree.ts): to put an answer onto its node as a step has changed that node since its reducer ran.
 * - the queue (queue.ts): the sends made while a transition is pending. They run once none is.
 */
import { awaitBackgroundRuns } from "./background";
import { type DispatchOptions, prepareSnapshot, type StateFlowMeta } from "./meta";
import { askedCalls, type Plan, prepareDispatch, prepareStep, replaces } from "./plan";
import { drainQueue } from "./queue";
import { type Answer, type Decided, type DeclaredAnswer, type Reduction, reduce } from "./reducers";
import { Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish, NOTHING_ABORTED, newRun } from "./run";
import type { Signal } from "./signal";
import type { FlowSnapshot, StateInstance } from "./state";
import { moveDeadlineToWait, runPlan, type Transition, workRecords } from "./transition";
import { adopt, face, instanceAt, type Path, pathName, within } from "./tree";
import { StateFlowError, TransitionAborted } from "./utils";

/**
 * Aborts the pending transitions that the answers of `signal` answer for (see answeredBy). Its reducers run on the
 * committed snapshot, which holds each pending transition's temp state.
 *
 * Refused, it commits nothing and every transition continues:
 * - SF036: another abort is in progress.
 * - SF037: its reducers ignore it, or their answers change nothing.
 * - SF038: a reducer refuses it.
 * - SF039: its plan is an Error, such as a reducer's throw or an answer that would leave a transitional variant.
 * - SF098: its answers answer for no pending transition.
 *
 * Accepted:
 * - The signal of each aborted transition's work aborts with a TransitionAborted of kind aborted, "aborted by
 *   <signal>". The work's listeners run inside that call. A send they make queues behind the abort, a second abort is
 *   refused (SF036), and a disposeFlow ends the transitions with no step.
 * - The abort waits for each work, no longer than what is left of its timeout.
 * - Then it runs its own dispatch (see completeAbort).
 * - The transitions it leaves pending go on meanwhile and end on their own.
 *
 * @returns A pending result of the abort's own dispatch; or, refused, a Rejected or an Error.
 */
export function abortTransition(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): Result {
  const run: DispatchRun = { ...newRun(target, meta, signal, options, lockId), abort: true };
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
  const aborted = reduction instanceof Result ? NOTHING_ABORTED : answeredBy(reduction, meta.pending);
  const plan = prepareDispatch(meta, committed, reduction, aborted);
  if (plan instanceof Result) {
    let refusal: Result;
    if (plan.kind === ResultKind.Ignored) {
      refusal = Verdict.rejected("SF037", `${name} changes nothing; the transition continues`);
    } else if (plan.kind === ResultKind.Rejected) {
      // A refusal may carry no message (`StateResult.rejected("")`). The signal's name then says what was refused.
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
  // 1. Each wait ends when its work settles or at its deadline. Every deadline moves to its wait before any signal
  //    aborts, so a timer that falls due in a work's abort listener ends a wait, not a transition (timers.spec.ts,
  //    "one abort of two transitions ...").
  const waits = aborted.map((t) => {
    const deadline = moveDeadlineToWait(t);
    // `t.promise` resolves during the wait only through disposeFlow (onWorkSettled leaves a work's result to the
    // abort meanwhile). Then the work no longer matters.
    return Promise.race([t.settled, deadline, t.promise]).then(() => {
      // When the work won, the timer would otherwise keep the event loop or a simulated clock busy until the deadline.
      meta.timers.clearTimeout(t.timer);
    });
  });
  // 2. Each aborted work's signal aborts, and its listeners run inside abort().
  const reason = new TransitionAborted("aborted", "SF040", `aborted by ${name}`);
  for (const t of aborted) {
    t.controller.abort(reason);
  }
  // 3. Once every wait ended, the abort's own dispatch runs.
  const outcome = Promise.all(waits).then(() => completeAbort(aborted, plan, run, reason));
  return Verdict.pending(outcome).withSignal(signal);
}

/**
 * The transitions of `pending` that `reduction`, an abort's, answered for:
 * - An answer answers for the transition of the deepest pending node at or above it. So an answer inside a temp state
 *   answers for that temp state's transition, and not for that of a pending node above it.
 * - It also answers for each pending node it replaces or removes (see replaces in plan.ts), whose transition could not
 *   end at a node that is gone.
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
 * Completes an accepted abort once the work of each transition it aborts settled or its deadline passed:
 * - Each of `aborted` ends Rejected "aborted by <signal>". Its handlers' records carry `reason` (see workRecords in
 *   transition.ts).
 * - The abort's entry lists every work of theirs as dropped.
 * - The abort's own dispatch runs its plan, put on what committed during the wait (see adoptReduction). A transition
 *   the abort left pending may have ended meanwhile.
 * - When disposeFlow ran during the wait, no step runs.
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
      plan.committed,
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
    t.worksLoggedByAbort = true;
  }
  run.works = aborted.flatMap((t) => t.works);
  const committed = prepareSnapshot(target, meta);
  const reduction = adoptReduction(plan.reduction, committed);
  const tempFace = face(committed, reduction.decided, (answer) => answer.transition?.temp ?? answer.next);
  const adopted: Plan = {
    committed,
    reduction,
    first: { ...prepareStep(meta, committed, tempFace), call: askedCalls(reduction) },
  };
  let outcome: Result | Promise<Result>;
  try {
    const result = runPlan(run, committed, adopted);
    // As for any send, the abort's done() waits for the background runs its own steps started.
    outcome = awaitBackgroundRuns(result, run.backgroundRuns).done();
  } catch (err) {
    // A state's `.stringRepr()` that throws while the step logs its changes stops it before its commit. No caller is
    // on the stack to take the throw.
    outcome = Verdict.error(err).withSignal(signal);
  }
  // Does nothing while a transition is pending, one the abort's reducers declared or one it left pending. The last
  // end drains then.
  drainQueue(meta);
  return outcome;
}

/**
 * `reduction`, an accepted abort's, with each answer put on `committed`, what committed during the abort's wait (see
 * adoptNode). No reducer runs again: what commits during the wait changes an answer's node only below it, which the
 * answer keeps (merged-transitions.spec.ts, "a transition it leaves pending may end while it waits for the work it
 * aborts").
 */
function adoptReduction(reduction: Reduction, committed: FlowSnapshot): Reduction {
  const answers: Answer[] = [];
  const decided = new Map([...reduction.decided].map(([state, was]) => [state, adoptNode(was, committed, answers)]));
  return {
    decided,
    answers,
    declared: answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null),
  };
}

/** `was`, one node of an abort's decided tree, put on `committed` with the nodes below; its answers go to `answers`. */
function adoptNode(was: Decided, committed: FlowSnapshot, answers: Answer[]): Decided {
  // `node` is made before its answer and the nodes below, since its answer points back at it.
  const node: Decided = { path: was.path, answer: null, below: [] };
  const answer = was.answer;
  if (answer !== null) {
    // The node's instance in `committed` becomes the answer's instance before, `before`. Each of the answer's states
    // takes from `before` what it shares with `answer.before` (see adopt in tree.ts), as an end does.
    const before = instanceAt(committed, was.path) as StateInstance;
    const adoptOntoBefore = (state: StateInstance) => adopt(state, answer.before, before);
    node.answer = {
      ...answer,
      node,
      before,
      next: adoptOntoBefore(answer.next),
      failed: answer.failed === undefined ? undefined : adoptOntoBefore(answer.failed),
      transition:
        answer.transition === null ? null : { ...answer.transition, temp: adoptOntoBefore(answer.transition.temp) },
    };
    answers.push(node.answer);
  }
  node.below = was.below.map(({ position, decided }) => ({
    position,
    decided: adoptNode(decided, committed, answers),
  }));
  return node;
}
