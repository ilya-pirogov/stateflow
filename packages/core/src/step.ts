/**
 * The step, the unit that commits: its rounds of handlers, the fold of their outcomes and the other states' answers to
 * them, the commit and its delivery to the subscribers, what follows it, the ok path (runOk) and the failed step
 * (runFailedStep). transition.ts runs every step through here; background.ts and transition.ts build handler arguments
 * and records with its helpers (argsOf to errorRecord). After a commit, a step tells events.ts and starts and ends
 * background runs.
 */
import { endLeftBackgroundRuns, restartChangedBackgroundRuns, startEnteredBackgroundRuns } from "./background";
import { madeDisposableBoxes } from "./box";
import { disposeCarried } from "./disposal";
import { tellCommit } from "./events";
import { type Declared, declaredFor, stepResult } from "./handlers";
import { type FlowChange, prepareSnapshot, type StateFlowMeta } from "./meta";
import {
  answersOf,
  type BackgroundSpec,
  type CallSpec,
  checkedOutcome,
  type HandlerRef,
  type HandlerSpec,
  isNoOutcome,
  type noOutcome,
  type Outcome,
  type OutcomeRecord,
  type UpdateSpec,
} from "./outcomes";
import {
  entering,
  failedStepFace,
  findConflict,
  findFaceBoxError,
  type Plan,
  prepareStep,
  replaces,
  type Step,
} from "./plan";
import { runInReducer } from "./reducer-scope";
import {
  type Answer,
  type DeclaredAnswer,
  fold,
  type OutcomeToFold,
  type OutcomeWithData,
  reduceOutcome,
  reducerContext,
  sameProps,
} from "./reducers";
import {
  type AskedCall,
  HandlerResult,
  mergeResults,
  Result,
  type ResultCollector,
  ResultKind,
  Verdict,
} from "./result";
import { type DispatchRun, finish } from "./run";
import type { FailureData, FlowSnapshot, StateInstance } from "./state";
import { DEF, FAILURE, OUTCOME_ROWS, VARIANT } from "./symbols";
import { taps, tellTaps } from "./taps";
import type { Transition } from "./transition";
import {
  above,
  adopt,
  face,
  findAsynchronousEntry,
  findLostChange,
  findTransitional,
  type HandlerCall,
  heldAt,
  instanceAt,
  originOf,
  type Path,
  pathName,
  type StateChange,
  within,
} from "./tree";
import { isThenable, StateFlowError } from "./utils";

/**
 * Runs a dispatch whose reducers declared no transition: its first step commits next, and when a handler refuses it
 * the failed path follows in the same entry (see {@link failPath}). Returns the dispatch's result.
 */
export function runOk(run: DispatchRun, plan: Plan): Result {
  let outcome: Result = Verdict.ok();
  try {
    const stepped = runStep(run, plan.first, { kind: "first" });
    if (stepped.to === null) {
      outcome = failPath(run, plan, stepped);
    }
  } catch (err) {
    // A string form that throws while a step's changes are logged stops the step before its commit (see
    // logChanges). The throw goes on to the caller; the entry still records it.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    // The states the target has: next, the failed step's, or, refused without failed, those it had.
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
  return outcome;
}

/**
 * The failed path of `refused`, a refused ok or temp step, written to its entry: every answer goes to the failed its
 * reducer declared, and one without failed stays as it was. The failed step is the diff from the snapshot the reducers
 * ran on to the failedFace (see plan.ts), and takes over what the refused step carried (see {@link runFailedStep}). In
 * a transition's dispatch, its entry is marked failed when that step commits.
 */
export function failPath(run: DispatchRun, plan: Plan, refused: Refused): Result {
  const failedFace = face(plan.committed, plan.reduction.decided, (answer) => answer.failed ?? answer.before);
  const { face: failed, endsAborted } = failedStepFace(run.meta, plan.committed, failedFace, run.aborted ?? []);
  const step = prepareStep(run.meta, plan.committed, failed);
  if (plan.reduction.declared.length > 0 && step.changes.length > 0) {
    run.collector.setTransition("failed");
  }
  return runFailedStep(run, step, refused, endsAborted ? "aborted" : null);
}

/**
 * Runs `step` as the failed step after `refused`: the step before it, which did not commit, or what ended the
 * transition. What a failed step does unlike every other step:
 * - it never stops at a refusal: every moment runs, every outcome that folds folds, and its refusals merge;
 * - it commits whatever its handlers answer, also when its rounds do not settle (see MAX_STEP_ROUNDS);
 * - its first fold starts with FAILURE (see {@link failureOutcomes}), whose data takes its kind from `cause` when the
 *   timeout or an accepted abort ended a transition, and from the refusal otherwise;
 * - it takes over what the refused step carried, whose DisposableBoxes its committed states do not hold are disposed
 *   with its own; when it changes nothing, nothing commits and they are disposed at once.
 *
 * @returns The merge of the refusal with the failed step's own refusal as an Error.
 */
export function runFailedStep(
  run: DispatchRun,
  step: Step,
  refused: Refused,
  cause: "timeout" | "aborted" | null,
): Result {
  const { refusal, outcomesWithData, planned } = refused;
  if (step.changes.length === 0) {
    disposeCarried(run.meta, planned, outcomesWithData, step.from);
    return mergeResults([refusal]);
  }
  // One object for every reducer that gets it, frozen, so no reducer changes what the next one reads. The refusal's
  // data is copied and frozen as a signal's payload is, so props that keep it do not freeze the handler's object.
  const data: FailureData = Object.freeze({
    kind: cause ?? (refusal.kind === ResultKind.Rejected ? "rejected" : "error"),
    // A refusal is a Rejected, which holds a message, or an Error, which holds an error; a Result gives null for what
    // it does not hold, and `?? undefined` turns a null error into an absent field.
    reason: refusal.message ?? refusal.error?.message,
    error: refusal.error ?? undefined,
    ...(refusal.outcomeName === undefined ? {} : { outcome: refusal.outcomeName }),
    ...(refusal.data === undefined ? {} : { data: Object.freeze({ ...refusal.data }) }),
  });
  const { refusal: ownRefusal } = runStep(run, step, { kind: "failed", failure: data, outcomesWithData, planned });
  if (ownRefusal === null) {
    return mergeResults([refusal]);
  }
  const asError =
    ownRefusal.kind === ResultKind.Error
      ? ownRefusal
      : Verdict.error(new StateFlowError("SF029", ownRefusal.message ?? String(ownRefusal)));
  return mergeResults([refusal, asError]);
}

/**
 * FAILURE, with `data`, as an outcome to fold for each node the failed step `step` enters or gives an instance of
 * another origin, whose variant has a row for it, in the order the step makes those calls, updates before enters.
 * Every such node lies inside a failed that a reducer declared. `step.update` also holds the nodes the engine only
 * rebuilt around a failed below them: they keep their origin (see originOf), so they take no FAILURE.
 */
function failureOutcomes(step: Step, data: FailureData): OutcomeToFold[] {
  const replaced = step.update.filter(
    (call) => originOf(call.instance) !== originOf(instanceAt(step.from, call.path) as StateInstance),
  );
  return [...replaced, ...step.enter].flatMap((call) =>
    FAILURE in call.instance[VARIANT][OUTCOME_ROWS] ? [{ call, name: FAILURE, data }] : [],
  );
}

/**
 * What a refused step carried besides its refusal, which the failed step after it takes over (see runFailedStep): the
 * outcomes with data its handlers answered and the snapshots it planned, whose DisposableBoxes the failed step disposes
 * with its own; none where no step ran, or where the step threw and disposed them itself. runStep returns it, and
 * reachNext and endTransition in transition.ts build it for a transition's failed end.
 */
export type Refused = {
  refusal: Result;
  outcomesWithData: readonly OutcomeWithData[];
  planned: readonly FlowSnapshot[];
};

/** What a step did: committed `to`, with the failed step's refusal; or refused, committing nothing (`to` null). */
type StepOutcome = { to: FlowSnapshot; refusal: Result | null } | ({ to: null } & Refused);

/** A commit delegate (see DelegatingOutcome.onCommit), with the exit, update, enter or transition call and the name of
 * the handler whose result carried it, which the log entry of its throw names. */
type DelegateCall = { call: HandlerCall; name: string; delegate: () => void };

/**
 * Which step runStep runs, as its caller says, with what that caller hands it besides the step:
 * - first: the first step of a dispatch that declares no transition (see runOk);
 * - temp: a declared transition's temp step, with `starting`, the transitions its dispatch declared, pending from its
 *   commit on (see runTempStep in transition.ts);
 * - end: a declared transition's end step, with the commit delegates its work's results carry, which run before the
 *   step's own, and what the work carried: its outcomes with data and the end's face as planned (see reachNext in
 *   transition.ts);
 * - failed: a failed step, with its FAILURE data and what the refused step carried (see {@link runFailedStep}).
 */
type StepCaller =
  | { kind: "first" }
  | { kind: "temp"; starting: readonly Transition[] }
  | {
      kind: "end";
      delegates: readonly DelegateCall[];
      outcomesWithData: readonly OutcomeWithData[];
      planned: readonly FlowSnapshot[];
    }
  | {
      kind: "failed";
      failure: FailureData;
      outcomesWithData: readonly OutcomeWithData[];
      planned: readonly FlowSnapshot[];
    };

// A step is synchronous, so handlers whose folds keep changing each other's arguments would run rounds forever and
// hang the page; a step not settled after this many rounds is refused (SF104). No known step needs more than a few.
const MAX_STEP_ROUNDS = 100;

/**
 * Runs `step` in rounds until it settles, commits what they leave, and runs what follows a commit (see afterCommit).
 * A round runs the handlers of what changed, exits, updates, enters, then calls, in the order prepareStep gives the
 * nodes, and folds their outcomes (see runRound); the next one runs the handlers of what those folds and the other
 * states' answers changed; the step settles in the round that changes nothing. `caller` says which step it is, and
 * what it carries besides its own (see StepCaller).
 *
 * The handlers see the instances as prepared; the commit, the delegates, the commit handlers and the subscribers see
 * them folded.
 *
 * The step's AbortSignal, which its enter, update and call handlers get, aborts when the step does not commit, whatever
 * kept it from committing, and never once it committed; its listeners run inside the step. Nothing undoes what a
 * handler did, so on the abort it releases what it made in that call; a DisposableBox its outcome carries the engine
 * disposes instead, unless the states committed after hold it. A handler may see one instance twice in one dispatch:
 * in a refused step and again in the failed step after it, in a transition's refused end and again in its failed end,
 * and in a further round after its own outcome's fold changed its arguments. So what it does at once must bear a
 * second call; a release that must happen once waits for the commit in a commit delegate
 * (DelegatingOutcome.onCommit), or is left to the engine through a DisposableBox the state holds.
 *
 * @returns What it committed, with the failed step's refusal; or, refused, nothing committed and what it carried.
 * @throws What a string form throws while its changes are logged (see logChanges), before the commit; the
 *   DisposableBoxes it carried that the committed states do not hold are disposed first.
 */
export function runStep(run: DispatchRun, step: Step, caller: StepCaller): StepOutcome {
  const { target, meta, collector } = run;
  const controller = new AbortController();
  const starting = caller.kind === "temp" ? caller.starting : [];
  const carries = caller.kind === "end" || caller.kind === "failed";
  const stopsAtFailure = caller.kind !== "failed";

  // The end's, then those the outcomes of every round carry, in the order of their calls (see
  // DelegatingOutcome.onCommit); a step that does not commit drops them all unrun.
  const delegates: DelegateCall[] = caller.kind === "end" ? [...caller.delegates] : [];

  // What the step carries, whose DisposableBoxes are disposed when the committed states after it do not hold them: the
  // outcomes with data, those given, then those of every round; and the snapshots, those given, the one the step
  // prepared, then that of every further round, which holds what the round before folded and answered.
  const outcomesWithData: OutcomeWithData[] = carries ? [...caller.outcomesWithData] : [];
  const planned: FlowSnapshot[] = [...(carries ? caller.planned : []), step.to];

  meta.inStep = true;
  try {
    let refusal: Result | null = null;
    let failuresToFold: OutcomeToFold[] = caller.kind === "failed" ? failureOutcomes(step, caller.failure) : [];
    let round = step;
    let to: FlowSnapshot;
    for (let rounds = 1; ; rounds++) {
      const recorded = run.outcomes.length;
      const ran = runRound(
        run,
        step.from,
        round,
        failuresToFold,
        stopsAtFailure,
        starting.map((t) => t.declared),
        controller.signal,
        delegates,
      );
      outcomesWithData.push(...ran.outcomesWithData);

      // Settled: the round folded nothing and no other state answered, so it left what its handlers saw. A fold always
      // gives its node a new instance, even of equal props, so a step settles in the round after its last fold, where
      // no handler's arguments changed and no handler ran.
      const settled = ran.answered === round.to;
      const outOfRounds = !settled && rounds === MAX_STEP_ROUNDS;
      let failed = ran.failure;
      if (outOfRounds) {
        const last = run.outcomes.slice(recorded).map(({ handler, path }) => `${handler} on ${path}`);
        const unsettled = Verdict.error(
          new StateFlowError(
            "SF104",
            `the step did not settle within ${MAX_STEP_ROUNDS} rounds; its last round ran ${last.join(", ")}`,
          ),
        );
        failed = failed === null ? unsettled : failed.merge(unsettled);
      }
      if (failed !== null) {
        refusal = refusal === null ? failed : refusal.merge(failed);
        if (stopsAtFailure) {
          // Refused: nothing after the failure runs and nothing commits; the entry gets the changes the round
          // attempted, and the step returns what it carried, which the failed step after it takes over.
          logChanges(collector, prepareStep(meta, step.from, round.to).changes);

          // Inside the step guard, so a listener can no more dispatch to or dispose the target than a handler can.
          controller.abort();
          return { to: null, refusal, outcomesWithData, planned };
        }
      }
      // Out of rounds, only a failed step gets here: any other was refused above.
      const lastRound = settled || outOfRounds;
      if (lastRound) {
        to = ran.answered;
        break;
      }
      // The next round runs the handlers of what this one changed after its handlers ran: its folds and the other
      // states' answers. A row's fold must return an instance of its node's variant holding the same nested states, so
      // it rebuilds that node and the nodes above it and adds update calls only, on each of them; an answer may also
      // exit and enter.
      round = prepareStep(meta, round.to, ran.answered);
      planned.push(round.to);
      failuresToFold = [];
    }
    // Every node the step changed, with what commits there, undefined where a position empties, and the enter calls,
    // whose commit handlers run: the diff from where the step started to what its rounds left.
    const done = prepareStep(meta, step.from, to);
    logChanges(collector, done.changes);
    applyState(target, meta, done.changes, collector);
    run.changes = done.changes;
    afterCommit(run, done, starting, delegates, planned, outcomesWithData);
    return { to, refusal };
  } catch (err) {
    controller.abort();
    disposeCarried(meta, planned, outcomesWithData, step.from);
    throw err;
  } finally {
    meta.inStep = false;
  }
}

/**
 * What a step does once it committed `done`: the commit delegates `delegates` in the order of the calls whose outcomes
 * carried them, then the commit handlers of the entered nodes in the order of the enter calls; `planned` and
 * `outcomesWithData` are what runStep collected for it. `starting`, the transitions a temp step's dispatch declared,
 * are pending first, so a commit handler that calls sync() or lock() waits for their ends.
 */
function afterCommit(
  run: DispatchRun,
  done: Step,
  starting: readonly Transition[],
  delegates: readonly DelegateCall[],
  planned: readonly FlowSnapshot[],
  outcomesWithData: readonly OutcomeWithData[],
): void {
  const { meta, collector } = run;
  const { from, to } = done;
  meta.pending.push(...starting);
  collector.logEvents(tellCommit(meta, to, done.changes, starting.length > 0));

  // A throw is caught here, as a commit handler's is: in a temp step the transition is pending already.
  for (const { call, name, delegate } of delegates) {
    try {
      delegate();
    } catch (err) {
      collector.logHandler(call.name, "commit", name, Verdict.error(err));
    }
  }

  runCommitHandlers(meta, done.enter, to, collector);

  // The states before the step did not stay either.
  disposeCarried(meta, [from, ...planned], outcomesWithData, to);

  // After the commit, still inside the step guard: a background run's synchronous part, and its signal's abort
  // listeners, can no more dispatch to or dispose the target than a handler can.
  endLeftBackgroundRuns(meta, done);
  restartChangedBackgroundRuns(run, done);
  startEnteredBackgroundRuns(run, done);
}

/**
 * Runs one round of a step that started from `stepFrom`: the exit, update and enter handlers of `round` and the calls
 * its reducers asked for (see runMoment), the fold of `failuresToFold` and of the outcomes with data the update and
 * enter handlers answer into `round.to`, in the order of their calls (see fold in reducers.ts), and the other states'
 * answers to those outcomes (see {@link answerOutcomes}). `declared` are the transitions whose temps the step commits,
 * none in any other step, `signal` the step's AbortSignal, and `delegates` the step's commit delegates, which the
 * handlers' results add to.
 *
 * @returns The round's failure, null when none failed: the first moment's refusal, which stops the round, or the
 *   fold's or an answer's; without `stopsAtFailure`, the merge of all of them. Also the snapshot with the outcomes
 *   folded and the answers composed in, `round.to` itself when nothing changed; and the round's outcomes with data.
 */
function runRound(
  run: DispatchRun,
  stepFrom: FlowSnapshot,
  round: Step,
  failuresToFold: readonly OutcomeToFold[],
  stopsAtFailure: boolean,
  declared: readonly DeclaredAnswer[],
  signal: AbortSignal,
  delegates: DelegateCall[],
): { failure: Result | null; answered: FlowSnapshot; outcomesWithData: OutcomeWithData[] } {
  const outcomesWithData: OutcomeWithData[] = [];
  const refusals: Result[] = [];
  for (const kind of ["exit", "update", "enter", "call"] as const) {
    const refused = runMoment(run, kind, round[kind], round.from, round.to, outcomesWithData, signal, delegates);
    if (refused !== null) {
      refusals.push(refused);
      if (stopsAtFailure) {
        return { failure: refused, answered: round.to, outcomesWithData };
      }
    }
  }
  const folded = fold(round.to, [...failuresToFold, ...outcomesWithData], stopsAtFailure);
  const answered = answerOutcomes(run.meta, stepFrom, folded, stopsAtFailure, declared);
  if (answered.failure !== null) {
    refusals.push(answered.failure);
  }
  return {
    failure: refusals.length > 0 ? mergeResults(refusals) : null,
    answered: answered.snapshot,
    outcomesWithData,
  };
}

/**
 * Takes each outcome with data among `folded.taken`, the outcomes folded into the snapshot a step prepared, as a fact
 * of the flow: the other states' answers to it, which run on `from`, the snapshot the step started from, compose into
 * `folded.snapshot` on top of the answers to the outcomes before it (see {@link answerOutcome}). FAILURE is no outcome:
 * only the failed step's own nodes take it. `declared` are the transitions whose temps the step commits, none in any
 * other step.
 *
 * @returns The snapshot with the answers composed in, frozen, and the failure, null when none failed: the fold's, or
 *   the first outcome whose answers refuse or break a rule, or a DisposableBox rule the composed snapshot breaks (see
 *   {@link findFaceBoxError}); without `stopsAtFailure`, the merge of every failure, with the failed answers left out.
 */
export function answerOutcomes(
  meta: StateFlowMeta,
  from: FlowSnapshot,
  folded: ReturnType<typeof fold>,
  stopsAtFailure: boolean,
  declared: readonly DeclaredAnswer[],
): { snapshot: FlowSnapshot; failure: Result | null } {
  // A failed fold stops the step before any other state takes an outcome; an outcome whose fold failed, which a failed
  // step skipped at its node, is not among `taken` and reaches no other state.
  if (folded.failure !== null && stopsAtFailure) {
    return folded;
  }
  let answered = folded.snapshot;
  const failures = folded.failure === null ? [] : [folded.failure];
  for (const outcome of folded.taken.filter((taken): taken is OutcomeWithData => typeof taken.name === "string")) {
    const composed = answerOutcome(meta, from, answered, outcome, declared);
    if (composed instanceof Result) {
      failures.push(composed);
      if (stopsAtFailure) {
        break;
      }
    } else {
      answered = composed;
    }
  }

  // Not checked where an answer failed, which stops the step anyway, nor where nothing folded: the snapshot is then
  // the one the step prepared, which the plan checked, or at a transition's end reachNext checks. A failed step commits
  // whatever happens, so it is not checked either; nor while no DisposableBox was made: no face can hold one then.
  const boxed =
    !stopsAtFailure || failures.length > 0 || folded.taken.length === 0 || madeDisposableBoxes === 0
      ? null
      : findFaceBoxError(answered, "when the outcomes fold");
  if (boxed !== null) {
    failures.push(boxed);
  }
  return { snapshot: answered, failure: failures.length > 0 ? mergeResults(failures) : null };
}

/**
 * `to` with the answers of the other states to `outcome` (see reduceOutcome) composed in, as a signal's answers compose
 * into its face (see face): each at its node, holding the answers below it, with what it keeps of its node's instance
 * before the step taken from `to`, so a change the step made below the node lands in it (see adopt). `to` itself when
 * no state took the outcome. The reducers ran on `from`, the snapshot the step started from. Returns the reducers'
 * refusal, or an Error when the answers break a rule (see {@link findConflict} and {@link findAnswerError}), so none
 * of them composes.
 */
function answerOutcome(
  meta: StateFlowMeta,
  from: FlowSnapshot,
  to: FlowSnapshot,
  outcome: OutcomeWithData,
  declared: readonly DeclaredAnswer[],
): FlowSnapshot | Result {
  const reduction = reduceOutcome(meta.states, from, outcome, null, meta.reducers, meta.byValue);
  if (reduction instanceof Result) {
    return reduction;
  }
  const broken = findConflict(reduction) ?? findAnswerError(meta, to, outcome, reduction.answers, declared);
  if (broken !== null) {
    return broken;
  }
  // Each answer's node stands in `to` as an instance of the origin it had before the step (findLostChange), so adopt
  // has it to take the step's changes below from. With no answer, `to` itself, the same snapshot.
  return reduction.answers.length === 0
    ? to
    : face(to, reduction.decided, (answer) =>
        adopt(answer.next, answer.before, instanceAt(to, answer.node.path) as StateInstance),
      );
}

/**
 * The rules another state's answers to `outcome` must keep, so that no state is decided twice in one step: an Error for
 * the first answer that breaks one, checked in this order; null when none does. `to` is the snapshot as the step left
 * it so far, `declared` the transitions whose temps the step commits.
 */
function findAnswerError(
  meta: StateFlowMeta,
  to: FlowSnapshot,
  outcome: OutcomeWithData,
  answers: readonly Answer[],
  declared: readonly DeclaredAnswer[],
): Result | null {
  for (const answer of answers) {
    const { node, before, next } = answer;
    const where = `${pathName(node.path)}: the row ${outcome.name} of ${String(before[VARIANT])}`;
    // A node the step, or an earlier outcome's answer, changed already.
    const lost = findLostChange(next, before, instanceAt(to, node.path), node.path);
    if (lost !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF030",
          `${where} answered for ${pathName(lost)}, which this step changes already; two answers would decide one state`,
        ),
      );
    }
    // In a temp step: a node at or below a declaring node that its next or failed builds anew, so that transition's
    // end decides it.
    const declaring = declared.find((d) => !endsHold(d, node.path, before));
    // In any step: the node of a transition still pending, which its own end decides; this also holds at the end of
    // another transition.
    const pending = meta.pending.find((t) => replaces(answer, t.declared.node.path))?.declared;
    const decides = declaring ?? pending;
    if (decides !== undefined) {
      return Verdict.error(
        new StateFlowError(
          "SF031",
          `${where} answered for a node the transition of ${pathName(decides.node.path)} decides at its next or failed; two answers would decide one state`,
        ),
      );
    }
    // While an accepted abort waits: a node one of its answers decides, which its step applies when the wait ends.
    const aborting = meta.aborting?.answers.find((b) => replaces(answer, b.node.path) || replaces(b, node.path));
    if (aborting !== undefined) {
      return Verdict.error(
        new StateFlowError(
          "SF099",
          `${where} answered for a node the waiting abort decides at ${pathName(aborting.node.path)}; two answers would decide one state`,
        ),
      );
    }
    // A node left in a transitional variant, which commits only as a temp.
    const left = findTransitional(before, next, node.path, true);
    if (left !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF032",
          `${where} would leave ${pathName(left)} in a transitional variant, which commits only as the temp of a declared transition`,
        ),
      );
    }
    // An asynchronous variant entered, which only a declared transition's next enters.
    const entered = findAsynchronousEntry(before, next, node.path);
    if (entered !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF033",
          `${where}: ${entering(entered)}, whose entry is asynchronous; declare a transition`,
        ),
      );
    }
  }
  return null;
}

/**
 * Whether the ends of `declared`, its next and its failed, keep `before`, the instance of the node at `path` before the
 * temp step, as the temp does, when `path` is the declaring node or below it; true for a node elsewhere. The end puts
 * what the temp step committed in the place of what the ends keep (see adoptAt in plan.ts), so another state's answer
 * there commits at the end too; a node an end builds anew is that end's decision, as for the answers of the
 * transition's own signal.
 */
function endsHold(declared: DeclaredAnswer, path: Path, before: StateInstance): boolean {
  const below = path.positions.slice(declared.node.path.positions.length);
  return (
    !within(path, declared.node.path) || [declared.next, declared.failed].every((end) => heldAt(end, below) === before)
  );
}

/**
 * Adds a step's changes to its entry: as the step prepared them when it committed nothing, or as it committed them,
 * with the outcomes with data folded in, so the entry matches its finalStates.
 */
function logChanges(collector: ResultCollector, changes: StateChange[]): void {
  for (const change of changes) {
    collector.logStateChange(change.stateName, change.old, change.next);
  }
}

/**
 * Runs every handler of one moment of a step on `snapshot`, the snapshot the round prepared: for each call in its
 * order, its variant's declared handlers of the moment in the order it declares them (see {@link declaredFor}). Each
 * result is logged and its outcome recorded in `run.outcomes`; the outcomes with data go to `outcomesWithData` and the
 * commit delegates the outcomes carry, whatever their kind, to `delegates`, in the order of the calls.
 *
 * @returns The merge of the failures among the results, in their order (a Rejected, or an Error, which a throw
 *   becomes; see Result.merge), which refuses the step; null when none failed. The moment's other handlers run anyway,
 *   and an Ignored refuses nothing.
 */
function runMoment(
  run: DispatchRun,
  kind: "exit" | "update" | "enter" | "call",
  calls: ReadonlyArray<HandlerCall & { asked?: AskedCall }>,
  seen: FlowSnapshot,
  snapshot: FlowSnapshot,
  outcomesWithData: OutcomeWithData[],
  signal: AbortSignal,
  delegates: DelegateCall[],
): Result | null {
  const { target, meta, collector } = run;
  const results: Result[] = [];

  // An exit handler releases and makes nothing, so it gets no signal; the others get the step's (see Implementation).
  const stepSignal = kind === "exit" ? undefined : signal;

  for (const call of calls) {
    const variant = call.instance[VARIANT];
    // Only the call moment's calls carry `asked` (see Step.call): the one handler each runs, with the arguments its
    // reducer passed, when it has an implementation.
    const { asked } = call;
    const handlers = declaredFor(meta, variant, kind, call.name).filter(
      (declared) => asked === undefined || declared.ref === asked.handler,
    );
    for (const declared of handlers) {
      const { ref } = declared;
      const name = ref.id;
      let answered: unknown;
      let result: Result;
      try {
        const args = asked?.args ?? argsOf(declared.spec, call.instance, call, snapshot);
        // An update handler runs only when its arguments changed since `seen`, the snapshot its handlers last ran on:
        // where the step started, or what the round before ran on, so what a fold changed since counts. Otherwise it is
        // not called, logged or recorded.
        if (
          declared.spec.on === "update" &&
          !argsChanged(declared.spec, call, instanceAt(seen, call.path) as StateInstance, () => args)
        ) {
          continue;
        }
        answered = callDeclared(declared, args, stepSignal);
        result = stepResult(answered, name);
      } catch (err) {
        // Verdict.error gives any thrown value a string form, so logging the result cannot throw.
        result = Verdict.error(err);
      }
      collector.logHandler(call.name, kind, name, result);
      taps.size > 0 && tellTaps(meta, (tap) => tap.handled(target, kind, call, result));
      run.outcomes.push(...stepRecords(ref, call, answered as Outcome | typeof noOutcome, result));
      if (result instanceof HandlerResult) {
        if (result.named !== null) {
          outcomesWithData.push({ call, name: result.named.name, data: result.named.data });
        }
        delegates.push(...result.delegates.map((delegate) => ({ call, name, delegate })));
      }

      // Tagged so that, when this result refuses the step, the dispatch's result names its handler and the node.
      // A copy is tagged: the handler's own result may be a constant that other handlers return too.
      results.push(result.copy().withHandlerName(name).withStateUpdating(`${kind} ${call.name}`));
    }
  }
  const failures = results.filter((result) => result.in(ResultKind.Rejected, ResultKind.Error));
  return failures.length > 0 ? mergeResults(failures) : null;
}

/**
 * The arguments the builder of `spec`, a handler that runs in a step, makes from `instance`, an instance of the node of
 * `call`, and a reducer's ctx on `snapshot` (the node's parent there, its key), in reducer scope, so the builder reads
 * the instance and the snapshot and nothing else, as a reducer does; an update handler's from the node alone (see
 * nodeArgs). A throw goes to the caller.
 */
export function argsOf(spec: HandlerSpec, instance: StateInstance, call: HandlerCall, snapshot: FlowSnapshot): object {
  if (spec.on === "update") {
    return nodeArgs(spec, instance, call);
  }
  const parentPath = above(call.path);
  const parent = parentPath === undefined ? undefined : instanceAt(snapshot, parentPath);
  // runMoment passes a call's own arguments and never builds them here, and a background handler's are built by
  // nodeArgs (see startBackgroundRun), so `spec` is another moment's.
  const built = spec as Exclude<HandlerSpec, CallSpec | BackgroundSpec>;
  return runInReducer(() => built.args(instance, reducerContext(snapshot, parent, call.key)));
}

/**
 * The arguments the builder of `spec`, an update or a background handler, makes from `instance`, an instance of the
 * node of `call`, and the node's key, in reducer scope: from the node alone, so they change only where the node does
 * (see UpdateSpec). A throw goes to the caller.
 */
export function nodeArgs(spec: UpdateSpec | BackgroundSpec, instance: StateInstance, call: HandlerCall): object {
  return runInReducer(() => spec.args(instance, { key: call.key }));
}

/**
 * Whether the builder of `spec`, an update or a background handler, makes other arguments from `before`, the node of
 * `call` as its handlers last saw it, than `after` builds from its new instance, compared by value (see sameProps).
 * `after` runs inside the check, so a throw from either side cannot show they are the same and counts as a change: the
 * handler then runs, or starts, on the new instance, where a throw is its Error.
 */
export function argsChanged(
  spec: UpdateSpec | BackgroundSpec,
  call: HandlerCall,
  before: StateInstance,
  after: () => object,
): boolean {
  try {
    return !sameProps(nodeArgs(spec, before, call), after());
  } catch {
    return true;
  }
}

/**
 * Calls the implementation of `declared` with `args` (see {@link argsOf}), the answer factories of its outcomes and
 * `signal`, which an exit and a commit handler do not get. Returns what the implementation returned; a throw goes to
 * the caller.
 */
export function callDeclared(
  { ref, spec, implementation }: Declared,
  args: object,
  signal: AbortSignal | undefined,
): unknown {
  const answer = answersOf(ref.id, spec.outcomes);
  return implementation(args, signal === undefined ? { answer } : { answer, signal });
}

/** The record of `answered`, the outcome the declared handler `ref` answered on the node of `call`, which its step took
 * as `result`, in a list of none or one: one of kind error when `result` is an Error (the handler or its builder threw,
 * or its answer was refused), none for {@link noOutcome}, which names no outcome, and otherwise one of the outcome. */
export function stepRecords(
  ref: HandlerRef,
  call: HandlerCall,
  answered: Outcome | typeof noOutcome,
  result: Result,
): OutcomeRecord[] {
  if (result.kind === ResultKind.Error) {
    return [errorRecord(ref, call, result.error)];
  }
  return isNoOutcome(answered) ? [] : [recordOf(ref, call, answered)];
}

/** The record of the declared handler `ref` on the node of `call`, with its `kind`, `name`, `reason` and `data`, as a
 * send's result reports it. */
export function recordOf(
  ref: HandlerRef,
  call: HandlerCall,
  { kind, name, reason, data }: Pick<OutcomeRecord, "kind" | "name" | "reason" | "data">,
): OutcomeRecord {
  return Object.freeze({ handler: ref.id, path: call.name, kind, name, reason, data });
}

/** The engine's record of the declared handler `ref` on the node of `call` that threw `error` (see OutcomeRecord). */
export function errorRecord(ref: HandlerRef, call: HandlerCall, error: unknown): OutcomeRecord {
  return recordOf(ref, call, { kind: "error", name: "error", reason: undefined, data: error });
}

/**
 * Runs the commit handlers of the entered nodes, `calls`, the enter calls of the diff to `snapshot`, the committed one,
 * so each holds the node as committed: in the order its variant declares them, with the arguments their builders make
 * there (see argsOf), each logged as the outcome it answered, which is logged only: the send's result records no commit
 * handler's. None can throw out of here: in a declared transition's temp step they run after the transition is pending,
 * where a throw would leave it with no end.
 */
function runCommitHandlers(
  meta: StateFlowMeta,
  calls: HandlerCall[],
  snapshot: FlowSnapshot,
  collector: ResultCollector,
): void {
  for (const call of calls) {
    const variant = call.instance[VARIANT];
    for (const declared of declaredFor(meta, variant, "commit", call.name)) {
      const name = declared.ref.id;
      let result: Result = Verdict.ok();
      try {
        const returned = callDeclared(declared, argsOf(declared.spec, call.instance, call, snapshot), undefined);
        if (isThenable(returned)) {
          // Not awaited: the step's entry may be delivered before the promise settles, so a rejection can no
          // longer be its handler result.
          Promise.resolve(returned).catch((reason: unknown) => {
            console.error(`[SF/${meta.name}] commit handler ${name} on ${String(variant)} rejected:`, reason);
          });
        } else if (!isNoOutcome(returned)) {
          // A stand-in's noOutcome skips this and keeps the plain OK `result` starts as, as a promise does: a commit
          // handler's result is only logged, where that OK reads as HandlerResult.none() does.
          result = HandlerResult.of(checkedOutcome(returned, name));
        }
      } catch (err) {
        // Verdict.error gives any thrown value a string form, so logging the result cannot throw either.
        result = Verdict.error(err);
      }
      collector.logHandler(call.name, "commit", name, result);
    }
  }
}

/**
 * Commits a step's `changes`, each with what committed at its node (top-level states and nested nodes, in pre-order,
 * the states in the flow's order): sets every top-level state among them on the target, then hands each to the
 * subscribers. Nothing told can break the commit: every state is set before any subscriber runs, and a subscriber's
 * throw is caught where it is called (see emitFlowChanges).
 */
function applyState(target: object, meta: StateFlowMeta, changes: StateChange[], rc: ResultCollector): void {
  for (const { path, next } of changes) {
    if (path.positions.length === 0) {
      Reflect.set(target, path.state, next);
      meta.reducers.delete(path.state);
    }
  }

  // A flow with no subscribers builds no FlowChange.
  if (meta.flowSubscribers.size > 0) {
    emitFlowChanges(
      meta,
      changes.map((change) => buildFlowChange(meta, change, rc)),
    );
  }
}

/**
 * Builds one observation-only change record of a node from its instances before and after the commit, with the signal
 * and the `dispatchOrder` of the entry that `rc` writes for the committing step. A nested node's record has its path.
 */
function buildFlowChange(
  meta: StateFlowMeta,
  { path, stateName, old, next }: StateChange,
  rc: ResultCollector,
): FlowChange {
  // diffNode records a node only where its two sides differ, so one of them is an instance.
  const node = (next ?? old) as StateInstance;
  return {
    flowName: meta.name,
    stateName: String(node[VARIANT][DEF]),
    // A top-level state's change keeps the shape it had before nested nodes had changes of their own. The step's
    // stateName is the node's path as the log names it.
    ...(path.positions.length > 0 ? { path: stateName } : {}),
    prevVariant: old?.[VARIANT][Symbol.toStringTag] ?? "(none)",
    nextVariant: next?.[VARIANT][Symbol.toStringTag] ?? "(none)",
    prev: old,
    next,
    signal: rc.signal,
    dispatchOrder: rc.dispatchOrder,
  };
}

/**
 * Delivers each change to every current subscriber on its own turn of the flow's timers, after the commit.
 * Subscribers are observation-only: a subscriber's throw is reported with console.error and affects neither the
 * dispatch nor the other subscribers, and delivery is re-checked against the live set so a subscriber disposed after
 * scheduling stops receiving.
 */
function emitFlowChanges(meta: StateFlowMeta, changes: FlowChange[]): void {
  const subscribers = [...meta.flowSubscribers];
  for (const change of changes) {
    for (const subscriber of subscribers) {
      meta.deliveries += 1;
      meta.timers.setTimeout(() => {
        meta.deliveries -= 1;

        if (!meta.flowSubscribers.has(subscriber)) {
          return;
        }
        try {
          subscriber(change);
        } catch (err) {
          console.error(`[SF/${meta.name}] subscriber ${subscriber.name} threw:`, err);
        }
      }, 0);
    }
  }
}
