/**
 * The public entry, what an application calls. Target, snapshot, node, step, row and fold are defined in outcomes.ts.
 *
 * The path of a send, in the order things happen:
 * - lock (flow.ts) takes the lock; its send runs dispatchNow (flow.ts), or abortTransition (abort.ts) for an abort.
 * - While a transition is pending, queueBehindTransition (queue.ts) keeps the send until drainQueue runs it.
 * - newRun (run.ts) opens the run and its log entry and tells the taps (taps.ts) the signal.
 * - checkHandlersSet (handlers-set.ts) throws (SF103) at the first send while a declared handler has nothing set.
 * - reduce (reducers.ts) runs the reducers; prepareDispatch (plan.ts) plans their answers, each step's diff
 *   (prepareStep) and the checks.
 * - runPlan (flow.ts, also a background answer's way in) runs the plan: runOk (step.ts) for a step, startTransition
 *   (transition.ts) for transitions.
 * - runStep (step.ts) runs the handlers in rounds, folds their outcomes, commits, hands the changes to the subscribers
 *   (applyState), and calls afterCommit.
 * - afterCommit (step.ts) then tells the events (events.ts), runs the commit handlers and disposes what dropped
 *   (disposal.ts), and starts and ends the background runs (background.ts).
 * - failPath (step.ts) runs the failed step when a handler refused the step.
 * - startWork (transition.ts) runs a transition's work; endTransition (transition.ts) ends it in a step.
 * - finish (run.ts) ends each step's log entry and tells the taps the step ended.
 * - The lock's release (flow.ts) waits for the transitions, calls tellRelease (events.ts), hands the lock on.
 *
 * The words the comments build on:
 * - next: the instance a reducer's answer gives its node, which its step commits, or a declared transition's end once
 *   its work succeeded (StateResult in result.ts).
 * - temp: the instance a declared transition keeps its node in while its work runs; the dispatch's first step, the
 *   temp step, commits it (runTempStep in transition.ts).
 * - failed: the instance a reducer names for its node in case its step is refused, or its declared transition fails;
 *   the failed step after the refusal, or the transition's failed end, commits it (runFailedStep in step.ts).
 * - declaring node: the node whose reducer answered with a declared transition (DeclaredAnswer in reducers.ts).
 * - face: the snapshot that commits when every reducer's answer takes its next (or every one its temp, or its failed)
 *   (tree.ts).
 * - adopt: to rebuild an instance a reducer built from another one onto that other one as a step committed it, so the
 *   children the reducer kept come as they stand committed (tree.ts).
 * - floor: a failed step, which commits whatever its handlers answer; their refusals become Errors of its result
 *   (runStep in step.ts).
 * - delivery point: where the declared events of what committed since the last one are decided (events.ts).
 *
 * @example ```ts
 * const audio = defineState<{ volume: number }>()
 *   .name("audio")
 *   .signals({ mute, unmute })
 *   .variant("unmuted", { initial: true })
 *   .variant("muted", {
 *     handlers: {
 *       muteEl: { on: "enter", args: () => ({}), outcomes: { muted: ok(), already: ignored("already muted") } },
 *     },
 *   })
 *   .build();
 *
 * defineFlow(audio.unmuted, { signals: { mute: (s) => audio.muted(s) } });
 *
 * const mediaCtrl = {
 *   audio: { volume: 0.5 }, // applyFlow builds the initial instance from these props
 *   el: document.createElement("video"),
 * };
 *
 * applyFlow(mediaCtrl, [audio], (sm) => {
 *   sm.addHandler(audio.muted.handlers.muteEl, (_args, { answer }) => {
 *     if (mediaCtrl.el.muted) {
 *       return answer.already();
 *     }
 *     mediaCtrl.el.muted = true;
 *     return answer.muted();
 *   });
 * });
 *
 * await using send = await lock(mediaCtrl);
 * send(mute()).expect(ResultKind.OK);
 * ```
 */
import { abortTransition } from "./abort";
import { awaitBackgroundRuns, endBackgroundRun } from "./background";
import { disposeCarried } from "./disposal";
import { tellRelease } from "./events";
import { type Implementations, type StateManager, stateManager } from "./handlers";
import { checkHandlersSet } from "./handlers-set";
import {
  consoleLogHandler,
  emitGrouped,
  getGlobalDispatchContext,
  type StateFlowLogEntry,
  withGlobalLogHandlers,
} from "./logger";
import {
  type DispatchFn,
  type DispatchOptions,
  type DispatchRun,
  disposedError,
  type FlowConfig,
  type FlowSubscriber,
  managementStateMap,
  type Plan,
  prepareSnapshot,
  type StateFlowMeta,
  stateMeta,
} from "./meta";
import type { HandlerSpecs } from "./outcomes";
import { prepareDispatch } from "./plan";
import { queueBehindTransition } from "./queue";
import { isInReducer } from "./reducer-scope";
import { reduce } from "./reducers";
import { Result, Verdict } from "./result";
import { finish, newRun } from "./run";
import type { Signal } from "./signal";
import {
  type AnyDefinition,
  type ArrayToRecord,
  type FlowSnapshot,
  getInitialState,
  getName,
  isStateDef,
  type StateDefinition,
  type StateInstance,
  type StateVariant,
} from "./state";
import { runOk } from "./step";
import { DEF, HANDLERS, VARIANT } from "./symbols";
import { startTransition, workRecords } from "./transition";
import { declaredTree, findAsynchronousEntry, findTransitional, pathName, topLevel } from "./tree";
import { StateFlowError, TransitionAborted } from "./utils";

/**
 * Initializes a state management system on a target object by applying state definitions and registering the
 * implementations of their declared handlers.
 *
 * @param target - The object that will hold the state values and receive state updates
 * @param states - Array of state definitions that define the possible states and transitions
 * @param initializer - Callback that registers the implementations of the handlers the states declare (see
 *   StateManager)
 * @param config - The flow's log handlers, its timers, when a reducer's answer counts as no change, and the states it
 *   starts from (see {@link FlowConfig})
 * @throws StateFlowError if state definitions are invalid or state objects are not found on target, or an initial
 *   instance holds a nested state in a transitional variant, which commits only as the temp of a declared transition,
 *   or, unless it was given (see FlowConfig.start), in an asynchronous variant, which a node enters only as the next of
 *   one; or two definitions declare outcomes of one name: the definitions of the initial instances and those their
 *   `.holds()` declare, at any depth, since every state with a row of that name takes such an outcome
 *
 * @example
 * ```ts
 * // Under each state's name, its initial props: audioState is named "audio", videoState "video".
 * const mediaController = {
 *   audio: { volume: 0.5 },
 *   video: { playing: false }
 * };
 *
 * applyFlow(mediaController, [audioState, videoState], (sm) => {
 *   sm.addHandler(audioState.muted.handlers.muteEl, muteEl);
 *   sm.addHandler(videoState.playing.handlers.pauseEl, pauseEl);
 * });
 * ```
 */
export function applyFlow<TStates extends Array<object>>(
  target: ArrayToRecord<TStates>,
  states: TStates,
  initializer: (sm: StateManager) => void,
  config: FlowConfig = {},
): void {
  // Each outcome name the definitions seen so far declare, with the one that declares it.
  const declaring = new Map<string, AnyDefinition>();
  for (const def of states) {
    if (!isStateDef(def)) {
      throw new StateFlowError("SF009", "Incorrect state definition");
    }
    const name = getName(def);

    const st = target[name];
    if (st == null) {
      throw new StateFlowError("SF010", `State object ${name} not found`);
    }

    // Nested states of the initial instance enter no variant, as the top-level ones do not: no step runs.
    const given = config.start?.[name];
    const initial = given ?? getInitialState(def)(st);
    const transitional = findTransitional(undefined, initial, topLevel(name));
    if (transitional !== null) {
      throw new StateFlowError(
        "SF011",
        `${pathName(transitional)} starts in a transitional variant, which commits only as the temp of a declared transition`,
      );
    }
    // From nothing, every node an instance built here holds counts as entered; a given instance is the same before and
    // after, so it enters none.
    const asynchronous = findAsynchronousEntry(given, initial, topLevel(name));
    if (asynchronous !== null) {
      throw new StateFlowError(
        "SF012",
        `${pathName(asynchronous.path)} starts in ${String(asynchronous.entered[VARIANT])}, whose entry is asynchronous; declare a transition into it`,
      );
    }
    claimOutcomeNames(initial, declaring);
    Object.defineProperty(target, name, { value: initial });
  }

  const logHandlers = config.logHandlers?.length ? config.logHandlers : [consoleLogHandler];
  const flowName = String(Symbol.toStringTag in target ? target[Symbol.toStringTag] : target.constructor.name);

  const implementations: Implementations = new Map();
  managementStateMap.set(target, {
    // globalThis's setTimeout and clearTimeout are looked up at each call, so fake timers installed later apply, and
    // called with the global object as `this`, which a browser requires of them.
    timers: config.timers ?? globalThis,
    byValue: config.equalAnswers === "value",
    implementations,
    standIn: null,
    checked: false,
    backgroundRuns: new Map(),
    logHandlers,
    states: states as StateDefinition[],
    reducers: new Map(),
    pending: [],
    aborting: null,
    inStep: false,
    queue: [],
    lockHolder: null,
    lockQueue: [],
    logGroup: null,
    flowSubscribers: new Set(),
    deliveries: 0,
    toldStates: {},
    listeners: new Map(),
    name: flowName,
    disposed: false,
  });

  const meta = stateMeta(target);
  // The initial states are read through the meta, so only once it is registered.
  meta.toldStates = prepareSnapshot(target, meta);
  initializer(stateManager(implementations));
}

/**
 * Adds to `declaring` the names of the outcomes their handlers declare in the definition of `x` and in those its
 * `.holds()` declare, at any depth (see declaredTree), each with its definition. Every state with a row of an outcome's
 * name takes an outcome of that name, so one definition of a flow declares it, on one variant or several.
 *
 * @throws StateFlowError when `declaring` gives a name to another definition already
 */
function claimOutcomeNames(x: StateInstance, declaring: Map<string, AnyDefinition>): void {
  for (const def of declaredTree([x[VARIANT][DEF]])) {
    // A definition's own enumerable values are its variants.
    const names = Object.values(def).flatMap((variant: StateVariant) =>
      Object.values(variant[HANDLERS] as HandlerSpecs).flatMap((spec) => Object.keys(spec.outcomes)),
    );
    for (const name of names) {
      const other = declaring.get(name) ?? def;
      if (other !== def) {
        throw new StateFlowError(
          "SF014",
          `${String(other)} and ${String(def)} both declare an outcome named ${name}; every state with a row of that name takes it, so one state of a flow declares it`,
        );
      }
      declaring.set(name, def);
    }
  }
}

/**
 * Dispatches a signal to trigger state transitions in the target object, without a lock.
 *
 * It throws under a held lock or a pending transition (see the guards below), so it serves synchronous teardown,
 * bootstrap before any lock, and the abort of a pending transition that another caller's lock holds (`{ abort: true }`,
 * which skips the lock). Every other caller takes a lock, `await using send = await lock(target)`, so its signals queue
 * behind a transition in flight instead of throwing.
 *
 * @param target - Object containing the states to be updated
 * @param signal - Signal object that triggers state transitions
 * @param options - `abort`: abort the pending transitions this signal's rows answer for (see DispatchOptions);
 *   `mute`: write no log entry
 * @returns Result object indicating success, failure, or transition status; while a declared transition
 *   runs, a pending result whose `done()` resolves to the end it reached
 * @throws StateFlowError inside a reducer or inside this target's own dispatch, under a held lock, or
 *   while a transition is pending (unless `abort` is set); and when the target is no flow, or its flow is disposed.
 *   The target's first dispatch or send, an abort with nothing pending included, throws when a handler its flow
 *   declares has nothing set for it (see listHandlers in handlers-set.ts), naming each; so does the first after
 *   replaceHandlers' dispose
 *
 * @example
 * ```ts
 * // Preferred: acquire a lock so dispatches queue instead of throwing.
 * await using send = await lock(player);
 * await send(signals.play()).expect(ResultKind.OK, ResultKind.Ignored).done();
 * await send(signals.seek({ time: 50 })).done();
 * // lock released automatically at scope exit
 *
 * // Synchronous teardown or bootstrap before any lock, where an async lock cannot be awaited
 * // (e.g. page-unload, or a constructor before any lock exists):
 * dispatch(player, signals.dispose({ reason: "page unloaded" }));
 *
 * // Abort the transitions another caller's lock is waiting on, those stop's rows answer for:
 * dispatch(player, signals.stop(), { abort: true });
 * ```
 */
export function dispatch(target: object, signal: Signal, options: DispatchOptions = {}): Result {
  // Reducers are pure — no dispatch, no side effects. Fail fast with a clear
  // message here before the lock/transition checks below get a chance to run.
  if (isInReducer()) {
    throw new StateFlowError("SF015", "Cannot dispatch from inside a reducer");
  }
  const meta = stateMeta(target);
  if (meta.inStep) {
    throw new StateFlowError("SF016", `Cannot dispatch to ${meta.name} from inside its own dispatch`);
  }
  // An abort skips the lock: its holder is waiting for the very transitions the abort ends.
  if (options.abort && meta.pending.length > 0) {
    return abortTransition(target, meta, signal, options, null);
  }
  if (meta.lockHolder != null) {
    if (options.abort) {
      // An abort races the transition's end by nature, so finding nothing to abort is a result.
      return Verdict.rejected("SF017", "nothing to abort: no transition is pending and the lock is held").withSignal(
        signal,
      );
    }
    throw new StateFlowError("SF018", "Lock is held. Use `await using send = await lock(target)` for queued access");
  }
  if (meta.pending.length > 0) {
    throw new StateFlowError(
      "SF019",
      `A transition is pending on ${meta.name}; use lock() to queue, or { abort: true }`,
    );
  }

  return dispatchNow(target, meta, signal, options, null);
}

/**
 * Acquires an exclusive lock on the target for dispatching multiple signals.
 * Use with `await using` for automatic cleanup.
 *
 * While a declared transition is pending, the returned `send` queues each signal and returns a pending
 * result; the queued signals are reduced in order once no transition is pending. `send(signal, { abort: true })`
 * aborts pending transitions instead (see {@link DispatchOptions}).
 *
 * Once disposeFlow ran, every send answers Rejected "<name> is disposed", with no log entry and nothing dispatched,
 * whatever its lock: one taken before the dispose, one whose wait for its turn or for a pending transition the dispose
 * ended, or one asked for afterwards, which lock() resolves at once, even while a lock taken before is held. A caller
 * needs no catch, and one that expects OK throws, as expect does for any kind it does not list. The release of a lock
 * taken before the dispose still flushes the entries its label buffered until then.
 *
 * @param target - Object containing the states to lock
 * @param label - Optional short label for the critical section. When given, every entry logged
 *   inside the lock is buffered and flushed together under one `console.group(label)` on release,
 *   so a multi-signal operation reads as a single unit (see `emitGrouped`). Because entries are
 *   buffered, a labeled lock's logs appear together at release rather than one-by-one in real time
 *   — that delay is what makes correct nesting possible. Omit the label for unchanged, immediate
 *   per-entry logging.
 * @returns A callable DispatchFn that dispatches signals while holding the lock, and answers every signal Rejected
 *   once the flow is disposed; it throws, as dispatch does, when a declared handler has nothing set for it
 * @throws StateFlowError (the promise rejects) when the target is no flow
 *
 * @example
 * ```ts
 * await using send = await lock(player, "player play request");
 * await send(signals.play()).done();
 * await send(signals.seek({ time: 50 })).done();
 * // lock released automatically at scope exit; the two signals log under one "player play request" group
 * ```
 */
export async function lock(target: object, label?: string): Promise<DispatchFn> {
  // stateMeta throws for a disposed flow, which lock() answers with the sender below: it is called only for a target
  // never applied.
  const meta = managementStateMap.get(target) ?? stateMeta(target);
  const id = Symbol("lock");

  // Captured SYNCHRONOUSLY at call time — an async function body runs in the caller's stack
  // up to its first await, so for UI-triggered locks this still executes inside the
  // interaction event's synchronous propagation (the whole point: by the time `send()` runs,
  // microtask hops have long left that stack). Null without a provider — the default.
  const dispatchContext = label != null ? getGlobalDispatchContext() : null;
  const lockRequestedAt = dispatchContext != null ? Date.now() : 0;

  const dispose = async (): Promise<void> => {
    if (meta.lockHolder !== id) {
      return;
    }

    // Wait for the pending transitions before releasing. An abort or a queued send can start new ones
    // when they end, so wait until none is pending.
    while (meta.pending.length > 0) {
      await Promise.all(meta.pending.map((t) => t.promise));
    }

    // Flush this lock's buffered entries as one grouped console block before handing off, so a
    // following lock's signals never interleave with ours. We still hold the lock here, so no
    // other dispatch can add to the group. allSettled keeps a rejected finish from dropping the
    // rest of the group.
    const group = meta.logGroup;
    if (group != null) {
      meta.logGroup = null;
      const settled = await Promise.allSettled(group.pending);
      const entries: StateFlowLogEntry[] = [];
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          entries.push(outcome.value);
        }
      }
      emitGrouped(withGlobalLogHandlers(meta.logHandlers), group.label, entries, group.context);
    }

    // A delivery point of declared events: every commit made while this lock was held or being taken, a background
    // run's fold during the awaits above included. A disposed flow holds no states to compare.
    if (!meta.disposed) {
      tellRelease(target, meta);
    }

    // Hand ownership directly to the next waiter (no null-gap), else free the lock.
    const next = meta.lockQueue.shift();
    if (next) {
      meta.lockHolder = next.id;
      next.resolve();
    } else {
      meta.lockHolder = null;
    }
  };

  const send: DispatchFn = Object.assign(
    (signal: Signal, options: DispatchOptions = {}): Result => {
      // Once disposeFlow ran, every send answers Rejected, whatever this lock's state (see disposeFlow).
      if (meta.disposed) {
        return Verdict.rejected("SF008", `${meta.name} is disposed`).withSignal(signal);
      }
      if (meta.lockHolder !== id) {
        throw new StateFlowError("SF020", "Lock has been released");
      }
      // Reducers are pure. Checked before the queue and the abort below, which would otherwise accept it.
      if (isInReducer()) {
        throw new StateFlowError("SF015", "Cannot dispatch from inside a reducer");
      }
      if (meta.inStep) {
        throw new StateFlowError("SF016", `Cannot dispatch to ${meta.name} from inside its own dispatch`);
      }
      if (meta.pending.length > 0) {
        return options.abort
          ? abortTransition(target, meta, signal, options, id)
          : queueBehindTransition(meta, signal, () => dispatchNow(target, meta, signal, options, id));
      }

      return dispatchNow(target, meta, signal, options, id);
    },
    { [Symbol.asyncDispose]: dispose },
  );

  // A disposed flow has no lock to hand: lock() resolves at once, even while a lock taken before the dispose is held.
  if (meta.disposed) {
    return send;
  }

  // Claim ownership. If the lock is held OR anyone is already queued, wait our FIFO turn; otherwise take it
  // immediately. This claim is SYNCHRONOUS (no await between the check and the assignment), so two concurrent lock()
  // calls can never both take it. dispose() hands ownership DIRECTLY to the next waiter (sets lockHolder = next.id
  // before resolving), so lockHolder is never null while a waiter is about to resume: a racing lock() cannot slip in
  // front of a woken waiter and invalidate its handle ("Lock has been released").
  if (meta.lockHolder != null || meta.lockQueue.length > 0) {
    // dispose() resumes it with meta.lockHolder = id already set; disposeFlow resumes it and hands nothing over.
    await new Promise<void>((resolve) => meta.lockQueue.push({ id, resolve }));
  } else {
    meta.lockHolder = id;
  }

  // disposeFlow ended the wait, or ran after a release handed this lock() the lock. Return before sync(), which throws
  // on a disposed flow, and before the label's group, which would take the place of the one that a lock taken before
  // the dispose still flushes.
  if (meta.disposed) {
    return send;
  }

  // We now hold the lock exclusively; drain any in-flight async transition before
  // the caller dispatches. (The previous holder's dispose already awaited its own
  // transition before handing off, so this is normally a no-op.)
  await sync(target);

  // Start buffering this critical section's log entries so they flush as one labeled group on
  // release. Set AFTER sync() so entries drained from a previous holder don't join this group.
  if (label != null) {
    // The wait between requesting and holding the lock (queue + transition drain) is the
    // window in which a user gesture's transient activation can expire — surface it when
    // it is long enough to matter.
    const lockWaitMs = dispatchContext != null ? Date.now() - lockRequestedAt : 0;
    const context =
      dispatchContext != null && lockWaitMs >= 5 ? `${dispatchContext} [lock ${lockWaitMs}ms]` : dispatchContext;
    meta.logGroup = { label, pending: [], context };
  }

  return send;
}

/**
 * Reduces `signal` from the committed snapshot and runs what its reducers decided, as a send of the lock `lockId`, null
 * for a bare dispatch. Does not check the lock, a pending transition or re-entry: its callers do. Throws SF103 unless
 * every declared handler is set (see checkHandlersSet in handlers-set.ts). When the steps started background runs, the
 * result's done() waits for them too (see {@link awaitBackgroundRuns}).
 */
function dispatchNow(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): Result {
  // The taps are told the dispatch first, so a tool that stands in for the handlers of each target it is told of
  // does so before the check.
  const run = newRun(target, meta, signal, options, null, lockId);
  const committed = prepareSnapshot(target, meta);
  if (!meta.checked) {
    checkHandlersSet(target, meta);
  }
  const reduction = reduce(meta.states, committed, signal, meta.reducers, meta.byValue);
  return awaitBackgroundRuns(
    runPlan(run, committed, prepareDispatch(meta, committed, reduction, [])),
    run.backgroundRuns,
  );
}

/** Runs `plan`, what a dispatch's reducers decided on `committed`: its refusal or Ignored as the run's result, or its
 * first step, a declared transition's temp step included. */
export function runPlan(run: DispatchRun, committed: FlowSnapshot, plan: Result | Plan): Result {
  if (plan instanceof Result) {
    return finish(run, committed, plan);
  }
  return plan.reduction.declared.length > 0 ? startTransition(run, plan) : runOk(run, plan);
}

/**
 * Waits until no declared transition is pending on the target.
 *
 * @param target - Object containing states that may be transitioning
 * @returns Promise that resolves when no transition is pending; an abort or a queued send can start a new
 *   transition when one ends, and sync() waits for that one too
 * @throws StateFlowError if target object is not initialized with applyFlow, or its flow is disposed
 *
 * @example
 * ```ts
 * // Wait for a pending transition to end, then read the state it reached.
 * await sync(player);
 * console.log(String(player.driver));
 * ```
 */
export async function sync(target: object): Promise<void> {
  const meta = stateMeta(target);
  while (meta.pending.length > 0) {
    await Promise.all(meta.pending.map((t) => t.promise));
  }
}

/**
 * Waits until the flow has nothing left to deliver: every delivery set on the flow's timers has run (the payloads of
 * events and the changes of subscribers), and so has every delivery that a commit they made in turn set. The locks they
 * ask for are served before it resolves: lock() claims its place in the lock's queue synchronously, inside the call, so
 * once the deliveries ran, a lock that settled takes queues behind every lock they asked for, and settled releases it
 * at once. That lock, like every lock, also waits for a pending declared transition to end (see sync), so settled waits
 * for it too. A lock that a delivery asks for only after an await of its own may come later and is not waited for. On a
 * disposed flow it waits for the deliveries set before disposeFlow and takes no lock, since a disposed flow hands none.
 * With nothing to deliver, the lock free and no transition pending, it resolves without waiting for a timer. Awaited by
 * a caller that holds the target's lock, it never resolves, since its own lock() waits for that one.
 *
 * @param target - Object initialized with {@link applyFlow}, its flow disposed or not
 * @returns Promise that resolves once no delivery is left, the locks asked for before were served, and a pending
 *   declared transition ended
 * @throws StateFlowError (the promise rejects) when the target is no flow, or when disposeFlow runs while settled
 *   waits for the lock, behind its holder or for the transition the lock waits for
 *
 * @example
 * ```ts
 * disposeFlow(player);
 * await settled(player); // the events of the last commits have fired
 * ```
 */
export async function settled(target: object): Promise<void> {
  // stateMeta refuses a disposed flow, which settled waits on too: it is called only for a target never applied.
  const meta = managementStateMap.get(target) ?? stateMeta(target);

  do {
    // Each turn of the flow's timers runs deliveries, and one that commits sets more, so the count is read again.
    while (meta.deliveries > 0) {
      await new Promise<void>((resolve) => meta.timers.setTimeout(resolve, 0));
    }

    if (meta.disposed) {
      return;
    }

    // Taken and released at once: it comes after every lock the deliveries asked for, whose sends may set more.
    const send = await lock(target);
    await send[Symbol.asyncDispose]();

    // disposeFlow ran while the lock was awaited, behind its holder or for a transition: settled rejects (see @throws).
    if (meta.disposed) {
      throw disposedError(meta);
    }
  } while (meta.deliveries > 0);
}

/**
 * Subscribes to committed state changes of a flow, observation-only.
 *
 * A `subscribeFlow` subscriber cannot influence the flow at all: it receives a plain FlowChange value (meta.ts), with
 * the real, frozen `prev`/`next` state instances, and has no handle to dispatch or mutate flow state. It runs strictly
 * AFTER the state has committed, each change on its own turn of the flow's timers (see {@link FlowConfig}), so nothing
 * it does can reorder or block the dispatch. A throwing subscriber is isolated — it never affects the dispatch or other
 * subscribers.
 *
 * One FlowChange is delivered per node that changed in a commit: each top-level state that changed, and each
 * nested node inside it that changed, at any depth, with its path, in pre-order. With no subscribers registered,
 * dispatch is entirely unaffected and pays nothing.
 *
 * @param target - Object initialized with {@link applyFlow}
 * @param subscriber - Observation-only callback invoked once per changed node, post-commit
 * @returns A Disposable — dispose it (e.g. via `using`) to stop delivery
 * @throws StateFlowError if `target` was not initialized with {@link applyFlow}, or its flow is disposed
 *
 * @example
 * ```ts
 * using sub = subscribeFlow(player, (change) => {
 *   console.log(`${change.flowName}.${change.stateName}: ${change.prevVariant} -> ${change.nextVariant}`);
 *   // change.prev / change.next are the real, readable state instances
 * });
 * ```
 */
export function subscribeFlow(target: object, subscriber: FlowSubscriber): Disposable {
  const meta = stateMeta(target);
  meta.flowSubscribers.add(subscriber);
  return {
    [Symbol.dispose]: () => {
      meta.flowSubscribers.delete(subscriber);
    },
  };
}

/**
 * Tears a flow down: removes its handlers, its events' listeners and its state properties, then disposes every
 * DisposableBox the final states hold (see DisposableBox). A pending declared transition ends with no further commit:
 * its `done()` resolves to an Error, in which each of its declared transition handlers gives a record of kind error
 * carrying a TransitionAborted of kind disposed, "flow disposed"; so do the `done()` of an abort waiting for its work,
 * at once, and every send queued behind it. Its work's signal aborts last, with that TransitionAborted, once the
 * teardown is done, and the DisposableBoxes of its next as planned and of the work's results are disposed then, or as
 * those results settle (see startWork in transition.ts). No exit handler runs; the signal is the work's only notice to
 * release what it holds. Every background run (see HandlerSpec) is aborted the same way, after it: the done() of the
 * send that started it gets a record of kind dropped, and its late answer is dropped, with its DisposableBoxes. From
 * then on every send answers Rejected "<name> is disposed", whatever its lock, one taken before included, and every
 * lock() still waiting, or called afterwards, resolves to such a sender (see lock). Every other call on the target
 * afterwards throws a StateFlowError "<name> is disposed", except settled (below) and disposeFlow: a second call does
 * nothing, so a listener of the work's signal may dispose its own target. The deliveries set before it still run: an
 * event's and a subscriber's arrive (see settled).
 *
 * @param target - Object initialized with {@link applyFlow}
 * @throws StateFlowError inside a reducer, or inside this target's own dispatch (a handler of its step);
 *   dispose it after the dispatch returns. Also when the target was never applied
 */
export function disposeFlow(target: object): void {
  if (isInReducer()) {
    throw new StateFlowError("SF042", "Cannot dispose a flow from inside a reducer");
  }
  if (managementStateMap.get(target)?.disposed) {
    return;
  }
  const meta = stateMeta(target);
  if (meta.inStep) {
    throw new StateFlowError("SF043", `Cannot dispose ${meta.name} from inside its own dispatch`);
  }
  const pending = meta.pending.splice(0);
  const backgroundRuns = [...meta.backgroundRuns.values()];
  const disposed = new TransitionAborted("disposed", "SF046", "flow disposed");
  for (const t of pending) {
    meta.timers.clearTimeout(t.timer);
    t.resolve(
      Verdict.error(
        new StateFlowError(
          "SF044",
          `flow disposed during the transition of ${pathName(t.declared.node.path)} to ${String(t.declared.next[VARIANT])}`,
        ),
      ).withOutcomes(workRecords(t.works, disposed)),
    );
  }
  for (const queued of meta.queue.splice(0)) {
    queued.settle(
      Verdict.error(
        new StateFlowError("SF045", `flow disposed before ${queued.signal[Symbol.toStringTag]} was reduced`),
      ),
    );
  }
  // A lock() still waiting its turn would wait forever once the holder has nothing to hand over: end its wait now. It
  // resumes once `disposed` is set below, and answers with a sender that holds nothing (see lock).
  for (const waiter of meta.lockQueue.splice(0)) {
    waiter.resolve();
  }
  meta.implementations.clear();
  meta.standIn = null;
  meta.reducers.clear();
  meta.listeners.clear();
  const final = prepareSnapshot(target, meta);
  for (const state of meta.states) {
    Reflect.deleteProperty(target, state[Symbol.toStringTag]);
  }
  meta.disposed = true;

  // A dispose that calls the flow finds it disposed. No state stays, so every DisposableBox the final states hold goes.
  disposeCarried(meta, [final], [], {});

  // Last: abort() runs the signals' listeners inside the call, and a listener that disposes the target again
  // must find it disposed. During an abort's wait the signal has aborted already and keeps its first reason.
  for (const t of pending) {
    t.controller.abort(disposed);
  }
  for (const backgroundRun of backgroundRuns) {
    endBackgroundRun(meta, backgroundRun, disposed);
  }
}
