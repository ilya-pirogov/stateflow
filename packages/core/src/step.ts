/**
 * The step, the unit that commits: its rounds of handlers, the fold of their outcomes and the other states' answers to
 * them, the commit and its delivery to the subscribers, what follows it, and the ok and failed paths. flow.ts,
 * transition.ts and abort.ts run steps; background.ts and transition.ts build handler arguments and records with its
 * helpers (argsOf to errorRecord). After a commit, a step tells events.ts and starts and ends background runs.
 */
import { endLeftBackgroundRuns, restartChangedBackgroundRuns, startEnteredBackgroundRuns } from "./background";
import { madeDisposableBoxes } from "./box";
import { disposeCarried } from "./disposal";
import { tellCommit } from "./events";
import { type Declared, declaredFor, stepResult } from "./handlers";
import {
  type DispatchRun,
  type FlowChange,
  type Plan,
  prepareSnapshot,
  type Refused,
  type StateFlowMeta,
  type Step,
  type Transition,
} from "./meta";
import {
  answersOf,
  type BackgroundSpec,
  type CallSpec,
  checkedOutcome,
  type HandlerRef,
  type HandlerSpec,
  noOutcome,
  type Outcome,
  type OutcomeRecord,
  type UpdateSpec,
} from "./outcomes";
import { entering, failedFaceOfAbort, findConflict, findFaceBoxError, prepareStep, replaces } from "./plan";
import { runInReducer } from "./reducer-scope";
import {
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
import { finish } from "./run";
import type { FailureData, FlowSnapshot, StateInstance } from "./state";
import { DEF, FAILURE, OUTCOME_ROWS, VARIANT } from "./symbols";
import { taps, tellTaps } from "./taps";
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
    const stepped = runStep(run, plan.first);
    if (stepped.committed === null) {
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
 * ran on to that face, and takes over what the refused step carried (see {@link runFailedStep}). In a transition's
 * dispatch, its entry is marked failed when that step commits.
 */
export function failPath(run: DispatchRun, plan: Plan, refused: Refused): Result {
  const F = face(plan.C, plan.reduction.decided, (answer) => answer.failed ?? answer.before);
  const { face: failed, ending } = failedFaceOfAbort(run.meta, plan.C, F, run.aborted ?? []);
  const step = prepareStep(run.meta, plan.C, failed);
  if (plan.reduction.declared.length > 0 && step.changes.length > 0) {
    run.collector.setTransition("failed");
  }
  return runFailedStep(run, step, refused, ending ? "aborted" : null);
}

/**
 * Runs `step` as the failed step after `refused`: the step before it, which did not commit, or what ended the
 * transition (see {@link runStep}). It takes over what the refused step carried, so the DisposableBoxes of that step
 * which its own committed states hold stay, and the others are disposed with its own, once, after its commit delegates
 * and commit handlers. When it changes nothing, nothing commits, and they are disposed at once unless the committed
 * states hold them. Its FAILURE data (see {@link FailureData}) takes its kind from `cause` when the timeout or an
 * accepted abort ended a transition, and from the refusal otherwise; its reason and error come from the refusal.
 *
 * @returns The merge of the refusal with the failed step's refusal as an Error: a failed step's handlers and fold
 *   cannot stop its commit, and what they refuse is an Error of the result.
 */
export function runFailedStep(
  run: DispatchRun,
  step: Step,
  refused: Refused,
  cause: "timeout" | "aborted" | null,
): Result {
  const { refusal: failure, outcomesWithData, planned } = refused;
  if (step.changes.length === 0) {
    disposeCarried(run.meta, planned, outcomesWithData, step.from);
    return mergeResults([failure]);
  }
  // A failure is a Rejected, which holds a message, or an Error, which holds an error; a Result gives null for what it
  // does not hold, and `?? undefined` turns a null error into an absent field.
  // One object for every reducer that gets it, frozen, so no reducer changes what the next one reads. The refusal's
  // data is copied and frozen as a signal's payload is, so props that keep it do not freeze the handler's object.
  const data: FailureData = Object.freeze({
    kind: cause ?? (failure.kind === ResultKind.Rejected ? "rejected" : "error"),
    reason: failure.message ?? failure.error?.message,
    error: failure.error ?? undefined,
    ...(failure.outcomeName === undefined ? {} : { outcome: failure.outcomeName }),
    ...(failure.data === undefined ? {} : { data: Object.freeze({ ...failure.data }) }),
  });
  const { refusal } = runStep(run, step, { failure: data, outcomesWithData, planned });
  if (refusal === null) {
    return mergeResults([failure]);
  }
  const asError =
    refusal.kind === ResultKind.Error
      ? refusal
      : Verdict.error(new StateFlowError("SF029", refusal.message ?? String(refusal)));
  return mergeResults([failure, asError]);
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

/** What a step did: committed the snapshot it returns, with any refusal of a floor step; or refused, committing
 * nothing. */
type StepOutcome = { committed: FlowSnapshot; refusal: Result | null } | ({ committed: null } & Refused);

/** A commit delegate (see DelegatingOutcome.onCommit), with the exit, update, enter or transition call and the name of
 * the handler whose result carried it, which the log entry of its throw names. */
type DelegateCall = { call: HandlerCall; name: string; delegate: () => void };

// A step is synchronous, so handlers whose folds keep changing each other's arguments would run rounds forever and
// hang the page; a step not settled after this many rounds is refused (SF104). No known step needs more than a few.
const MAX_STEP_ROUNDS = 100;

/**
 * Runs a prepared step: its exit, update and enter handlers and the calls its reducers asked for (see
 * StateResult.call), the fold of the outcomes with data the update and enter handlers answered into the nodes whose
 * handlers answered them, the answers of the other states that take those outcomes (see {@link answerOutcomes}), and
 * the commit of what that gives; then what follows a commit (see {@link afterCommit}).
 *
 * The handlers of the moments see the instances as the reducers declared them; the commit, the delegates, the commit
 * handlers, the subscribers and the entry's changes see them folded.
 *
 * `outcomesWithData` and `planned` are what the step carries besides its own, whose DisposableBoxes it disposes with
 * its own: at a declared transition's end (see reachNext in transition.ts), its work's outcomes with data and the end's
 * face before they folded in; in a failed step, what the refused step before it carried (see {@link runFailedStep}). At
 * the end, `delegates` are those its work's results carry, which the end step runs before its own handlers' and drops
 * with them when it does not commit. In a temp step, `starting` are the transitions its dispatch declared (see
 * {@link afterCommit}).
 *
 * A fold is a change as another state's answer is: when a round folded an outcome or another state took one, a further
 * round runs the handlers of the nodes they changed, an update handler when its arguments differ from those it saw
 * (see {@link runMoment}), and folds what those handlers answer, which other states may take in turn; the step commits
 * once a round folds nothing and no state answers. Handlers whose outcomes keep changing each other's arguments would
 * never let it commit, so after {@link MAX_STEP_ROUNDS} rounds the step is refused with SF104; a failed step stops its
 * rounds there and commits.
 *
 * A moment's refusal or a fold's or an answer's failure stops the step: nothing after it runs, nothing commits, the
 * entry gets the changes the round attempted, and the step returns what it carried, which the failed step after it
 * takes over. A failed step (`failure` given: the FAILURE data of what refused the step before it, or ended the
 * transition) is a floor, which commits whatever its handlers return instead: every moment runs, every outcome that
 * folds folds, the commit and the commit handlers run, and the refusals come back with what it committed. Its first
 * fold starts with FAILURE (see {@link failureOutcomes}).
 *
 * The update, enter and call handlers of every round get the step's AbortSignal, which aborts when the step does not
 * commit, whatever stopped it, and never once it committed (see Implementation). A throw that stops the step before its
 * commit (a string form, see logChanges) reaches the caller, and no failed step takes over what the step carried: as
 * the signal aborts, the DisposableBoxes the committed states do not hold are disposed. The step is the unit because
 * its rounds commit together or not at all.
 */
export function runStep(
  run: DispatchRun,
  step: Step,
  {
    failure = null,
    starting = [],
    delegates: givenDelegates = [],
    outcomesWithData: givenOutcomesWithData = [],
    planned: givenPlanned = [],
  }: {
    failure?: FailureData | null;
    starting?: readonly Transition[];
    delegates?: readonly DelegateCall[];
    outcomesWithData?: readonly OutcomeWithData[];
    planned?: readonly FlowSnapshot[];
  } = {},
): StepOutcome {
  const { target, meta, collector } = run;
  const floor = failure !== null;
  const controller = new AbortController();

  // The given ones, then those the outcomes of every round carry, in the order of their calls (see
  // DelegatingOutcome.onCommit); a step that does not commit drops them all unrun.
  const delegates: DelegateCall[] = [...givenDelegates];

  // What the step carries, whose DisposableBoxes are disposed when the committed states after it do not hold them: the
  // outcomes with data, those given, then those of every round; and the snapshots, those given, the one the step
  // prepared, then that of every further round, which holds what the round before folded and answered.
  const outcomesWithData: OutcomeWithData[] = [...givenOutcomesWithData];
  const planned: FlowSnapshot[] = [...givenPlanned, step.to];

  meta.inStep = true;
  try {
    let refusal: Result | null = null;
    let failures: OutcomeToFold[] = failure === null ? [] : failureOutcomes(step, failure);
    let round = step;
    let to: FlowSnapshot;
    for (let rounds = 1; ; rounds++) {
      const recorded = run.outcomes.length;
      const ran = runRound(
        run,
        step.from,
        round,
        failures,
        floor,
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
        if (!floor) {
          logChanges(collector, prepareStep(meta, step.from, round.to).changes);

          // Inside the step guard, so a listener can no more dispatch to or dispose the target than a handler can.
          controller.abort();
          return { committed: null, refusal, outcomesWithData, planned };
        }
      }
      // Out of rounds, only a failed step gets here: any other was refused above.
      if (settled || outOfRounds) {
        to = ran.answered;
        break;
      }
      // The next round runs the handlers of what this one changed after its handlers ran: its folds and the other
      // states' answers. A row's fold must return an instance of its node's variant holding the same nested states, so
      // it rebuilds that node and the nodes above it and adds update calls only, on each of them; an answer may also
      // exit and enter.
      round = prepareStep(meta, round.to, ran.answered);
      planned.push(round.to);
      failures = [];
    }
    // Every node the step changed, with what commits there, undefined where a position empties, and the enter calls,
    // whose commit handlers run: the diff from where the step started to what its rounds left.
    const done = prepareStep(meta, step.from, to);
    logChanges(collector, done.changes);
    applyState(target, meta, done.changes, collector);
    run.committed = done.changes;
    afterCommit(run, done, starting, delegates, planned, outcomesWithData);
    return { committed: to, refusal };
  } catch (err) {
    controller.abort();
    disposeCarried(meta, planned, outcomesWithData, step.from);
    throw err;
  } finally {
    meta.inStep = false;
  }
}

/**
 * What a step does once it committed `done`; `delegates`, `planned` and `outcomesWithData` are what runStep collected
 * for it. `starting`, the transitions a temp step's dispatch declared, are pending first, so a commit handler that calls
 * sync() or lock() waits for their ends.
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
 * its reducers asked for, which only the first step of a dispatch or an accepted abort has, in its first round (see
 * askedCalls; prepareStep, which builds every later round and the failed step, asks for none), the fold of `failures`
 * and of the outcomes with data the update and enter handlers answer into `round.to`, in the order of their calls, and
 * the other states' answers to those outcomes, which run on `stepFrom` (see {@link answerOutcomes}). Its update
 * handlers compare their arguments with those built on `round.from`, the snapshot the round before ran its handlers on
 * (see runMoment). `declared` are the transitions whose temps the step commits, none in any other step, `signal` the
 * step's AbortSignal, and `delegates` the step's commit delegates, which the handlers' results add to.
 *
 * @returns The round's failure: outside a floor step, the first moment's refusal, which stops the round, or the fold's
 *   or an answer's; in a floor step, the merge of all of them; null when none failed. Also the target with the outcomes
 *   folded in and the answers composed in, `round.to` itself when nothing folded and no other state took an outcome;
 *   and the outcomes with data the round's handlers answered.
 */
function runRound(
  run: DispatchRun,
  stepFrom: FlowSnapshot,
  round: Step,
  failures: readonly OutcomeToFold[],
  floor: boolean,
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
      if (!floor) {
        return { failure: refused, answered: round.to, outcomesWithData };
      }
    }
  }
  const folded = fold(round.to, [...failures, ...outcomesWithData], floor);
  const answered = answerOutcomes(run.meta, stepFrom, folded, floor, declared);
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
 * of the flow: the other states' answers to it compose into `folded.snapshot` (see {@link answerOutcome}), on top of the
 * answers to the outcomes before it. An outcome whose fold failed, which a floor step skipped at its node, reaches no
 * other state, and FAILURE is no outcome: only the failed step's own nodes take it. `from` is the snapshot the step
 * started from, where those reducers run, and `declared` the transitions whose temps the step commits, none in any
 * other step. An outcome whose answers refuse, or break a rule of the plan, is a failure, as a failed fold is: it
 * stops, and in a floor step, which commits whatever happens, its answers are left out and it is kept. The fold's
 * failure stops before any other state takes an outcome, except in a floor step. Outside a floor step, once the answers
 * composed, a snapshot that holds a DisposableBox in two places, or one the engine disposed, is a failure too (see
 * {@link findFaceBoxError}), so the step is refused before its commit.
 *
 * @returns The snapshot with the answers composed in, frozen, and the failure, the fold's included: the first, or in a
 *   floor step the merge of every failure; null when none failed.
 */
export function answerOutcomes(
  meta: StateFlowMeta,
  from: FlowSnapshot,
  folded: ReturnType<typeof fold>,
  floor: boolean,
  declared: readonly DeclaredAnswer[],
): { snapshot: FlowSnapshot; failure: Result | null } {
  if (folded.failure !== null && !floor) {
    return folded;
  }
  let answered = folded.snapshot;
  const failures = folded.failure === null ? [] : [folded.failure];
  for (const outcome of folded.taken.filter((taken): taken is OutcomeWithData => typeof taken.name === "string")) {
    const composed = answerOutcome(meta, from, answered, outcome, declared);
    if (composed instanceof Result) {
      failures.push(composed);
      if (!floor) {
        break;
      }
    } else {
      answered = composed;
    }
  }

  // Not checked where an answer failed, which stops the step anyway, nor where nothing folded: the snapshot is then
  // the one the step prepared, which the plan checked, or at a transition's end reachNext checks.
  const boxed =
    floor || failures.length > 0 || folded.taken.length === 0 || madeDisposableBoxes === 0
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
 * no state took the outcome. The reducers ran on `from`, the snapshot the step started from.
 *
 * Returns the reducers' refusal, or an Error when the answers break a rule of the plan, checked in this order, so none
 * of them composes: an answer replaced or removed a node whose own reducer answered too (see {@link findConflict}); an
 * answer decides a node that the step, or an earlier outcome's answer, changed already (see findLostChange); in the
 * temp step of `declared`, a node at or below a declaring node that its next or failed does not keep (see {@link endsHold}); it replaces or removes the node of a transition pending while the step runs, at the end of another
 * transition (see {@link replaces}); or, while an accepted abort waits, it decides a node an answer of that abort
 * decides: each would decide one state twice; it leaves a node in a transitional variant; it enters an asynchronous
 * variant, which only a declared transition's next enters.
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
  const conflict = findConflict(reduction);
  if (conflict !== null) {
    return conflict;
  }
  for (const answer of reduction.answers) {
    const { node, before, next } = answer;
    const where = `${pathName(node.path)}: the row ${outcome.name} of ${String(before[VARIANT])}`;
    const lost = findLostChange(next, before, instanceAt(to, node.path), node.path);
    if (lost !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF030",
          `${where} answered for ${pathName(lost)}, which this step changes already; two answers would decide one state`,
        ),
      );
    }
    // In a temp step: a node that a declaring node's next or failed builds anew, so that transition's end decides it.
    const declaring = declared.find((d) => !endsHold(d, node.path, before));
    // In any step: the node of a transition still pending, which its own end decides.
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
    const left = findTransitional(before, next, node.path, true);
    if (left !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF032",
          `${where} would leave ${pathName(left)} in a transitional variant, which commits only as the temp of a declared transition`,
        ),
      );
    }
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
  // Each answer's node stands in `to` as an instance of the origin it had before the step (findLostChange), so adopt
  // has it to take the step's changes below from. With no answer, `to` itself, the same snapshot.
  return reduction.answers.length === 0
    ? to
    : face(to, reduction.decided, (answer) =>
        adopt(answer.next, answer.before, instanceAt(to, answer.node.path) as StateInstance),
      );
}

/**
 * Whether the ends of `declared`, its next and its failed, keep `x`, the instance of the node at `path` before the temp
 * step, as the temp does, when `path` is the declaring node or below it; true for a node elsewhere. The end puts what
 * the temp step committed in the place of what the ends keep (see adoptAt in plan.ts), so another state's answer there
 * commits at the end too; a node an end builds anew is that end's decision, as for the answers of the transition's own
 * signal.
 */
function endsHold(declared: DeclaredAnswer, path: Path, x: StateInstance): boolean {
  const below = path.positions.slice(declared.node.path.positions.length);
  return !within(path, declared.node.path) || [declared.next, declared.failed].every((end) => heldAt(end, below) === x);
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
 * Runs every handler of one moment of a step.
 * - Order: the calls in their order (see {@link prepareStep}); for each call, its variant's declared handlers of the
 *   moment in the order it declares them (see {@link declaredFor}). At the call moment, each call runs the one handler
 *   its reducer asked for, with the arguments it passed, if it has an implementation.
 * - What each gets: an update, enter or call handler gets `signal`, the step's AbortSignal, in its tools; an exit
 *   handler gets none.
 * - Which run: all of them; an update handler only when its arguments changed: when what its builder makes from the
 *   new instance and from the node's instance in `seen` differ (see {@link argsChanged}). Otherwise it is not called,
 *   logged or recorded. `seen` is the snapshot the round started from: where the step started, or what the round before
 *   ran its handlers on, so it holds each node as its handlers last saw it, and what a fold changed since counts.
 * - What is collected: each handler's result is logged and its outcome recorded in `run.outcomes`; the outcomes with
 *   data go to `outcomesWithData` with their calls, and the commit delegates the outcomes carry, whatever their kind,
 *   to `delegates`, in the order of the calls.
 * - What it returns: the merge, in that order, of the failures among the results (a Rejected, or an Error, which a
 *   throw becomes; see Result.merge), which refuses the step, or null when none failed. The moment's other handlers run
 *   anyway, and an Ignored refuses nothing.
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

  // An exit handler releases and makes nothing, so it gets no signal (see Implementation).
  const stepSignal = kind === "exit" ? undefined : signal;

  for (const call of calls) {
    const variant = call.instance[VARIANT];
    // Only the call moment's calls carry `asked` (see Step.call): the one handler each runs, with the arguments its
    // reducer passed.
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
      run.outcomes.push(...stepRecords(ref, call, answered as Outcome, result));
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
 * (see HandlerSpec). A throw goes to the caller.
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
export function stepRecords(ref: HandlerRef, call: HandlerCall, answered: Outcome, result: Result): OutcomeRecord[] {
  if (result.kind === ResultKind.Error) {
    return [errorRecord(ref, call, result.error)];
  }
  // noOutcome is typed apart from every outcome, so no implementation can return it; hence the cast.
  return (answered as unknown) === noOutcome ? [] : [recordOf(ref, call, answered)];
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
        } else {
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
