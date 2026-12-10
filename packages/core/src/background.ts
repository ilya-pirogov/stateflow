/**
 * The background handlers (`on: "background"`), which run without the lock: their background runs, the timeout of an
 * outcome with timeoutMs, and an answer's step. A step's enter and update calls start and restart background runs.
 * A background run's signal aborts with a transition's class, TransitionAborted (utils.ts): kind dropped, timeout, or
 * disposed (disposeFlow in flow.ts).
 *
 * Its words, defined at the top of index.ts: a run, a step, a row, the lock, the queue, a background handler and a
 * background run. noOutcome is in outcomes.ts.
 *
 * An answer is a step, so this module imports flow.ts, and flow.ts imports this module. Neither runs anything while
 * modules load. flow.ts takes awaitBackgroundRuns and endBackgroundRun; this module takes lock.
 */
import { disposeCarried } from "./disposal";
import { lock } from "./flow";
import { argsChanged, callDeclared, errorRecord, recordOf } from "./handler-calls";
import { type Declared, declaredFor } from "./handlers";
import { prepareSnapshot, type StateFlowMeta } from "./meta";
import {
  type BackgroundSpec,
  checkedOutcome,
  type HandlerRef,
  isNoOutcome,
  type noOutcome,
  type Outcome,
  type OutcomeRecord,
  threwOf,
  timedOutOf,
} from "./outcomes";
import { prepareDispatch, type Step } from "./plan";
import { queueBehindTransition } from "./queue";
import { runInReducer } from "./reducer-scope";
import { reduceBackgroundAnswer } from "./reducers";
import { mergeResults, Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish, newRun } from "./run";
import type { OutcomeMessage } from "./signal";
import type { StateInstance } from "./state";
import { HANDLERS, MESSAGE_KIND, VARIANT } from "./symbols";
import { runPlan } from "./transition-start";
import { type HandlerCall, instanceAt } from "./tree";
import { deferred, serializeDebug, TransitionAborted } from "./utils";

/**
 * A background run: a declared handler `on: "background"` running on a node (see BackgroundSpec). Unlike a
 * transition's work, it does not hold the lock. It is kept from the commit of the step that started it until its
 * answer's step takes it, it throws, or it ends unanswered.
 */
export type BackgroundRun = {
  ref: HandlerRef;
  /** The enter or update call of the step that started it: the node's path, its name in the log, its key. */
  call: HandlerCall;
  /** Aborts the signal of its handler when it ends unanswered (see endBackgroundRun) or its timedOut answers (see
   * onBackgroundRunTimedOut). An answer of the implementation after that is dropped. */
  controller: AbortController;
  /** The timer of its timedOut, undefined for a handler that declares none. Its answer and its end clear it. */
  timer: unknown;
  /** The lock id of the run whose step started it (see DispatchRun.lockId). */
  lockId: symbol | null;
  /** Resolves once the answer's step ran, the handler threw, or the background run ended. The done() of the send that
   * started it waits for it (see awaitBackgroundRuns). */
  finished: { promise: Promise<Finished>; resolve: (finished: Finished) => void };
};

/** What became of a background run, for the done() of the send that started it:
 * - `records`: its record, or none when it answered noOutcome.
 * - `result`: the result of its answer's step, null when no step was made of the answer. */
type Finished = { records: OutcomeRecord[]; result: Result | null };

/** The key under which a background run's answer travels in its message (see answerMessage). */
const ANSWER = Symbol("ANSWER");

/** A background run's answer as the engine dispatches it (see OutcomeMessage in signal.ts), with the background run
 * and the outcome. */
type AnswerMessage = OutcomeMessage & { readonly [ANSWER]: { backgroundRun: BackgroundRun; outcome: Outcome } };

/**
 * Ends the background run of each node that `done`, a committed step, took out of the variant that declares the
 * handler (see endBackgroundRun). A node given another instance of the same variant keeps its background run going,
 * unless its arguments changed (see restartChangedBackgroundRuns).
 */
export function endLeftBackgroundRuns(meta: StateFlowMeta, done: Step): void {
  for (const call of done.exit) {
    const variant = call.instance[VARIANT];
    for (const { ref } of Object.values(variant[HANDLERS])) {
      const backgroundRun = meta.backgroundRuns.get(backgroundRunKey(call, ref));
      if (backgroundRun !== undefined) {
        const reason = `${call.name} left ${String(variant)}; its background handler ${ref.id} is dropped`;
        endBackgroundRun(meta, backgroundRun, new TransitionAborted("dropped", "SF096", reason));
      }
    }
  }
}

/**
 * Restarts each running background run at a node that `done`, a committed step, gave another instance of the same
 * variant, when its arguments changed (see argsChanged in handler-calls.ts):
 * - The background run ends as dropped (see endBackgroundRun), whatever is set for its handler.
 * - It starts again on the new instance when an implementation or a stand-in is set for its handler.
 */
export function restartChangedBackgroundRuns(run: DispatchRun, done: Step): void {
  const { meta } = run;
  for (const call of done.update) {
    const variant = call.instance[VARIANT];
    // Every declared handler, not declaredFor's list: that leaves out one with nothing set, whose background run must
    // end too.
    for (const { ref, spec } of Object.values(variant[HANDLERS])) {
      const backgroundRun = meta.backgroundRuns.get(backgroundRunKey(call, ref));
      // A background run still running last saw the node as it is where the step started. No committed step since its
      // start changed its arguments, or the background run would have restarted then.
      if (
        spec.on === "background" &&
        backgroundRun !== undefined &&
        argsChanged(
          () => nodeArgs(spec, instanceAt(done.from, call.path) as StateInstance, call),
          () => nodeArgs(spec, call.instance, call),
        )
      ) {
        const reason = `the arguments of ${call.name}'s background handler ${ref.id} changed; the handler starts again`;
        endBackgroundRun(meta, backgroundRun, new TransitionAborted("dropped", "SF101", reason));
        const again = declaredFor(meta, variant, "background", call.name).find((declared) => declared.ref === ref);
        if (again !== undefined) {
          startBackgroundRun(run, call, again);
        }
      }
    }
  }
}

/**
 * Starts a background run for each background handler with an implementation that the variant of each node `done`, a
 * committed step, entered declares. Only a committed step gets here. So nothing starts for a refused step, nor for an
 * initial or a start instance, which no step entered.
 */
export function startEnteredBackgroundRuns(run: DispatchRun, done: Step): void {
  for (const call of done.enter) {
    for (const declared of declaredFor(run.meta, call.instance[VARIANT], "background", call.name)) {
      startBackgroundRun(run, call, declared);
    }
  }
}

/**
 * The arguments the builder of `spec`, a background handler, makes in reducer scope from `instance`, an instance of the
 * node of `call`, and the node's key. They come from the node alone, so they change only where the node does (see
 * BackgroundSpec). A throw goes to the caller.
 */
function nodeArgs(spec: BackgroundSpec, instance: StateInstance, call: HandlerCall): object {
  return runInReducer(() => spec.args(instance, { key: call.key }));
}

/**
 * The start of a background run: runs `declared` on the node of `call`, an enter or update call of a committed step.
 * - The implementation gets the background run's signal and the arguments its builder makes from the node's committed
 *   instance (see nodeArgs).
 * - Its answer goes to onBackgroundRunAnswered.
 * - A throw of it or of its builder, a rejection, or an answer that no answer factory made (SF053) is a failure. It
 *   goes to onBackgroundRunAnswered as the first threw its outcomes declare, else to onBackgroundRunFailed.
 * - The first timedOut its outcomes declare sets the background run's timer on the flow's timers, once the
 *   implementation returned (see onBackgroundRunTimedOut).
 */
function startBackgroundRun(run: DispatchRun, call: HandlerCall, declared: Declared): void {
  const { target, meta } = run;
  const { ref } = declared;
  // Both callers take `declared` from declaredFor's background handlers.
  const spec = declared.spec as BackgroundSpec;
  const backgroundRun: BackgroundRun = {
    ref,
    call,
    controller: new AbortController(),
    timer: undefined,
    lockId: run.lockId,
    finished: deferred<Finished>(),
  };
  meta.backgroundRuns.set(backgroundRunKey(call, ref), backgroundRun);
  run.backgroundRuns.push(backgroundRun);
  let answered: Promise<Outcome | typeof noOutcome>;
  try {
    const args = nodeArgs(spec, call.instance, call);
    // A background handler may answer at once (see Implementation); its answer is a step of its own either way. A
    // stand-in's noOutcome skips the check, and onBackgroundRunAnswered ends the background run on it with no step.
    answered = Promise.resolve(callDeclared(declared, args, backgroundRun.controller.signal)).then((value) =>
      isNoOutcome(value) ? value : checkedOutcome(value, ref.id),
    );
  } catch (error) {
    // The implementation or its builder threw at once.
    const threw = threwOf(ref.id, spec.outcomes, error);
    if (threw === undefined) {
      onBackgroundRunFailed(meta, backgroundRun, error);
      return;
    }
    // The threw is taken as an answer of the implementation would be: after the step that is committing now.
    answered = Promise.resolve(threw);
  }
  const timedOut = timedOutOf(ref.id, spec.outcomes);
  if (timedOut !== undefined) {
    backgroundRun.timer = meta.timers.setTimeout(
      () => onBackgroundRunTimedOut(target, meta, backgroundRun, timedOut.answer, timedOut.ms),
      timedOut.ms,
    );
  }
  answered.then(
    (outcome) => onBackgroundRunAnswered(target, meta, backgroundRun, outcome),
    (error: unknown) => {
      const threw = threwOf(ref.id, spec.outcomes, error);
      return threw === undefined
        ? onBackgroundRunFailed(meta, backgroundRun, error)
        : onBackgroundRunAnswered(target, meta, backgroundRun, threw);
    },
  );
}

/**
 * A background run answered: takes `outcome`, the answer of `backgroundRun`, or the first threw its handler declares
 * when the run failed (see startBackgroundRun).
 * - After the background run's signal aborted (it ended, or its timedOut answered), the answer is dropped and its
 *   DisposableBoxes are disposed.
 * - {@link noOutcome} ends the background run with no step and no record.
 * - Any other answer becomes a step of its own (see takeAnswer).
 */
function onBackgroundRunAnswered(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  outcome: Outcome | typeof noOutcome,
): void {
  if (backgroundRun.controller.signal.aborted) {
    // noOutcome carries nothing to dispose.
    if (!isNoOutcome(outcome)) {
      disposeAnswer(target, meta, backgroundRun, outcome);
    }
    return;
  }
  meta.timers.clearTimeout(backgroundRun.timer);
  if (isNoOutcome(outcome)) {
    meta.backgroundRuns.delete(backgroundRunKey(backgroundRun.call, backgroundRun.ref));
    backgroundRun.finished.resolve({ records: [], result: null });
    return;
  }
  takeAnswer(target, meta, backgroundRun, outcome);
}

/**
 * A background run timed out: `backgroundRun` has not answered within `ms`, so the engine answers `outcome`, its
 * timedOut, of kind rejected with no data (see timedOutOf in outcomes.ts). It becomes a step of its own (see
 * takeAnswer). Then the background run's signal aborts with a TransitionAborted of kind timeout, so the
 * implementation's answer after this is dropped.
 */
function onBackgroundRunTimedOut(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  outcome: Outcome,
  ms: number,
): void {
  takeAnswer(target, meta, backgroundRun, outcome);
  const reason = `${backgroundRun.call.name}: its background handler ${backgroundRun.ref.id} did not answer within ${ms} ms`;
  backgroundRun.controller.abort(new TransitionAborted("timeout", "SF100", reason));
}

/**
 * Makes `outcome`, an answer of `backgroundRun`, a step of its own (see sendAnswer). The done() of the send that
 * started the background run gets the step's result and the outcome's record. Then the DisposableBoxes of the
 * outcome's data that the committed states do not hold are disposed. The step refused them or did not keep them, or it
 * never ran, as the background run ended while the answer waited for its turn.
 */
function takeAnswer(target: object, meta: StateFlowMeta, backgroundRun: BackgroundRun, outcome: Outcome): void {
  const message = answerMessage(backgroundRun, outcome);
  sendAnswer(target, meta, backgroundRun, message)
    // A string form that threw as the step logged: a state's `.stringRepr()`, or serializeDebug of the answer's data
    // in its line (see answerMessage). It is the answer's Error.
    .catch((error: unknown) => Verdict.error(error).withSignal(message))
    .then((result) => {
      disposeAnswer(target, meta, backgroundRun, outcome);
      // A deferred resolves once. When the background run ended meanwhile, done() keeps the dropped record
      // endBackgroundRun gave it.
      backgroundRun.finished.resolve({ records: [recordOf(backgroundRun.ref, backgroundRun.call, outcome)], result });
    });
}

/**
 * Dispatches `message`, the answer of `backgroundRun`. Resolves to the result of its step, or to the end of the
 * transition that step declared. The lock held when the answer comes decides how:
 * - No lock is held: a bare dispatch.
 * - The lock whose send started the background run holds: a send of that lock, so it commits before that lock's
 *   release.
 * - Another lock holds: the first send of a lock of its own, taken behind the holder and the callers queued before it.
 *   When the flow is disposed by then, the answer gets what every send there gets: Rejected, with no step and no entry
 *   (see lock).
 *
 * In the first two, a pending transition queues the answer as it queues a send (see queueBehindTransition in queue.ts).
 *
 * A holder of a later lock of the same target that awaits done() of the send that started a background handler waits
 * forever: the handler's answer waits for that holder's release. Nothing guards it: the engine cannot tell a holder
 * that will release from one that waits on this answer.
 *
 * Being async, it rejects with what the dispatch throws.
 */
async function sendAnswer(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  message: AnswerMessage,
): Promise<Result> {
  const holder = meta.lockHolder;
  // With no lock held (`holder` null), no caller waits for the lock either: a release hands it straight to the next
  // waiter (see releaseLock in flow.ts).
  if (holder === null || holder === backgroundRun.lockId) {
    const result =
      meta.pending.length === 0
        ? dispatchAnswer(target, meta, message, holder)
        : queueBehindTransition(meta, message, () => dispatchAnswer(target, meta, message, holder));
    return result.done();
  }
  const send = await lock(target);
  try {
    // lock() made this lock the holder and waited for the pending transitions (see sync in flow.ts). So
    // meta.lockHolder is its id, and nothing queues the answer. On a disposed flow lock() resolves at once.
    const result = meta.disposed ? send(message) : dispatchAnswer(target, meta, message, meta.lockHolder);
    return await result.done();
  } finally {
    await send[Symbol.asyncDispose]();
  }
}

/**
 * Dispatches `message`, the answer of a background run, as a send of the lock `lockId`, null for a bare dispatch.
 * - The taps are told it (see newRun in run.ts).
 * - Its step runs on the committed snapshot. The row of the background run's variant decides it at the background run's
 *   node, and the rows under `takes` that name its handler take it (see reduceBackgroundAnswer in reducers.ts).
 * - Unlike a signal, it is not refused when a declared handler has nothing set (see checkHandlersSet in
 *   stand-ins.ts), since it only finishes what a send started.
 * - The background runs its step starts join no done(): only those a send's steps start do.
 * - When its background run ended while it waited for its turn, it is Ignored (SF095). It was sent already, so its
 *   turn has an entry, as every queued send's has. An answer that arrives after its background run ended has none (see
 *   onBackgroundRunAnswered).
 */
function dispatchAnswer(target: object, meta: StateFlowMeta, message: AnswerMessage, lockId: symbol | null): Result {
  const { backgroundRun, outcome } = message[ANSWER];
  const name = message[Symbol.toStringTag];
  const key = backgroundRunKey(backgroundRun.call, backgroundRun.ref);
  const stillRuns = meta.backgroundRuns.get(key) === backgroundRun;
  // Its turn takes the answer now, so the background run is over: a step that leaves the variant has nothing to abort.
  // Before the entry starts, which prints the message: serializeDebug of data the answer gives no reason for throws
  // there on a getter, a Proxy trap or a Symbol.toPrimitive of the data that throws, and the run ends then too.
  if (stillRuns) {
    meta.backgroundRuns.delete(key);
  }
  const run = newRun(target, meta, message, {}, lockId);
  const committed = prepareSnapshot(target, meta);
  if (!stillRuns) {
    const dropped = `${name} came after its background handler's run ended; the answer is dropped`;
    return finish(run, committed, Verdict.ignored("SF095", dropped));
  }
  const taken = { call: backgroundRun.call, handler: backgroundRun.ref.id, name: outcome.name, data: outcome.data };
  const reduction = reduceBackgroundAnswer(meta.states, committed, taken, name, meta.reducers, meta.byValue);
  // The rows' own refusal or Ignored is the result: nothing is planned and no step runs.
  if (reduction instanceof Result) {
    return finish(run, committed, reduction);
  }
  return runPlan(run, committed, prepareDispatch(meta, committed, reduction));
}

/**
 * A background run whose handler declares no threw failed: takes `error`, what `backgroundRun` threw or rejected with.
 * No step runs and the node stays as it is. The done() of the send that started the background run gets a record of
 * kind error. Does nothing once the background run's signal aborted: it ended, or its timedOut answered.
 */
function onBackgroundRunFailed(meta: StateFlowMeta, backgroundRun: BackgroundRun, error: unknown): void {
  if (backgroundRun.controller.signal.aborted) {
    return;
  }
  meta.timers.clearTimeout(backgroundRun.timer);
  meta.backgroundRuns.delete(backgroundRunKey(backgroundRun.call, backgroundRun.ref));
  backgroundRun.finished.resolve({
    records: [errorRecord(backgroundRun.ref, backgroundRun.call, error)],
    result: null,
  });
}

/**
 * A background run ends unanswered, with `reason`. The done() of the send that started it gets a record of kind
 * dropped, and an answer after this is dropped. Its signal aborts last, so its listeners find the background run ended.
 */
export function endBackgroundRun(meta: StateFlowMeta, backgroundRun: BackgroundRun, reason: TransitionAborted): void {
  meta.timers.clearTimeout(backgroundRun.timer);
  meta.backgroundRuns.delete(backgroundRunKey(backgroundRun.call, backgroundRun.ref));
  const dropped = recordOf(backgroundRun.ref, backgroundRun.call, {
    kind: "dropped",
    name: "dropped",
    reason: reason.message,
    data: undefined,
  });
  backgroundRun.finished.resolve({ records: [dropped], result: null });
  backgroundRun.controller.abort(reason);
}

/** Disposes the DisposableBoxes that the data of `outcome`, an answer of `backgroundRun`, holds and the committed
 * states do not hold. */
function disposeAnswer(target: object, meta: StateFlowMeta, backgroundRun: BackgroundRun, outcome: Outcome): void {
  const carried = [{ call: backgroundRun.call, name: outcome.name, data: outcome.data }];
  disposeCarried(meta, [], carried, prepareSnapshot(target, meta));
}

/**
 * `result`, the result of a send whose steps start the background runs `started`, as a result whose done() also waits
 * for each background run to finish (see BackgroundRun.finished). Its done() resolves to the merge of its own outcome
 * with the result of each answer's step (see Result.done). Its records come in order: those of what it waited for,
 * then, per background run, its record and those of its answer's step.
 * - It is `result` itself when the send started no background run and no end of its transitions is still to come.
 * - `started` is read once those ends ran: an end that commits after the send returned adds the background runs it
 *   starts (see DispatchRun.backgroundRuns in run.ts).
 */
export function awaitBackgroundRuns(result: Result, started: readonly BackgroundRun[]): Result {
  if (started.length === 0 && result.kind !== ResultKind.InTransition) {
    return result;
  }
  const final = result.done().then(async (outcome) => {
    const finished = await Promise.all(started.map((backgroundRun) => backgroundRun.finished.promise));
    // A merge makes a copy: with nothing to merge, done() gives the end's own Result, the one FlowTap.ended was told.
    return finished.length === 0
      ? outcome
      : mergeResults([
          outcome,
          ...finished.flatMap((each) => (each.result === null ? [] : [each.result])),
        ]).withOutcomes([
          ...outcome.outcomes,
          ...finished.flatMap((each) => [...each.records, ...(each.result?.outcomes ?? [])]),
        ]);
  });
  return result.awaiting(final);
}

/**
 * The message that carries `outcome`, an answer of `backgroundRun`, to its step (see AnswerMessage).
 * - Its name, `<handler id>:<outcome>`, is its string tag. SF064, SF095 and the tools name the answer by it.
 * - Its string form, its log line, adds the data in braces: the outcome's reason, or serializeDebug of the data when it
 *   has none (see OutcomeSpec.stringRepr); without data, the bare name.
 */
function answerMessage(backgroundRun: BackgroundRun, outcome: Outcome): AnswerMessage {
  const name = `${backgroundRun.ref.id}:${outcome.name}`;
  const { data, reason } = outcome;
  return Object.freeze({
    [MESSAGE_KIND]: "outcome" as const,
    [Symbol.toStringTag]: name,
    [Symbol.toPrimitive]: () => (data === undefined ? name : `${name}{${reason ?? serializeDebug(data)}}`),
    // What taps and logs read (see OutcomeMessage); the engine takes the answer from [ANSWER].
    handler: backgroundRun.ref.id,
    path: backgroundRun.call.name,
    outcome: outcome.name,
    data,
    [ANSWER]: { backgroundRun, outcome },
  });
}

/** The key of the background run of `ref` on the node of `call` in meta.backgroundRuns. */
function backgroundRunKey(call: HandlerCall, ref: HandlerRef): string {
  return `${ref.id} at ${call.name}`;
}
