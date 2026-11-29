/**
 * The public entry, what an application calls.
 *
 * The words it takes from other modules:
 * - target, snapshot, node, step, row and fold (outcomes.ts).
 * - a run (run.ts): one dispatch with its log entry.
 * - a tap (taps.ts): a tool's observer of every flow of the page.
 * - a pending transition (transition.ts): a declared transition whose work runs between its temp step and its end.
 * - an answer's next, temp and failed states, and a declaring node (transition.ts).
 * - the snapshots a plan is made of: committed, nextFace, tempFace and failedFace (plan.ts).
 * - a face and to adopt (tree.ts).
 * - a step's rounds (step.ts).
 * - a background run (background.ts): the run of a handler that answers without the lock.
 * - a delivery point of events (events.ts).
 *
 * The path of a send, in the order things happen:
 * - lock (flow.ts) takes the lock, which gives one caller at a time the target's sends. Its send runs dispatchNow
 *   (flow.ts), or abortTransition (abort.ts) for an abort of a pending transition.
 * - queueBehindTransition (queue.ts) keeps a send made while a transition is pending until drainQueue runs it.
 * - newRun (run.ts) opens the run and tells the taps the signal.
 * - checkHandlersSet (stand-ins.ts) throws (SF103) at the first send while a declared handler has nothing set.
 * - reduce (reducers.ts) runs the reducers. prepareDispatch (plan.ts) plans their answers: the plan, its first step's
 *   diff (prepareStep), and the checks.
 * - runPlan (transition.ts) runs the plan, for a send, an abort and a background handler's answer alike: runOk
 *   (step.ts) for a step, startTransition (transition.ts) for transitions.
 * - runStep (step.ts) runs the handlers in rounds, folds their outcomes, commits, hands the changes to the subscribers
 *   (applyState), and calls afterCommit.
 * - afterCommit (step.ts) tells the events (events.ts), runs the commit handlers, disposes the DisposableBoxes the
 *   states dropped (disposal.ts), and starts and ends the background runs (background.ts).
 * - failPath (step.ts) runs the failed step, which commits the failed states, when a handler refused the step.
 * - startWork (transition.ts) runs a transition's work; endTransition (transition.ts) ends it in a step.
 * - finish (run.ts) ends each step's log entry and tells the taps the step ended.
 * - The lock's release (flow.ts) waits for the transitions, calls tellRelease (events.ts), and hands the lock on.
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
  disposedError,
  type FlowConfig,
  type FlowSubscriber,
  managementStateMap,
  metaEvenIfDisposed,
  prepareSnapshot,
  type StateFlowMeta,
  stateMeta,
} from "./meta";
import type { HandlerSpecs } from "./outcomes";
import { prepareDispatch } from "./plan";
import { queueBehindTransition } from "./queue";
import { isInReducer } from "./reducer-scope";
import { reduce } from "./reducers";
import { type Result, Verdict } from "./result";
import { NOTHING_ABORTED, newRun } from "./run";
import type { Signal } from "./signal";
import { checkHandlersSet } from "./stand-ins";
import {
  type AnyDefinition,
  type ArrayToRecord,
  getInitialState,
  getName,
  isStateDef,
  type StateDefinition,
  type StateInstance,
  type StateVariant,
} from "./state";
import { DEF, HANDLERS, VARIANT } from "./symbols";
import { runPlan, workRecords } from "./transition";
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
 * @param config - The flow's options (see {@link FlowConfig}):
 *   - `logHandlers`: where its log entries go;
 *   - `timers`: what its timers go through;
 *   - `equalAnswers`: when a reducer's answer counts as no change;
 *   - `start`: the states it starts from.
 * @throws StateFlowError
 *   - SF009: an element of `states` is no state definition.
 *   - SF010: the target holds no props under a state's name.
 *   - SF011: an initial instance, or a nested state it holds, is in a transitional variant, which commits only as the
 *     temp state of a declared transition.
 *   - SF012: an initial instance that FlowConfig.start did not give, or a nested state it holds, is in an asynchronous
 *     variant, which a node enters only as the next state of a declared transition.
 *   - SF014: two definitions declare outcomes of one name. They are the definitions of the initial instances and those
 *     their `.holds()` declare, at any depth, since every state with a row of that name takes such an outcome.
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
    handlersReplacedBy: null,
    handlersVerifiedSet: false,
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
    deliveriesWaiting: 0,
    statesAtLastDelivery: {},
    listeners: new Map(),
    name: flowName,
    disposed: false,
  });

  const meta = stateMeta(target);
  // The initial states are read through the meta, so only once it is registered.
  meta.statesAtLastDelivery = prepareSnapshot(target, meta);
  initializer(stateManager(implementations));
}

/**
 * Adds to `declaring` the names of the outcomes declared by the handlers of `x`'s definition and of the definitions
 * its `.holds()` declare, at any depth (see declaredTree), each with its definition. Every state with a row of an
 * outcome's name takes an outcome of that name, so one definition of a flow declares it, on one variant or several.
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
 * It throws under a held lock or a pending transition, so it serves three callers:
 * - synchronous teardown;
 * - bootstrap before any lock;
 * - the abort of a pending transition that another caller's lock holds (`{ abort: true }`, which skips the lock).
 *
 * Every other caller takes a lock, `await using send = await lock(target)`, so its signals queue behind a transition
 * in flight instead of throwing.
 *
 * @param target - Object containing the states to be updated
 * @param signal - Signal object that triggers state transitions
 * @param options - `abort`: abort the pending transitions this signal's rows answer for (see DispatchOptions);
 *   `mute`: write no log entry
 * @returns Result object indicating success, failure, or transition status. While a declared transition runs, a
 *   pending result whose `done()` resolves to the end it reached.
 * @throws StateFlowError
 *   - SF015: inside a reducer.
 *   - SF016: inside this target's own dispatch.
 *   - SF007: the target is no flow. SF008: its flow is disposed.
 *   - SF018: under a held lock, unless `abort` is set.
 *   - SF019: while a transition is pending, unless `abort` is set.
 *   - SF103: at the target's first dispatch or send, an abort with nothing pending included, when a handler its flow
 *     declares has nothing set for it (see listHandlers in stand-ins.ts), naming each. So does the first after
 *     replaceHandlers' dispose.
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
 * Acquires an exclusive lock on the target for dispatching multiple signals. Use with `await using` for automatic
 * cleanup: the release waits for the pending declared transitions, then hands the lock to the next caller.
 *
 * While a declared transition is pending, `send` queues each signal and returns a pending result. The queued signals
 * are reduced in order once none is pending. `send(signal, { abort: true })` aborts pending transitions instead (see
 * {@link DispatchOptions}).
 *
 * Once disposeFlow ran:
 * - every send answers Rejected "<name> is disposed", with no log entry and nothing dispatched, whatever its lock;
 * - lock() resolves at once, even while a lock taken before is held.
 *
 * So a caller needs no catch, and one that expects OK throws. The release of a lock taken before the dispose still
 * flushes its label's entries.
 *
 * @param target - Object containing the states to lock
 * @param label - Optional short label: every entry logged inside the lock is buffered and flushed on release under one
 *   `console.group(label)` (see `emitGrouped`); without it, each entry is logged as it comes
 * @returns The lock's send, which throws, as dispatch does, when a declared handler has nothing set for it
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
  // A disposed flow is answered with the sender below.
  const meta = metaEvenIfDisposed(target);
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
 * for a bare dispatch. It does not check the lock, a pending transition or re-entry: its callers do. It throws SF103
 * unless every declared handler is set (see checkHandlersSet in stand-ins.ts). When the steps started background runs,
 * the result's done() waits for them too (see {@link awaitBackgroundRuns}).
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
  const run = newRun(target, meta, signal, options, lockId);
  const committed = prepareSnapshot(target, meta);
  if (!meta.handlersVerifiedSet) {
    checkHandlersSet(target, meta);
  }
  const reduction = reduce(meta.states, committed, signal, meta.reducers, meta.byValue);
  return awaitBackgroundRuns(
    runPlan(run, committed, prepareDispatch(meta, committed, reduction, NOTHING_ABORTED)),
    run.backgroundRuns,
  );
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
 * events and the changes of subscribers), and so has every delivery that a commit they made in turn set.
 * - The locks the deliveries ask for are served before it resolves. lock() claims its place in the lock's queue
 *   synchronously, inside the call, so the lock settled takes once the deliveries ran queues behind every lock they
 *   asked for, and settled releases it at once.
 * - That lock, like every lock, waits for a pending declared transition to end (see sync), so settled waits for it too.
 * - A lock that a delivery asks for only after an await of its own may come later and is not waited for.
 * - On a disposed flow it waits for the deliveries set before disposeFlow and takes no lock, since a disposed flow
 *   hands none.
 * - With nothing to deliver, the lock free and no transition pending, it resolves without waiting for a timer.
 * - Awaited by a caller that holds the target's lock, it never resolves, since its own lock() waits for that one.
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
  // settled waits on a disposed flow too.
  const meta = metaEvenIfDisposed(target);

  do {
    // Each turn of the flow's timers runs deliveries, and one that commits sets more, so the count is read again.
    while (meta.deliveriesWaiting > 0) {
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
  } while (meta.deliveriesWaiting > 0);
}

/**
 * Subscribes to committed state changes of a flow, observation-only.
 *
 * A subscriber cannot influence the flow:
 * - It receives a plain FlowChange value (meta.ts), with the real, frozen `prev` and `next` state instances, and has no
 *   handle to dispatch or to change the flow's states.
 * - It runs after the state has committed, each change on its own turn of the flow's timers (see {@link FlowConfig}),
 *   so nothing it does can reorder or block the dispatch.
 * - Its throw never affects the dispatch or the other subscribers.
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
 * DisposableBox the final states hold (see DisposableBox).
 *
 * A pending declared transition ends with no further commit:
 * - Its `done()` resolves to an Error. Each of its declared transition handlers gives a record of kind error in it,
 *   carrying a TransitionAborted of kind disposed, "flow disposed".
 * - So do the `done()` of an abort waiting for its work, at once, and every send queued behind it.
 * - Its work's signal aborts last, with that TransitionAborted, once the teardown is done. The DisposableBoxes of its
 *   next state as planned and of the work's results are disposed then, or as those results settle (see startWork in
 *   transition.ts).
 * - No exit handler runs: the signal is the work's only notice to release what it holds.
 *
 * Every background run (see BackgroundSpec) is aborted the same way, after it. The done() of the send that started it
 * gets a record of kind dropped, and its late answer is dropped, with its DisposableBoxes.
 *
 * Afterwards:
 * - every send answers Rejected "<name> is disposed", whatever its lock, one taken before included;
 * - every lock() still waiting, or called afterwards, resolves to such a sender (see lock);
 * - a second disposeFlow does nothing, so a listener of the work's signal may dispose its own target;
 * - settled waits for the deliveries set before, which still run: an event's and a subscriber's arrive;
 * - every other call on the target throws a StateFlowError "<name> is disposed".
 *
 * @param target - Object initialized with {@link applyFlow}
 * @throws StateFlowError inside a reducer, or inside this target's own dispatch (a handler of its step);
 *   dispose it after the dispatch returns. Also when the target was never applied
 */
export function disposeFlow(target: object): void {
  if (isInReducer()) {
    throw new StateFlowError("SF042", "Cannot dispose a flow from inside a reducer");
  }
  const meta = metaEvenIfDisposed(target);
  if (meta.disposed) {
    return;
  }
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
  meta.handlersReplacedBy = null;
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
