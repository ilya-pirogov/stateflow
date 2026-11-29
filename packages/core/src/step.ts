/**
 * The step, the unit that commits: its rounds of handlers, the fold of their outcomes and the other states' answers to
 * them, the commit and its delivery to the subscribers, and what follows a commit. runOk runs the step of a dispatch
 * that declares no transition; failPath and runFailedStep run the failed step. transition.ts runs every other step
 * through runStep. background.ts and transition.ts build handler arguments and records with its helpers (argsOf to
 * errorRecord). After a commit, a step tells events.ts and starts and ends background runs.
 *
 * Its words: a run, a plan, an answer, its next, temp and failed states, a declaring node, a face, to adopt, an origin,
 * a step, the failed step and a round (flow.ts); a row and fold (outcomes.ts); a commit delegate
 * (DelegatingOutcome.onCommit in outcomes.ts); the step guard (StateFlowMeta.inStep in meta.ts).
 *
 * A step settles in the round that changes nothing. It works with three snapshots:
 * - stepStart: what the step started from. The other states' rows that answer an outcome run on it, and the commit is
 *   the diff from it.
 * - lastRoundSeen: what the round before ran its handlers on; stepStart in the first round. An update handler runs
 *   only when its arguments changed since then.
 * - prepared: what this round prepared, frozen. Its handlers' arguments are built from it, and its outcomes fold into
 *   it.
 */
import { endLeftBackgroundRuns, restartChangedBackgroundRuns, startEnteredBackgroundRuns } from "./background";
import { disposeCarried } from "./disposal";
import { tellCommit } from "./events";
import { type Declared, declaredFor, stepResult } from "./handlers";
import type { ResultCollector } from "./log-entry";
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
  failedFaceOf,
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
  reduceOutcomeInStep,
  reducerContext,
  sameProps,
} from "./reducers";
import { type AskedCall, HandlerResult, mergeResults, Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish } from "./run";
import type { FailureData, FlowSnapshot, StateInstance } from "./state";
import { DEF, FAILURE, FOLD_ROWS, VARIANT } from "./symbols";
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
 * Runs a dispatch whose reducers declared no transition: its first step commits the next states. When a handler
 * refuses that step, the failed step follows in the same entry (see {@link failPath}). Returns the dispatch's result.
 */
export function runOk(run: DispatchRun, plan: Plan): Result {
  let outcome: Result = Verdict.ok();
  try {
    const stepped = runStep(run, plan.first, { kind: "first" });
    if (stepped.to === null) {
      outcome = failPath(run, plan, stepped);
    }
  } catch (err) {
    // The step logs its changes by printing each instance with its state's `.stringRepr()` function. One that throws
    // stops the step before its commit (see logChanges). The throw goes on to the caller; the entry still records it.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    // The states the target has: the next states, the failed step's, or, refused with no failed state, those it had.
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
  return outcome;
}

/**
 * Runs the failed step after `refused`, a refused first or temp step, in the same entry:
 * - Every answer goes to the failed state its reducer declared. An answer with no failed state stays as it was.
 * - The failed step is the diff from the snapshot the reducers ran on to the failedFace (see plan.ts).
 * - In an abort's dispatch, it also ends at its failed state each aborted transition that the failedFace would leave in
 *   a transitional variant (see failedStepFace in plan.ts).
 * - It takes over what the refused step carried (see {@link runFailedStep}).
 * - In a transition's dispatch, the entry is marked failed when the failed step changes something.
 */
export function failPath(run: DispatchRun, plan: Plan, refused: Refused): Result {
  const failedFace = failedFaceOf(plan.committed, plan.reduction);
  // Besides the face, failedStepFace says whether it ended an aborted transition at its failed state. The abort, not
  // the refusal, ended that transition, so FAILURE's data then has the kind "aborted".
  const { face: failed, movedAbortedToFailed } = failedStepFace(run.meta, plan.committed, failedFace, run.aborted);
  const step = prepareStep(run.meta, plan.committed, failed);
  if (plan.reduction.declared.length > 0 && step.changes.length > 0) {
    run.collector.setTransition("failed");
  }
  return runFailedStep(run, step, refused, movedAbortedToFailed ? "aborted" : null);
}

/**
 * Runs `step` as the failed step after `refused`. `refused` is the step before it, which did not commit, or what ended
 * the transition. A failed step differs from every other step:
 * - It never stops at a refusal. Every moment runs, every outcome folds unless its row fails, and its refusals merge.
 * - It commits whatever its handlers answer, also when its rounds do not settle (see MAX_STEP_ROUNDS).
 * - Its first fold starts with FAILURE (see {@link failureOutcomes}). FAILURE's data takes its kind from `failureKind`
 *   when the timeout or an accepted abort ended a transition, and from the refusal otherwise.
 * - It takes over what the refused step carried, and disposes the DisposableBoxes in it that its committed states do
 *   not hold, with its own. When it changes nothing, nothing commits and they are disposed at once.
 *
 * @returns The merge of the refusal with the failed step's own refusal, as an Error.
 */
export function runFailedStep(
  run: DispatchRun,
  step: Step,
  refused: Refused,
  failureKind: "timeout" | "aborted" | null,
): Result {
  const { refusal, outcomesToSweep, snapshotsToSweep } = refused;
  if (step.changes.length === 0) {
    disposeCarried(run.meta, snapshotsToSweep, outcomesToSweep, step.from);
    return mergeResults([refusal]);
  }
  // One object for every reducer that gets it, frozen, so no reducer changes what the next one reads. The refusal's
  // data is copied and frozen as a signal's payload is, so props that keep it do not freeze the handler's object.
  const data: FailureData = Object.freeze({
    kind: failureKind ?? (refusal.kind === ResultKind.Rejected ? "rejected" : "error"),
    // A refusal is a Rejected, which holds a message, or an Error, which holds an error. A Result gives null for what
    // it does not hold, and `?? undefined` turns a null error into undefined: `error` is always a key.
    reason: refusal.message ?? refusal.error?.message,
    error: refusal.error ?? undefined,
    ...(refusal.outcomeName === undefined ? {} : { outcome: refusal.outcomeName }),
    ...(refusal.data === undefined ? {} : { data: Object.freeze({ ...refusal.data }) }),
  });
  const { refusal: ownRefusal } = runStep(run, step, {
    kind: "failed",
    failure: data,
    outcomesToSweep,
    snapshotsToSweep,
  });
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
 * FAILURE, with `data`, as an outcome to fold for each node whose variant has a row for it and that the failed step
 * `step` enters or replaces, in the order of the step's calls, updates before enters. Every such node lies inside a
 * failed state that a reducer declared.
 */
function failureOutcomes(step: Step, data: FailureData): OutcomeToFold[] {
  // An update call's node was either replaced by a failed state or only rebuilt around one below it. A replaced node
  // has a new origin, and a rebuilt one keeps its origin (see originOf in tree.ts). An update call's node is there
  // before the step too, so `step.from` holds it.
  const replaced = step.update.filter(
    (call) => originOf(call.instance) !== originOf(instanceAt(step.from, call.path) as StateInstance),
  );
  return [...replaced, ...step.enter].flatMap((call) =>
    FAILURE in call.instance[VARIANT][FOLD_ROWS] ? [{ call, name: FAILURE, data }] : [],
  );
}

/**
 * What a refused step carried besides its refusal, which the failed step after it takes over (see runFailedStep): the
 * outcomes with data its handlers answered, and the snapshots it planned. They are kept only so the failed step
 * disposes their DisposableBoxes with its own. Both are empty where no step ran, or where the step threw and disposed
 * them itself. runStep returns it; reachNext and reachEnd in transition.ts build it for a transition's failed end.
 */
export type Refused = {
  refusal: Result;
  outcomesToSweep: readonly OutcomeWithData[];
  snapshotsToSweep: readonly FlowSnapshot[];
};

/** What a step did: committed `to`, with the failed step's refusal; or refused, committing nothing (`to` null). */
type StepOutcome = { to: FlowSnapshot; refusal: Result | null } | ({ to: null } & Refused);

/** A commit delegate (see DelegatingOutcome.onCommit), with the exit, update, enter or transition call and the name of
 * the handler whose result carried it. The log entry of its throw names them. */
type DelegateCall = { call: HandlerCall; name: string; delegate: () => void };

/**
 * Which step runStep runs, as its caller says, with what that caller hands it besides the step:
 * - first: the first step of a dispatch that declares no transition (see runOk).
 * - temp: a declared transition's temp step, with `starting`, the transitions its dispatch declared. They are pending
 *   from its commit on (see runTempStep in transition.ts).
 * - end: a declared transition's end step, with what its work carried: the commit delegates of the work's results,
 *   which run before the step's own, its outcomes with data, and the end's face as planned (see reachNext in
 *   transition.ts).
 * - failed: a failed step, with its FAILURE data and what the refused step carried (see {@link runFailedStep}).
 */
type StepCaller =
  | { kind: "first" }
  | { kind: "temp"; starting: readonly Transition[] }
  | {
      kind: "end";
      delegates: readonly DelegateCall[];
      outcomesToSweep: readonly OutcomeWithData[];
      snapshotsToSweep: readonly FlowSnapshot[];
    }
  | {
      kind: "failed";
      failure: FailureData;
      outcomesToSweep: readonly OutcomeWithData[];
      snapshotsToSweep: readonly FlowSnapshot[];
    };

// A step is synchronous, so handlers whose folds keep changing each other's arguments would run rounds forever and
// hang the page. A step not settled after this many rounds fails (SF104). No known step needs more than a few.
const MAX_STEP_ROUNDS = 100;

/**
 * Runs `step` in rounds until it settles (see the module's header), commits what they leave, and runs what follows a
 * commit (see afterCommit). A round runs exits, updates, enters, then calls, in the order prepareStep gives the nodes
 * (see runRound). `caller` says which step it is, and what it carries besides its own (see StepCaller).
 *
 * The handlers see the instances as prepared. The commit, the delegates, the commit handlers and the subscribers see
 * them folded.
 *
 * The step's AbortSignal goes to its enter, update and call handlers:
 * - It aborts when the step does not commit, whatever kept it from committing, and never once it committed.
 * - Its listeners run inside the step.
 * - Nothing undoes what a handler did, so on the abort a handler releases what it made in that call. A DisposableBox
 *   its outcome carries the engine disposes instead, unless the states committed after hold it.
 *
 * A handler may see one instance twice in one dispatch: in a refused step and again in the failed step after it; in
 * a transition's refused end and again in its failed end; and in a further round after its own outcome's fold changed
 * its arguments. So what it does at once must bear a second call. A release that must happen once waits for the
 * commit in a commit delegate (DelegatingOutcome.onCommit), or is left to the engine through a DisposableBox the state
 * holds.
 *
 * A fold is a change like a row's answer. So an update handler whose builder reads what its own row writes runs once
 * more, in the next round:
 * - When another state takes its outcome, that run's answer would decide that state a second time, and the step is
 *   refused (SF030, findAnswerError).
 * - A row that changes on every answer what the builder reads (a list it appends to, a counter) never settles. After
 *   MAX_STEP_ROUNDS rounds an ordinary step is refused, and a failed step commits what its last round left (SF104).
 *
 * @returns What it committed, with the failed step's refusal; or, refused, nothing committed and what it carried.
 * @throws What a state's `.stringRepr()` function throws while the step logs its changes (see logChanges), before the
 *   commit. The DisposableBoxes it carried that the committed states do not hold are disposed first.
 */
export function runStep(run: DispatchRun, step: Step, caller: StepCaller): StepOutcome {
  const { target, meta, collector } = run;
  const controller = new AbortController();
  const stepStart = step.from;
  const starting = caller.kind === "temp" ? caller.starting : [];
  const stopsAtFailure = caller.kind !== "failed";

  // The end's, then those the outcomes of every round carry, in the order of their calls (see
  // DelegatingOutcome.onCommit). A step that does not commit drops them all unrun.
  const delegates: DelegateCall[] = caller.kind === "end" ? [...caller.delegates] : [];

  // Kept only to dispose their DisposableBoxes where the states committed after the step do not hold them:
  // - outcomesToSweep: the outcomes with data the caller hands over, then those of every round;
  // - snapshotsToSweep: the snapshots the caller hands over, the one the step prepared, then that of every further
  //   round, which holds what the round before folded and answered.
  // A failed step takes them over from the refused step, an end from its transition's work; the others start with
  // none.
  const handedOver =
    caller.kind === "end" || caller.kind === "failed" ? caller : { outcomesToSweep: [], snapshotsToSweep: [] };
  const outcomesToSweep: OutcomeWithData[] = [...handedOver.outcomesToSweep];
  const snapshotsToSweep: FlowSnapshot[] = [...handedOver.snapshotsToSweep, step.to];

  meta.inStep = true;
  try {
    let refusal: Result | null = null;
    let failuresToFold: OutcomeToFold[] = caller.kind === "failed" ? failureOutcomes(step, caller.failure) : [];
    let roundStep = step;
    let toCommit: FlowSnapshot;
    for (let roundNumber = 1; ; roundNumber++) {
      const { from: lastRoundSeen, to: prepared } = roundStep;
      const recorded = run.outcomes.length;
      const ran = runRound(run, {
        stepStart,
        lastRoundSeen,
        prepared,
        calls: roundStep,
        failuresToFold,
        stopsAtFailure,
        declared: starting.map((t) => t.declared),
        signal: controller.signal,
        delegates,
      });
      outcomesToSweep.push(...ran.outcomesWithData);

      // Identity, not equal props: fold and answerOutcomes return the snapshot they were given when nothing folded and
      // no other state answered. A fold always gives its node a new instance, even of equal props, so a step settles
      // in the round after its last fold, where no handler's arguments changed and no handler ran.
      const nothingChanged = ran.answered === prepared;
      // A step whose rounds do not settle fails: an ordinary step is refused like any failure, and a failed step
      // commits what its last round left.
      const outOfRounds = !nothingChanged && roundNumber === MAX_STEP_ROUNDS;
      let failure = ran.failure;
      if (outOfRounds) {
        const last = run.outcomes.slice(recorded).map(({ handler, path }) => `${handler} on ${path}`);
        const unsettled = Verdict.error(
          new StateFlowError(
            "SF104",
            `the step did not settle within ${MAX_STEP_ROUNDS} rounds; its last round ran ${last.join(", ")}`,
          ),
        );
        failure = failure === null ? unsettled : failure.merge(unsettled);
      }

      if (failure !== null) {
        refusal = refusal === null ? failure : refusal.merge(failure);
        if (stopsAtFailure) {
          return refuseStep(run, controller, stepStart, prepared, { refusal, outcomesToSweep, snapshotsToSweep });
        }
      }

      if (nothingChanged || outOfRounds) {
        toCommit = ran.answered;
        break;
      }
      // The next round runs the handlers of what this round's folds and the other states' answers changed. A row's
      // fold keeps its node's variant and nested states, so it rebuilds that node and the nodes above it, which get
      // update calls only. An answer may also exit and enter.
      roundStep = prepareStep(meta, prepared, ran.answered);
      snapshotsToSweep.push(roundStep.to);
      failuresToFold = [];
    }
    // The diff from stepStart to what the rounds left: every node the step changed, with what commits there (undefined
    // where a position empties), and the enter calls, whose commit handlers run.
    const done = prepareStep(meta, stepStart, toCommit);
    logChanges(collector, done.changes);
    applyState(target, meta, done.changes, collector);
    run.changes = done.changes;
    afterCommit(run, done, starting, delegates, snapshotsToSweep, outcomesToSweep);
    return { to: toCommit, refusal };
  } catch (err) {
    controller.abort();
    disposeCarried(meta, snapshotsToSweep, outcomesToSweep, stepStart);
    throw err;
  } finally {
    meta.inStep = false;
  }
}

/**
 * Refuses an ordinary step that failed in a round: nothing after the failure runs and nothing commits.
 * - The entry gets the changes the round attempted, from `stepStart` to `attempted`.
 * - The step's AbortSignal aborts, inside the step guard, so a listener of the signal can no more dispatch to or
 *   dispose the target than a handler can.
 *
 * @returns The refused step's outcome: `refused`, what it carried, which the failed step after it takes over.
 */
function refuseStep(
  run: DispatchRun,
  controller: AbortController,
  stepStart: FlowSnapshot,
  attempted: FlowSnapshot,
  refused: Refused,
): StepOutcome {
  logChanges(run.collector, prepareStep(run.meta, stepStart, attempted).changes);
  controller.abort();
  return { to: null, ...refused };
}

/**
 * What a step does once it committed `done`:
 * - `starting`, the transitions a temp step's dispatch declared, become pending first, so a commit handler that calls
 *   sync() or lock() waits for their ends;
 * - the events are told (see tellCommit in events.ts);
 * - the commit delegates run, in the order of the calls whose outcomes carried them;
 * - the commit handlers of the entered nodes run, in the order of the enter calls;
 * - the DisposableBoxes of `snapshotsToSweep` and `outcomesToSweep` are disposed where the committed states do not
 *   hold them;
 * - the background runs end, restart and start (see background.ts).
 */
function afterCommit(
  run: DispatchRun,
  done: Step,
  starting: readonly Transition[],
  delegates: readonly DelegateCall[],
  snapshotsToSweep: readonly FlowSnapshot[],
  outcomesToSweep: readonly OutcomeWithData[],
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
  disposeCarried(meta, [from, ...snapshotsToSweep], outcomesToSweep, to);

  // After the commit, still inside the step guard: a background run's synchronous part, and its signal's abort
  // listeners, can no more dispatch to or dispose the target than a handler can.
  endLeftBackgroundRuns(meta, done);
  restartChangedBackgroundRuns(run, done);
  startEnteredBackgroundRuns(run, done);
}

/** What runStep hands runRound for one round (see the step's three snapshots in the module's header). */
type RoundInput = {
  stepStart: FlowSnapshot;
  lastRoundSeen: FlowSnapshot;
  prepared: FlowSnapshot;
  /** The round's handler calls, prepared from lastRoundSeen to prepared. */
  calls: Pick<Step, "exit" | "update" | "enter" | "call">;
  /** FAILURE for the nodes of a failed step, in its first round; empty in every other round. */
  failuresToFold: readonly OutcomeToFold[];
  /** False in a failed step only: it runs on past every failure. */
  stopsAtFailure: boolean;
  /** The transitions whose temp states the step commits; none in any other step. */
  declared: readonly DeclaredAnswer[];
  signal: AbortSignal;
  /** The step's commit delegates, which the handlers' results add to. */
  delegates: DelegateCall[];
};

/**
 * Runs one round of a step:
 * - the exit, update and enter handlers of `calls` and the calls its reducers asked for (see runMoment);
 * - the fold of `failuresToFold` and of the outcomes with data that the update and enter handlers answer, into
 *   prepared, in the order of their calls (see fold in reducers.ts);
 * - the other states' answers to those outcomes (see {@link answerOutcomes}).
 *
 * @returns
 *   - `failure`: null when none failed. Otherwise the first moment's refusal, which stops the round, or the fold's or
 *     an answer's. Without `stopsAtFailure`, the merge of all of them.
 *   - `answered`: prepared with the outcomes folded and the answers composed in. Prepared itself when nothing changed,
 *     and when a moment's refusal stopped the round.
 *   - `outcomesWithData`: the round's outcomes with data.
 */
function runRound(
  run: DispatchRun,
  {
    stepStart,
    lastRoundSeen,
    prepared,
    calls,
    failuresToFold,
    stopsAtFailure,
    declared,
    signal,
    delegates,
  }: RoundInput,
): { failure: Result | null; answered: FlowSnapshot; outcomesWithData: OutcomeWithData[] } {
  const outcomesWithData: OutcomeWithData[] = [];
  const refusals: Result[] = [];
  for (const kind of ["exit", "update", "enter", "call"] as const) {
    const refused = runMoment(run, kind, calls[kind], lastRoundSeen, prepared, outcomesWithData, signal, delegates);
    if (refused !== null) {
      refusals.push(refused);
      if (stopsAtFailure) {
        return { failure: refused, answered: prepared, outcomesWithData };
      }
    }
  }
  const folded = fold(prepared, [...failuresToFold, ...outcomesWithData], stopsAtFailure);
  const answered = answerOutcomes(run.meta, stepStart, folded, stopsAtFailure, declared);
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
 * Lets the other states answer each outcome with data among `folded.taken`, the outcomes folded into the snapshot a
 * step prepared. Their rows run on `stepStart`. Their answers compose into `folded.snapshot`, on top of the answers to
 * the outcomes before it (see {@link answerOutcome}). FAILURE is no outcome: only the failed step's own nodes take it.
 * `declared` are the transitions whose temp states the step commits; none in any other step.
 * When no other state answered, it returns `folded.snapshot` itself.
 *
 * @returns The snapshot with the answers composed in, frozen, and the failure, null when none failed. The failure is
 *   the fold's, or that of the first outcome whose answers refuse or break a rule, or a DisposableBox rule the composed
 *   snapshot breaks (see {@link findFaceBoxError}). Without `stopsAtFailure` it is the merge of every failure, and the
 *   failed answers are left out.
 */
export function answerOutcomes(
  meta: StateFlowMeta,
  stepStart: FlowSnapshot,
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
  // Other states take no FAILURE: it folds only into the failed step's own nodes. Its name is the one symbol among
  // the outcomes' names.
  for (const outcome of folded.taken.filter((taken): taken is OutcomeWithData => typeof taken.name === "string")) {
    const composed = answerOutcome(meta, stepStart, answered, outcome, declared);
    if (composed instanceof Result) {
      failures.push(composed);
      if (stopsAtFailure) {
        break;
      }
    } else {
      answered = composed;
    }
  }

  // Checked only where it can matter:
  // - in a step that stops at a failure: a failed step commits whatever happens;
  // - where nothing failed: a failure stops the step anyway;
  // - where something folded: otherwise the snapshot is the one the step prepared, which the plan checked, or which
  //   reachNext checks at a transition's end.
  const mustCheckBoxes = stopsAtFailure && failures.length === 0 && folded.taken.length > 0;
  const boxed = mustCheckBoxes ? findFaceBoxError(answered, "when the outcomes fold") : null;
  if (boxed !== null) {
    failures.push(boxed);
  }
  return { snapshot: answered, failure: failures.length > 0 ? mergeResults(failures) : null };
}

/**
 * `to` with the other states' answers to `outcome` (see reduceOutcomeInStep) composed in, as a signal's answers
 * compose into its face (see face). Each answer stands at its node and holds the answers below it. What it keeps of
 * its node's instance before the step is taken from `to`, so a change the step made below the node lands in it (see
 * adopt). The rows ran on `stepStart`.
 *
 * @returns `to` itself when no state took the outcome. The rows' refusal, or an Error when the answers break a rule
 *   (see {@link findConflict} and {@link findAnswerError}), so that none of them composes.
 */
function answerOutcome(
  meta: StateFlowMeta,
  stepStart: FlowSnapshot,
  to: FlowSnapshot,
  outcome: OutcomeWithData,
  declared: readonly DeclaredAnswer[],
): FlowSnapshot | Result {
  const reduction = reduceOutcomeInStep(meta.states, stepStart, outcome, meta.reducers, meta.byValue);
  if (reduction instanceof Result) {
    return reduction;
  }
  const broken = findConflict(reduction) ?? findAnswerError(meta, to, outcome, reduction.answers, declared);
  if (broken !== null) {
    return broken;
  }
  // Each answer's node stands in `to` as an instance of the origin it had before the step (findLostChange), so adopt
  // has it to take the step's changes below from.
  return reduction.answers.length === 0
    ? to
    : face(to, reduction.decided, (answer) =>
        adopt(answer.next, answer.before, instanceAt(to, answer.node.path) as StateInstance),
      );
}

/**
 * The rules another state's answers to `outcome` must keep, so that no state is decided twice in one step. `to` is the
 * snapshot as the step left it so far; `declared` are the transitions whose temp states the step commits.
 *
 * @returns An Error for the first answer that breaks a rule, checked in the order below; null when none does.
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
    // In a temp step: a node that an end of a declared transition rebuilds, which that end decides.
    const declaring = declared.find((d) => endRebuilds(d, node.path, before));
    // In any step, the end of another transition included: the node of a transition still pending, which its own end
    // decides.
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
    // A node left in a transitional variant, which commits only as a temp state. What the answer keeps of `before` is
    // not looked at: adopt puts the step's own version there.
    const skipKeptNodes = true;
    const left = findTransitional(before, next, node.path, skipKeptNodes);
    if (left !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF032",
          `${where} would leave ${pathName(left)} in a transitional variant, which commits only as the temp of a declared transition`,
        ),
      );
    }
    // An asynchronous variant entered, which only a declared transition's next state enters.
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
 * Whether an end of `declared`, its next state or its failed state, holds another instance at `path` than `before`,
 * the node there before the temp step. Such an end rebuilds the node and decides it. For example, `audio` declares
 * the temp state muting and the next state muted, which holds a new `audio.knob`: a row of `audio.knob` may not answer
 * in the temp step.
 */
function endRebuilds(declared: DeclaredAnswer, path: Path, before: StateInstance): boolean {
  if (!within(path, declared.node.path)) {
    return false;
  }
  const below = path.positions.slice(declared.node.path.positions.length);
  return [declared.next, declared.failed].some((end) => heldAt(end, below) !== before);
}

/**
 * Adds a step's changes to its entry: as the step prepared them when it committed nothing, or as it committed them,
 * with the outcomes folded in, so the entry matches its finalStates. Each instance is printed with its state's
 * `.stringRepr()` function, whose throw goes to the caller.
 */
function logChanges(collector: ResultCollector, changes: StateChange[]): void {
  for (const change of changes) {
    collector.logStateChange(change.stateName, change.old, change.next);
  }
}

/**
 * Runs every handler of one moment of a round on `prepared`: for each call in its order, its variant's declared
 * handlers of the moment in the order it declares them (see {@link declaredFor}). The contract of each moment is at its
 * type (EnterSpec to CallSpec in outcomes.ts).
 * - Each result is logged, and its outcome recorded in `run.outcomes`.
 * - The outcomes with data go to `outcomesWithData`, in the order of the calls.
 * - The commit delegates the outcomes carry, whatever their kind, go to `delegates`, in the order of the calls.
 *
 * @returns The merge of the failures among the results, in their order, which refuses the step; null when none failed.
 *   A failure is a Rejected, or an Error, which a throw becomes (see Result.merge). The moment's other handlers run
 *   anyway, and an Ignored refuses nothing.
 */
function runMoment(
  run: DispatchRun,
  kind: "exit" | "update" | "enter" | "call",
  calls: ReadonlyArray<HandlerCall & { asked?: AskedCall }>,
  lastRoundSeen: FlowSnapshot,
  prepared: FlowSnapshot,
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
        const args = asked?.args ?? argsOf(declared.spec, call.instance, call, prepared);
        // An update handler runs only when its arguments changed since lastRoundSeen, so what a fold changed counts.
        // Otherwise it is not called, logged or recorded.
        if (
          declared.spec.on === "update" &&
          !argsChanged(declared.spec, call, instanceAt(lastRoundSeen, call.path) as StateInstance, () => args)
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
 * `call`, and from a reducer's ctx on `snapshot`: the node's parent there, and its key. The builder runs in reducer
 * scope, so it reads the instance and the snapshot and nothing else, as a reducer does. An update handler's builder
 * gets the node alone (see nodeArgs). A throw goes to the caller.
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
 * The arguments the builder of `spec`, an update or a background handler, makes in reducer scope from `instance`, an
 * instance of the node of `call`, and the node's key. They come from the node alone, so they change only where the
 * node does (see UpdateSpec). A throw goes to the caller.
 */
export function nodeArgs(spec: UpdateSpec | BackgroundSpec, instance: StateInstance, call: HandlerCall): object {
  return runInReducer(() => spec.args(instance, { key: call.key }));
}

/**
 * Whether the builder of `spec`, an update or a background handler, makes other arguments from `before`, the node of
 * `call` as its handlers last saw it, than `after` gives for its new instance, compared by value (see sameProps).
 * A throw from either side counts as a change: the handler then runs, or starts, on the new instance, where the throw
 * is its Error. `after` is a function for restartChangedBackgroundRuns (background.ts), which builds the new arguments
 * inside this check; runMoment built them already.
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
 * Calls the implementation of `declared` with `args` (see {@link argsOf}), the answer factories of its outcomes, and
 * `signal`, which an exit and a commit handler do not get. Returns what the implementation returned. A throw goes to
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

/**
 * The records of `answered`, the outcome the declared handler `ref` answered on the node of `call`, which its step took
 * as `result`:
 * - one of kind error when `result` is an Error: the handler or its builder threw, or its answer was refused;
 * - none for {@link noOutcome}, which names no outcome;
 * - otherwise one of the outcome.
 */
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
 * Runs the commit handlers of the entered nodes. `calls` are the enter calls of the diff to `snapshot`, the committed
 * snapshot, so each holds its node as committed. Each node's handlers run in the order its variant declares them, with
 * the arguments their builders make there (see argsOf). The outcome each answers is logged only: the send's result
 * records no commit handler's. None can throw out of here: in a declared transition's temp step they run after the
 * transition is pending, where a throw would leave it with no end.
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
 * Commits a step's `changes`, each with what committed at its node: top-level states and nested nodes, in pre-order,
 * the states in the flow's order. It sets every top-level state among them on the target, then hands each change to
 * the subscribers. Nothing told can break the commit: every state is set before any subscriber runs, and a
 * subscriber's throw is caught where it is called (see emitFlowChanges).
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
 * Subscribers only observe: a subscriber's throw is reported with console.error and affects neither the dispatch nor
 * the other subscribers. Each delivery checks the live set again, so a subscriber disposed after scheduling stops
 * receiving.
 */
function emitFlowChanges(meta: StateFlowMeta, changes: FlowChange[]): void {
  const subscribers = [...meta.flowSubscribers];
  for (const change of changes) {
    for (const subscriber of subscribers) {
      meta.deliveriesWaiting += 1;
      meta.timers.setTimeout(() => {
        meta.deliveriesWaiting -= 1;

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
