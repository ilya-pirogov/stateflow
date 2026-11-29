/**
 * The background handlers (`on: "background"`), which run without the lock: their runs, the timeout of an outcome with
 * timeoutMs, and an answer's step. step.ts starts, restarts and ends runs after a commit; flow.ts and abort.ts wait for
 * them in a send's done(), and flow.ts ends them at disposeFlow. A run's answer is a step: it goes through lock in
 * flow.ts and runPlan in transition.ts, so this module, step.ts, transition.ts, abort.ts and flow.ts import each other.
 * None of them runs anything while modules load.
 */
import { disposeCarried } from "./disposal";
import { lock } from "./flow";
import { type Declared, declaredFor } from "./handlers";
import { prepareSnapshot, type StateFlowMeta } from "./meta";
import {
  type BackgroundSpec,
  checkedOutcome,
  type HandlerRef,
  type HandlerSpecs,
  isNoOutcome,
  type noOutcome,
  type Outcome,
  type OutcomeRecord,
  type TimedOutSpec,
} from "./outcomes";
import { prepareDispatch, type Step } from "./plan";
import { queueBehindTransition } from "./queue";
import { reduceOutcome } from "./reducers";
import { mergeResults, type Result, ResultKind, Verdict } from "./result";
import { type DispatchRun, finish, NOTHING_ABORTED, newRun } from "./run";
import type { OutcomeMessage } from "./signal";
import type { StateInstance } from "./state";
import { argsChanged, callDeclared, errorRecord, nodeArgs, recordOf } from "./step";
import { HANDLERS, MESSAGE_KIND, VARIANT } from "./symbols";
import { runPlan } from "./transition";
import { type HandlerCall, instanceAt } from "./tree";
import { deferred, TransitionAborted } from "./utils";

/**
 * A background run: a declared handler `on: "background"` running on a node (see `handlers` in the options of a
 * variant), which, unlike a transition's work, does not hold the lock. Kept from the commit of the step that started it
 * until its answer's step takes it, it throws, or it ends unanswered.
 */
export type BackgroundRun = {
  ref: HandlerRef;
  /** The enter or update call of the step that started it: the node's path, its name in the log, its key. */
  call: HandlerCall;
  /** Aborts the signal of its handler when it ends unanswered (see endBackgroundRun) or its timedOut answers (see
   * onBackgroundRunTimedOut): an answer of the implementation after that is dropped. */
  controller: AbortController;
  /** The timer of its timedOut, undefined for a handler that declares none; its answer and its end clear it. */
  timer: unknown;
  /** The lock id of the run whose step started it (see DispatchRun.lockId). */
  lockId: symbol | null;
  /** Resolves once the answer's step ran, or the handler threw or the run ended: the done() of the send that started it
   * waits for it (see awaitBackgroundRuns). */
  finished: { promise: Promise<Finished>; resolve: (finished: Finished) => void };
};

/** What became of a background run, for the done() of the send that started it: its record, or none when it answered
 * noOutcome, and its answer's step's result, null when no step was made of the answer. */
type Finished = { records: OutcomeRecord[]; result: Result | null };

/** The key under which a background run's answer travels in its message (see answerMessage). */
const ANSWER = Symbol("ANSWER");

/** A background run's answer as the engine dispatches it (see OutcomeMessage), carrying the run and the outcome. */
type AnswerMessage = OutcomeMessage & { readonly [ANSWER]: { backgroundRun: BackgroundRun; outcome: Outcome } };

/**
 * Ends the background run of each node that `done`, a committed step, left in the variant that declares the handler
 * (see endBackgroundRun). A node given another instance of the same variant keeps its run going, unless its arguments
 * changed (see restartChangedBackgroundRuns).
 */
export function endLeftBackgroundRuns(meta: StateFlowMeta, done: Step): void {
  for (const call of done.exit) {
    const variant = call.instance[VARIANT];
    for (const ref of Object.values(variant.handlers as Readonly<Record<string, HandlerRef>>)) {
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
 * variant, when its arguments changed (see argsChanged): the run ends as dropped (see endBackgroundRun), whatever is
 * set for its handler, and starts again on the new instance when an implementation or a stand-in is set for it.
 */
export function restartChangedBackgroundRuns(run: DispatchRun, done: Step): void {
  const { meta } = run;
  for (const call of done.update) {
    const variant = call.instance[VARIANT];
    const specs = variant[HANDLERS] as HandlerSpecs;
    // Every declared handler, not declaredFor's list: that leaves out one with nothing set, whose run must end too.
    for (const [name, ref] of Object.entries(variant.handlers as Readonly<Record<string, HandlerRef>>)) {
      const running = meta.backgroundRuns.get(backgroundRunKey(call, ref));
      const spec = specs[name];
      // A running run last saw the node as it is where the step started: no committed step since its start changed
      // its arguments.
      if (
        spec.on === "background" &&
        running !== undefined &&
        argsChanged(spec, call, instanceAt(done.from, call.path) as StateInstance, () =>
          nodeArgs(spec, call.instance, call),
        )
      ) {
        const reason = `the arguments of ${call.name}'s background handler ${ref.id} changed; the handler starts again`;
        endBackgroundRun(meta, running, new TransitionAborted("dropped", "SF101", reason));
        const again = declaredFor(meta, variant, "background", call.name).find((declared) => declared.ref === ref);
        if (again !== undefined) {
          startBackgroundRun(run, call, again);
        }
      }
    }
  }
}

/**
 * Starts each background run with an implementation that the variant of each node `done`, a committed step, entered
 * declares. Only a committed step gets here, so nothing starts for a refused step, nor for an initial or a start
 * instance, which no step entered.
 */
export function startEnteredBackgroundRuns(run: DispatchRun, done: Step): void {
  for (const call of done.enter) {
    for (const declared of declaredFor(run.meta, call.instance[VARIANT], "background", call.name)) {
      startBackgroundRun(run, call, declared);
    }
  }
}

/**
 * Starts the background run `declared` on the node of `call`, an enter or update call of a committed step: its
 * implementation gets the arguments its builder makes from the node's committed instance, with the run's signal (see
 * nodeArgs). Its answer goes to onBackgroundRunAnswered; a throw from either, a rejection, or an answer that no answer
 * factory made (SF053) to onBackgroundRunFailed. The first timedOut declared among its outcomes sets its
 * timer on the flow's timers once the implementation returned (see onBackgroundRunTimedOut).
 */
function startBackgroundRun(run: DispatchRun, call: HandlerCall, declared: Declared): void {
  const { target, meta } = run;
  const { ref } = declared;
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
  // Both callers take `declared` from declaredFor's background handlers.
  const spec = declared.spec as BackgroundSpec;
  let answered: Promise<Outcome | typeof noOutcome>;
  try {
    const args = nodeArgs(spec, call.instance, call);
    // A background handler may answer at once (see Implementation); its answer is a step of its own either way. A
    // stand-in's noOutcome skips the check, and onBackgroundRunAnswered ends the run on it with no step.
    answered = Promise.resolve(callDeclared(declared, args, backgroundRun.controller.signal)).then((value) =>
      isNoOutcome(value) ? value : checkedOutcome(value, ref.id),
    );
  } catch (error) {
    onBackgroundRunFailed(meta, backgroundRun, error);
    return;
  }
  const deadline = Object.entries(declared.spec.outcomes).find(
    (entry): entry is [string, TimedOutSpec] => "timeoutMs" in entry[1],
  );
  if (deadline !== undefined) {
    const [name, { timeoutMs }] = deadline;
    backgroundRun.timer = meta.timers.setTimeout(
      () => onBackgroundRunTimedOut(target, meta, backgroundRun, name, timeoutMs),
      timeoutMs,
    );
  }
  answered.then(
    (outcome) => onBackgroundRunAnswered(target, meta, backgroundRun, outcome),
    (error: unknown) => onBackgroundRunFailed(meta, backgroundRun, error),
  );
}

/**
 * Takes `outcome`, the answer of `backgroundRun`: one after the run's signal aborted (it ended, or its
 * timedOut answered) is dropped, and its DisposableBoxes are disposed; {@link noOutcome} ends the run with no
 * step and no record; any other becomes a step of its own (see answerBackgroundRun).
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
  answerBackgroundRun(target, meta, backgroundRun, outcome);
}

/**
 * Answers the timedOut `name` of `backgroundRun`, which has not answered within `ms`: the outcome, of
 * kind rejected with no data, becomes a step of its own (see answerBackgroundRun), and then the run's signal aborts
 * with a TransitionAborted of kind timeout, so the implementation's answer after this is dropped.
 */
function onBackgroundRunTimedOut(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  name: string,
  ms: number,
): void {
  const outcome: Outcome = Object.freeze({
    handler: backgroundRun.ref.id,
    name,
    kind: "rejected",
    data: undefined,
    reason: undefined,
  });
  answerBackgroundRun(target, meta, backgroundRun, outcome);
  const reason = `${backgroundRun.call.name}: its background handler ${backgroundRun.ref.id} did not answer within ${ms} ms`;
  backgroundRun.controller.abort(new TransitionAborted("timeout", "SF100", reason));
}

/**
 * Makes `outcome`, an answer of `backgroundRun`, a step of its own (see foldAnswer), whose result, with
 * the outcome's record, the done() of the send that started the run gets. The DisposableBoxes of the outcome's data
 * that the committed states do not hold are disposed then: its step refused it or did not keep them, or never ran, as
 * the run ended while the answer waited for its turn.
 */
function answerBackgroundRun(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  outcome: Outcome,
): void {
  const message = answerMessage(backgroundRun, outcome);
  foldAnswer(target, meta, backgroundRun, message)
    // A string form that throws while the step's changes are logged throws out of its dispatch (see runOk in step.ts).
    .catch((error: unknown) => Verdict.error(error).withSignal(message))
    .then((result) => {
      disposeAnswer(target, meta, backgroundRun, outcome);
      // A deferred resolves once: when the run ended meanwhile, done() keeps the dropped record endBackgroundRun
      // gave it.
      backgroundRun.finished.resolve({ records: [recordOf(backgroundRun.ref, backgroundRun.call, outcome)], result });
    });
}

/**
 * Dispatches `message`, the answer of `backgroundRun`, and resolves to the result of its step, or to the end of the
 * transition that step declared. The lock held when the answer comes decides how. Being async, it rejects with what the
 * dispatch throws.
 */
async function foldAnswer(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  message: AnswerMessage,
): Promise<Result> {
  const holder = meta.lockHolder;
  // No lock: a bare dispatch (`holder` null), since no caller waits for the lock (a release hands it straight to the
  // next waiter, see lock in flow.ts). The lock whose send started the run: a send of that lock, so it commits before
  // that lock's release. Either runs at once, or behind the pending transitions as a send waits there.
  if (holder === null || holder === backgroundRun.lockId) {
    const result =
      meta.pending.length === 0
        ? dispatchAnswer(target, meta, message, holder)
        : queueBehindTransition(meta, message, () => dispatchAnswer(target, meta, message, holder));
    return result.done();
  }
  // Another lock: the first send of a lock of its own, taken behind the holder and the callers queued before it. A
  // holder that awaits the done() of the send that started the run deadlocks: this waits for that holder's release.
  const send = await lock(target);
  try {
    // lock() made this lock the holder and waited for the pending transitions (see sync), so meta.lockHolder is its id
    // and nothing queues the answer. On a disposed flow lock() resolves at once, and the answer gets what every send
    // there gets: Rejected, with no step and no entry (see lock).
    const result = meta.disposed ? send(message) : dispatchAnswer(target, meta, message, meta.lockHolder);
    return await result.done();
  } finally {
    await send[Symbol.asyncDispose]();
  }
}

/**
 * Dispatches `message`, the answer of a background run, as a send of the lock `lockId`, null for a bare dispatch: the
 * taps are told it (see newRun), and its step runs on the committed snapshot: the row of the run's variant decides it
 * at the run's node, and other states' rows of its name take it (see {@link reduceOutcome}). Unlike a signal, it is
 * not refused when a declared handler has nothing set (see checkHandlersSet in stand-ins.ts), since it only
 * finishes what a send started. The background runs that step starts join no done(): only the runs a send's steps
 * start do. An answer whose run ended while it waited for its turn, so that it is no longer its node's run, is
 * Ignored: unlike one that arrives after its run ended (see onBackgroundRunAnswered), it was sent already, so its turn
 * has an entry, as every queued send's has.
 */
function dispatchAnswer(target: object, meta: StateFlowMeta, message: AnswerMessage, lockId: symbol | null): Result {
  const { backgroundRun, outcome } = message[ANSWER];
  const run = newRun(target, meta, message, {}, lockId);
  const committed = prepareSnapshot(target, meta);
  const key = backgroundRunKey(backgroundRun.call, backgroundRun.ref);
  if (meta.backgroundRuns.get(key) !== backgroundRun) {
    const dropped = `${String(run.signal)} came after its background handler's run ended; the answer is dropped`;
    return finish(run, committed, Verdict.ignored("SF095", dropped));
  }
  // Its step takes the answer now, so the run is over: a step that leaves the variant has nothing to abort.
  meta.backgroundRuns.delete(key);
  const taken = { call: backgroundRun.call, name: outcome.name, data: outcome.data };
  const reduction = reduceOutcome(meta.states, committed, taken, String(run.signal), meta.reducers, meta.byValue);
  return runPlan(run, committed, prepareDispatch(meta, committed, reduction, NOTHING_ABORTED));
}

/**
 * Takes `error`, what `backgroundRun` threw or rejected with: no step runs, the node stays as it is,
 * and the done() of the send that started the run gets a record of kind error. Nothing once the run's signal aborted:
 * it ended, or its timedOut answered.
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
 * Ends `backgroundRun` unanswered, with `reason`: the done() of the send that started it gets a record
 * of kind dropped, an answer after this is dropped, and the run's signal aborts last, so its listeners find the run
 * ended.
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

/** Disposes the DisposableBoxes that the data of `outcome`, an answer of `backgroundRun`, holds and the
 * committed states do not hold. */
function disposeAnswer(target: object, meta: StateFlowMeta, backgroundRun: BackgroundRun, outcome: Outcome): void {
  const carried = [{ call: backgroundRun.call, name: outcome.name, data: outcome.data }];
  disposeCarried(meta, [], carried, prepareSnapshot(target, meta));
}

/**
 * `result`, the result of a send whose steps start the background runs `started`, as a result whose done() also waits
 * for each of them to finish (see BackgroundRun.finished), and resolves to the merge of its own outcome with the result
 * of each answer's step, carrying the records of what it waited for, then for each run its record and those of its
 * answer's step (see Result.done); `result` itself when it started none and no end of its transitions is still to come.
 * `started` is read once those ends ran, since an end that commits after the send returned adds the runs it starts to
 * it (see DispatchRun.backgroundRuns in run.ts).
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

/** The message that carries `outcome`, an answer of `backgroundRun`, to its step (see
 * AnswerMessage). */
function answerMessage(backgroundRun: BackgroundRun, outcome: Outcome): AnswerMessage {
  const name = `${backgroundRun.ref.id}:${outcome.name}`;
  return Object.freeze({
    [MESSAGE_KIND]: "outcome" as const,
    [Symbol.toStringTag]: name,
    [Symbol.toPrimitive]: () => name,
    // What taps and logs read (see OutcomeMessage); the engine takes the answer from [ANSWER].
    handler: backgroundRun.ref.id,
    path: backgroundRun.call.name,
    outcome: outcome.name,
    data: outcome.data,
    [ANSWER]: { backgroundRun, outcome },
  });
}

/** The key of the background run of `ref` on the node of `call` in meta.backgroundRuns. */
function backgroundRunKey(call: HandlerCall, ref: HandlerRef): string {
  return `${ref.id} at ${call.name}`;
}
