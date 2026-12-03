/**
 * The step, the unit that commits: its rounds of handlers and the fold of their outcomes, the commit and its delivery
 * to the subscribers, and what follows a commit. Every step runs through runStep: transition-start.ts runs the first
 * and temp steps, transition-end.ts the end step, and failed-step.ts the failed step. After a commit, a step tells
 * events.ts and starts and ends background runs.
 *
 * Its words, defined at the top of index.ts: a run, a step, the failed step, a round, a row, fold, an outcome, a
 * moment, a declared transition, pending, a commit delegate, a background run. The step guard is StateFlowMeta.inStep
 * in meta.ts.
 *
 * A step settles in the round that changes nothing. It works with three snapshots:
 * - stepStart: what the step started from. The other states' rows that answer an outcome run on it, and the commit is
 *   the diff from it.
 * - lastRoundSeen: what the round before ran its handlers on; stepStart in the first round. The nodes this round exits
 *   stand in it, so their exit handlers' arguments are built from it. An update handler runs only when its arguments,
 *   built on it and on prepared, differ.
 * - prepared: what this round prepared, frozen. Its other handlers' arguments are built from it, and its outcomes fold
 *   into it.
 */
import { endLeftBackgroundRuns, restartChangedBackgroundRuns, startEnteredBackgroundRuns } from "./background";
import { disposeCarried } from "./disposal";
import { tellCommit } from "./events";
import { argsChanged, argsOf, callDeclared, stepRecords } from "./handler-calls";
import { declaredFor, stepResult } from "./handlers";
import type { ResultCollector } from "./log-entry";
import type { FlowChange, StateFlowMeta } from "./meta";
import { answerOutcomes } from "./outcome-answers";
import { checkedOutcome, isNoOutcome, type noOutcome, type Outcome, type Row, rowOf } from "./outcomes";
import { prepareStep, type Step, updateCalls } from "./plan";
import { type DeclaredAnswer, fold, type OkToFold, type OutcomeToFold, type OutcomeWithData } from "./reducers";
import { type AskedCall, HandlerResult, mergeResults, type Result, ResultKind, Verdict } from "./result";
import type { DispatchRun } from "./run";
import type { FlowSnapshot, StateInstance } from "./state";
import { DEF, VARIANT } from "./symbols";
import { taps, tellTaps } from "./taps";
import { moveToStage, type Transition } from "./transition";
import { type HandlerCall, instanceAt, type StateChange } from "./tree";
import { isThenable, StateFlowError } from "./utils";

/**
 * A refused step: its `refusal`, and what it carried, which the failed step after it takes over (see runFailedStep in
 * failed-step.ts). It carried the outcomes with data its handlers answered and the snapshots it planned. They are kept
 * only so the failed step disposes their DisposableBoxes with its own. Both are empty where no step ran, or where the
 * step threw and disposed them itself. runStep returns it; reachNext and endTransition in transition-end.ts build
 * it for a transition's failed end.
 */
export type RefusedStep = {
  refusal: Result;
  outcomesToSweep: readonly OutcomeWithData[];
  snapshotsToSweep: readonly FlowSnapshot[];
};

/**
 * What runStep did: committed `to`, or refused and committed nothing (`to` null). Either way `refusal` is the merge of
 * the step's failures: those that refused it, or those a failed step ran past and committed with (null when none).
 */
type Stepped = { to: FlowSnapshot; refusal: Result | null } | ({ to: null } & RefusedStep);

/** A commit delegate (see DelegatingOutcome.onCommit), with the call of the handler whose result carried it and that
 * handler's name. The log entry of its throw names them. */
type DelegateCall = { call: HandlerCall; name: string; delegate: () => void };

/**
 * Which step runStep runs, as its caller says, with what that caller hands it besides the step:
 * - first: the first step of a dispatch that declares no transition (see runOk in transition-start.ts).
 * - temp: a declared transition's temp step, with `starting`, the transitions its dispatch declared. They are pending
 *   from its commit on (see runTempStep in transition-start.ts).
 * - end: a declared transition's end step, with what its work carried: the commit delegates of the work's results,
 *   which run before the step's own, its outcomes with data, and the end's face as planned (see reachNext in
 *   transition-end.ts).
 * - failed: a failed step, with its failure to fold into its nodes and what the refused step carried (see
 *   runFailedStep in failed-step.ts).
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
      failuresToFold: readonly OutcomeToFold[];
      outcomesToSweep: readonly OutcomeWithData[];
      snapshotsToSweep: readonly FlowSnapshot[];
    };

/**
 * What a step carries from its first round to its commit, which its rounds add to:
 * - `delegates`: the end's, then those the outcomes of every round carry, in the order of their calls (see
 *   DelegatingOutcome.onCommit). A step that does not commit drops them all unrun.
 * - `outcomesToSweep`: the outcomes with data the caller hands over, then those of every round.
 * - `snapshotsToSweep`: the snapshots the caller hands over, the one the step prepared, then that of every further
 *   round, which holds what the round before folded and answered.
 * The last two are kept only to dispose their DisposableBoxes where the states committed after the step do not hold
 * them.
 */
type Carried = {
  delegates: DelegateCall[];
  outcomesToSweep: OutcomeWithData[];
  snapshotsToSweep: FlowSnapshot[];
};

// A step is synchronous, so handlers whose folds keep changing each other's arguments would run rounds forever and
// hang the page. A step not settled after this many rounds fails (SF104). No known step needs more than a few.
const MAX_STEP_ROUNDS = 100;

/**
 * Runs `step` in rounds until it settles (see {@link settleStep}), then commits what they leave and runs what follows
 * a commit (see {@link commitStep}). `caller` says which step it is, and what it carries besides its own (see
 * StepCaller).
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
 * a transition's refused end and again in its failed end; and, an update handler, in a further round of the same step
 * after its own outcome's fold, another handler's fold or another state's answer changed what its builder reads. So
 * what it does at once must bear a second call. A release that must happen once waits for the commit in a commit
 * delegate (DelegatingOutcome.onCommit), or is left to the engine through a DisposableBox the state holds.
 *
 * A fold is a change like a row's answer. So an update handler whose builder reads what its own row writes runs once
 * more, in the next round:
 * - When another state takes its outcome, that run's answer would decide that state a second time, so the step is
 *   refused (SF030, findAnswerError in outcome-answers.ts).
 * - A row that changes on every answer what the builder reads (a list it appends to, a counter) never settles (see
 *   settleStep).
 *
 * @returns What it committed, with the failed step's refusal; or, refused, nothing committed and what it carried.
 * @throws What a state's `.stringRepr()` function throws while the step logs its changes (see logChanges), before the
 *   commit. The DisposableBoxes it carried that the committed states do not hold are disposed first.
 */
export function runStep(run: DispatchRun, step: Step, caller: StepCaller): Stepped {
  const { meta } = run;
  const controller = new AbortController();
  // The transitions a temp step's dispatch declared; none in any other step.
  const starting = caller.kind === "temp" ? caller.starting : [];
  const handedOver =
    caller.kind === "end" || caller.kind === "failed" ? caller : { outcomesToSweep: [], snapshotsToSweep: [] };
  const carried: Carried = {
    delegates: caller.kind === "end" ? [...caller.delegates] : [],
    outcomesToSweep: [...handedOver.outcomesToSweep],
    snapshotsToSweep: [...handedOver.snapshotsToSweep, step.to],
  };
  const rules: StepRules = {
    stopsAtFailure: caller.kind !== "failed",
    declared: starting.map((t) => t.declared),
    failuresToFold: caller.kind === "failed" ? caller.failuresToFold : [],
  };

  meta.inStep = true;
  try {
    const settled = settleStep(run, step, rules, controller, carried);
    if (settled.to !== null) {
      commitStep(run, step.from, settled.to, starting, carried);
    }
    return settled;
  } catch (err) {
    controller.abort();
    disposeCarried(meta, carried.snapshotsToSweep, carried.outcomesToSweep, step.from);
    throw err;
  } finally {
    meta.inStep = false;
  }
}

/** What a step's kind sets for its rounds (see StepCaller and RoundInput). */
type StepRules = Pick<RoundInput, "stopsAtFailure" | "declared" | "failuresToFold">;

/**
 * Runs the rounds of `step` until one changes nothing (see {@link runRound}). A fold always gives its node a new
 * instance, even of equal props, so the step settles in the round after its last fold. Each round's outcomes with
 * data, and the snapshot of each further round, go to `carried`.
 * - A failure refuses an ordinary step at once (see refuseStep).
 * - A failed step runs on past every failure and merges them into its refusal.
 * - A step whose rounds still change something after MAX_STEP_ROUNDS fails (SF104): an ordinary step is refused like
 *   any failure, and a failed step commits what its last round left.
 *
 * @returns What to commit, with the failed step's refusal; or, refused, nothing to commit and what the step carried.
 */
function settleStep(
  run: DispatchRun,
  step: Step,
  rules: StepRules,
  controller: AbortController,
  carried: Carried,
): Stepped {
  const stepStart = step.from;
  const { stopsAtFailure, declared } = rules;
  const { delegates, outcomesToSweep, snapshotsToSweep } = carried;
  let refusal: Result | null = null;
  let failuresToFold = rules.failuresToFold;
  let roundStep = step;
  for (let roundNumber = 1; ; roundNumber++) {
    const recorded = run.outcomes.length;
    // A failed step's rounds make their update calls by the same rule (see updateCalls in plan.ts).
    const ran = runRound(run, {
      stepStart,
      lastRoundSeen: roundStep.from,
      prepared: roundStep.to,
      calls: { ...roundStep, update: updateCalls(run.meta, roundStep.from, roundStep.to) },
      failuresToFold,
      stopsAtFailure,
      declared,
      signal: controller.signal,
      delegates,
    });
    outcomesToSweep.push(...ran.outcomesWithData);

    const outOfRounds = ran.changed && roundNumber === MAX_STEP_ROUNDS;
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
        return refuseStep(run, controller, stepStart, roundStep.to, { refusal, outcomesToSweep, snapshotsToSweep });
      }
    }

    if (!ran.changed || outOfRounds) {
      return { to: ran.answered, refusal };
    }
    // The next round runs the handlers of what this round's folds and the other states' answers changed: the update
    // handlers whose arguments they changed, wherever the node. A row's fold keeps its node's variant and nested
    // states, so it exits and enters nothing. An answer may also exit and enter.
    roundStep = prepareStep(run.meta, roundStep.to, ran.answered);
    snapshotsToSweep.push(roundStep.to);
    failuresToFold = [];
  }
}

/**
 * Commits `toCommit`, what the rounds of a step from `stepStart` left, then runs what follows a commit:
 * - `starting`, the transitions a temp step's dispatch declared, become pending first, so a commit handler that calls
 *   sync() or lock() waits for their ends;
 * - the events are told (see tellCommit in events.ts);
 * - the commit delegates run, in the order of the calls whose outcomes carried them;
 * - the commit handlers of the entered nodes run, in the order of the enter calls;
 * - the DisposableBoxes the step carried are disposed where the committed states do not hold them;
 * - the background runs end, restart and start (see background.ts).
 */
function commitStep(
  run: DispatchRun,
  stepStart: FlowSnapshot,
  toCommit: FlowSnapshot,
  starting: readonly Transition[],
  carried: Carried,
): void {
  const { target, meta, collector } = run;
  // The diff from stepStart to what the rounds left: every node the step changed, with what commits there (undefined
  // where a position empties), and the enter calls, whose commit handlers run.
  const done = prepareStep(meta, stepStart, toCommit);
  logChanges(collector, done.changes);
  applyState(target, meta, done.changes, collector);
  run.changes = done.changes;

  for (const t of starting) {
    moveToStage(t, "working");
  }
  // A step of a declared transition has its entry marked so: the temp step, the end, and the failed step of either.
  // An accepted abort's run has the works of the transitions it ends.
  const ofTransition = collector.ofTransition || run.works !== undefined;
  // A committing step is never Ignored, so only `mute: true` keeps its entry unwritten (see finish in run.ts).
  collector.logEvents(tellCommit(meta, toCommit, done.changes, ofTransition, run.mute === true));

  // A throw is caught here, as a commit handler's is: in a temp step the transition is pending already.
  for (const { call, name, delegate } of carried.delegates) {
    try {
      delegate();
    } catch (err) {
      collector.logHandler(call.name, "commit", name, Verdict.error(err));
    }
  }

  runCommitHandlers(meta, done.enter, toCommit, collector);

  // The DisposableBoxes of stepStart, the states before the step, are disposed too where the committed states do not
  // hold them.
  disposeCarried(meta, [stepStart, ...carried.snapshotsToSweep], carried.outcomesToSweep, toCommit);

  // After the commit, still inside the step guard: a background run's synchronous part, and its signal's abort
  // listeners, can no more dispatch to or dispose the target than a handler can.
  endLeftBackgroundRuns(meta, done);
  restartChangedBackgroundRuns(run, done);
  startEnteredBackgroundRuns(run, done);
}

/**
 * Refuses an ordinary step that failed in a round: nothing after the failure runs and nothing commits.
 * - The entry gets the changes the round attempted, from `stepStart` to `attempted`.
 * - The step's AbortSignal aborts, inside the step guard, so a listener of the signal can no more dispatch to or
 *   dispose the target than a handler can.
 *
 * @returns The refused step, with what it carried, which the failed step after it takes over.
 */
function refuseStep(
  run: DispatchRun,
  controller: AbortController,
  stepStart: FlowSnapshot,
  attempted: FlowSnapshot,
  refusedStep: RefusedStep,
): Stepped {
  logChanges(run.collector, prepareStep(run.meta, stepStart, attempted).changes);
  controller.abort();
  return { to: null, ...refusedStep };
}

/** What settleStep hands runRound for one round (see the step's three snapshots in the module's header). */
type RoundInput = {
  stepStart: FlowSnapshot;
  lastRoundSeen: FlowSnapshot;
  prepared: FlowSnapshot;
  /** The round's handler calls, prepared from lastRoundSeen to prepared. Its update calls are those of every node that
   * keeps its variant (updateCalls in plan.ts), not the step's own `update`. */
  calls: Pick<Step, "exit" | "update" | "enter" | "call">;
  /** The failure for the nodes of a failed step, in its first round; empty in every other round. */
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
 * - the exit, update and enter handlers of `round.calls` and the calls its reducers asked for (see runMoment);
 * - the fold of `failuresToFold` and of the outcomes with data that the update and enter handlers answer, into
 *   prepared, in the order of their calls (see fold in reducers.ts);
 * - the other states' answers to those outcomes (see answerOutcomes in outcome-answers.ts).
 *
 * @returns
 *   - `failure`: null when none failed. Otherwise the first moment's refusal, which stops the round, or the fold's or
 *     an answer's. Without `stopsAtFailure`, the merge of all of them.
 *   - `answered`: prepared with the outcomes folded and the answers composed in. Prepared itself when nothing changed,
 *     and when a moment's refusal stopped the round.
 *   - `changed`: whether `answered` differs from prepared, so the step needs another round.
 *   - `outcomesWithData`: the round's outcomes with data.
 */
function runRound(
  run: DispatchRun,
  round: RoundInput,
): { failure: Result | null; answered: FlowSnapshot; changed: boolean; outcomesWithData: OkToFold[] } {
  const { stepStart, prepared, failuresToFold, stopsAtFailure, declared } = round;
  const outcomesWithData: OkToFold[] = [];
  const refusals: Result[] = [];
  for (const kind of ["exit", "update", "enter", "call"] as const) {
    const refusal = runMoment(run, kind, round, outcomesWithData);
    if (refusal !== null) {
      refusals.push(refusal);
      if (stopsAtFailure) {
        return { failure: refusal, answered: prepared, changed: false, outcomesWithData };
      }
    }
  }
  const folded = fold(prepared, [...failuresToFold, ...outcomesWithData], { stopsAtFailure });
  const answered = answerOutcomes(run.meta, stepStart, folded, { stopsAtFailure, declared });
  if (answered.failure !== null) {
    refusals.push(answered.failure);
  }
  return {
    failure: refusals.length > 0 ? mergeResults(refusals) : null,
    answered: answered.snapshot,
    // fold and answerOutcomes return the snapshot they were given when nothing folded and no other state answered.
    changed: answered.snapshot !== prepared,
    outcomesWithData,
  };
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
 * Runs every handler of the moment `kind` of `round` on its prepared snapshot, an exit handler on lastRoundSeen, the
 * one its node leaves (see the module's header): for each call in its order, its variant's declared handlers of the
 * moment in the order it declares them (see {@link declaredFor}). The contract of each moment is at its type
 * (EnterSpec to CallSpec in outcomes.ts).
 * - Each result is logged, and its outcome recorded in `run.outcomes`.
 * - The outcomes with data go to `outcomesWithData`, in the order of the calls, each with its declaration's row.
 * - The commit delegates the outcomes carry, whatever their kind, go to `round.delegates`, in the order of the calls.
 *
 * @returns The merge of the failures among the results, in their order, which refuses the step; null when none failed.
 *   A failure is a Rejected, or an Error, which a throw becomes (see Result.merge). The moment's other handlers run
 *   anyway, and an Ignored refuses nothing.
 */
function runMoment(
  run: DispatchRun,
  kind: "exit" | "update" | "enter" | "call",
  round: RoundInput,
  outcomesWithData: OkToFold[],
): Result | null {
  const { target, meta, collector } = run;
  const { lastRoundSeen, prepared, signal, delegates } = round;
  const calls: ReadonlyArray<HandlerCall & { asked?: AskedCall }> = round.calls[kind];
  const results: Result[] = [];

  // An exit handler releases and makes nothing, so it gets no signal; the others get the step's (see Implementation).
  const stepSignal = kind === "exit" ? undefined : signal;
  // An exit handler's builder reads the snapshot its node is leaving, so the other states it reads agree with the
  // instance it gets; the others read what the round prepared.
  const built = kind === "exit" ? lastRoundSeen : prepared;

  for (const call of calls) {
    const variant = call.instance[VARIANT];
    // Only the call moment's calls carry `asked` (see Step.call): the one handler each runs, by its name, with the
    // arguments its reducer passed, when it has an implementation.
    const { asked } = call;
    const handlers = declaredFor(meta, variant, kind, call.name).filter(
      (declared) => asked === undefined || asked.handler === declared.name,
    );
    for (const declared of handlers) {
      const { ref } = declared;
      const { id } = ref;
      let answered: unknown;
      let result: Result;
      try {
        const args = asked?.args ?? argsOf(declared.spec, call.instance, call, built);
        // An update handler runs only when its arguments changed since lastRoundSeen, so what a fold, or a change of
        // another state its builder reads, changed counts. Otherwise it is not called, logged or recorded.
        if (
          declared.spec.on === "update" &&
          !argsChanged(
            () => argsOf(declared.spec, instanceAt(lastRoundSeen, call.path) as StateInstance, call, lastRoundSeen),
            () => args,
          )
        ) {
          continue;
        }
        answered = callDeclared(declared, args, stepSignal);
        result = stepResult(answered, id);
      } catch (err) {
        // Verdict.error gives any thrown value a string form, so logging the result cannot throw.
        result = Verdict.error(err);
      }
      collector.logHandler(call.name, kind, id, result);
      taps.size > 0 && tellTaps(meta, (tap) => tap.handled(target, kind, call, result));
      run.outcomes.push(...stepRecords(ref, call, answered as Outcome | typeof noOutcome, result));
      if (result instanceof HandlerResult) {
        if (result.named !== null) {
          const { name, data } = result.named;
          // Exit and call outcomes carry no data (outcomes.ts), so this is an enter or update handler's ok outcome,
          // and defineFlow's type requires it to carry its row.
          const row = rowOf(declared.spec.outcomes[name]) as Row;
          outcomesWithData.push({ call, handler: id, name, data, row });
        }
        delegates.push(...result.delegates.map((delegate) => ({ call, name: id, delegate })));
      }

      // Tagged so that, when this result refuses the step, the dispatch's result names its handler and the node.
      // A copy is tagged: the handler's own result may be a constant that other handlers return too.
      results.push(result.copy().withHandlerName(id).withStateUpdating(`${kind} ${call.name}`));
    }
  }
  const failures = results.filter((result) => result.in(ResultKind.Rejected, ResultKind.Error));
  return failures.length > 0 ? mergeResults(failures) : null;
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
