/**
 * The calls an application makes on a target. applyFlow sets a flow up on it. dispatch and a lock's send send it a
 * signal. sync and settled wait for it. subscribeFlow observes its commits, and disposeFlow tears it down.
 * - lock is in parts, in the order they run: lock takes the lock (tryLock only when no lock is held and no declared
 *   transition is pending), sendUnderLock is its send, releaseLock releases it.
 *   openLogGroup and emitLogGroup handle a labeled lock's log group: opened once the lock is held, emitted at the
 *   release.
 * - dispatchNow runs a send once its caller has checked that it may run now.
 *
 * Its words, defined at the top of index.ts: a target, a signal, a run, a step, a declared transition, pending, the
 * queue, the lock, a background run.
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
  type LogGroup,
  managementStateMap,
  metaEvenIfDisposed,
  prepareSnapshot,
  type StateFlowMeta,
  stateMeta,
} from "./meta";
import { prepareDispatch } from "./plan";
import { queueBehindTransition } from "./queue";
import { isInReducer } from "./reducer-scope";
import { reduce } from "./reducers";
import { Result, Verdict } from "./result";
import { finish, newRun } from "./run";
import type { Signal } from "./signal";
import { checkHandlersSet } from "./stand-ins";
import {
  type AnyDefinition,
  type ArrayToRecord,
  defineFlowCalls,
  getInitialState,
  getName,
  isStateDef,
  type StateDefinition,
  takenRowsOf,
} from "./state";
import { DEF, VARIANT } from "./symbols";
import { endPendingAtDispose } from "./transition-end";
import { runPlan } from "./transition-start";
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
 *   - SF105: a variant of the definitions of the initial instances, or of those their `.holds()` declare at any depth,
 *     takes one handler's outcome twice under `takes` (see takenRowsOf in state.ts). What a `from` of `takes` throws is
 *     thrown here too.
 *
 * @example
 * ```ts
 * // Under each state's name, its initial props: audioState is named "audio", videoState "video".
 * const mediaController = {
 *   audio: { volume: 0.5 },
 *   video: { playing: false }
 * };
 *
 * // audioMuted and videoPlaying are what the defineFlow calls of audio.muted and video.playing returned.
 * applyFlow(mediaController, [audioState, videoState], (sm) => {
 *   sm.implement(audioMuted.muteEl, muteEl);
 *   sm.implement(videoPlaying.pauseEl, pauseEl);
 * });
 * ```
 */
export function applyFlow<TStates extends Array<object>>(
  target: ArrayToRecord<TStates>,
  states: TStates,
  initializer: (sm: StateManager) => void,
  config: FlowConfig = {},
): void {
  // A disposed target keeps its final instances (see disposeFlow) and takes no second flow.
  const earlier = managementStateMap.get(target);
  if (earlier?.disposed) {
    throw disposedError(earlier);
  }
  // The definitions of the initial instances. One that FlowConfig.start gives may be of another definition than the
  // state's own, and the flow holds that one.
  const roots: AnyDefinition[] = [];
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
    roots.push(initial[VARIANT][DEF]);
    Object.defineProperty(target, name, { value: initial });
  }
  // A definition's own enumerable values are its variants. Each variant's defineFlow has run by now, unless it runs
  // later: a `from` that throws and two rows of one handler's outcome surface here.
  for (const def of declaredTree(roots)) {
    for (const variant of Object.values(def)) {
      takenRowsOf(variant);
    }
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
    handlersVerifiedAt: -1,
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
    releaseWritesEntry: false,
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
 *   `mute`: write no log entry, or with `"ignored"` none for an Ignored result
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
  const meta = checkCanDispatch(target);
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
  const { meta, id, send } = newLock(target);
  // Read before the first await. An async function runs in its caller's stack up to there, so a lock() called from a
  // UI event still runs inside that event's dispatch. A later send() runs after microtask hops that left it long
  // before.
  // The context is null without a provider (setGlobalDispatchContextProvider in logger.ts), the default.
  const context = label != null ? getGlobalDispatchContext() : null;
  const askedAt = Date.now();

  // On a disposed flow lock() claims nothing: it resolves at once, even while a lock taken before the dispose is held.
  if (meta.disposed) {
    return send;
  }

  // The lock is taken at once when it is free and nobody waits; otherwise this call waits its turn, first in first out.
  // - The check and the claim have no await between them, so two lock() calls never both take the lock.
  // - releaseLock hands the lock straight to the next waiter: it sets `meta.lockHolder` to the waiter's id before it
  //   resumes it. So the holder is never null while a waiter is about to resume, and a racing lock() cannot take the
  //   lock in front of it (which would release the waiter's send, SF020).
  if (meta.lockHolder != null || meta.lockQueue.length > 0) {
    // releaseLock resumes it holding the lock; disposeFlow resumes it and hands nothing over.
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

  // The lock is held. Wait for a pending transition before the caller sends. The previous holder's release waited for
  // its own already, so this usually returns at once.
  await sync(target);

  // Opened after sync(), so the entries of a previous holder's transitions do not join this group.
  if (label != null) {
    meta.logGroup = openLogGroup(label, context, askedAt);
  }

  return send;
}

/**
 * Takes the target's lock only when the lock is free and no declared transition is pending. It never waits: otherwise
 * it returns null and claims no place in the lock's queue.
 *
 * The lock is served in the order it was asked for: a lock() that waits gets it before every caller that asked after
 * it. So a periodic check that waited for the lock would judge before the reports that arrived during its wait are
 * sent, since they queue behind it. tryLock takes only a free lock, which every earlier caller has released; with null,
 * the check skips this turn.
 *
 * The lock it returns is lock()'s without a label: `await using` releases it the same way. On a disposed flow it still
 * takes a free lock, and the lock's send answers Rejected (see disposeFlow).
 *
 * @param target - Object containing the states to lock
 * @returns The lock's send, or null
 * @throws StateFlowError when the target is no flow
 *
 * @example
 * ```ts
 * await using send = tryLock(player); // await using skips null: there is nothing to release
 * if (send === null) {
 *   return; // another caller holds the lock, or a transition is pending: check at the next tick
 * }
 * send(facts.stallCheck({ currentTime: element.currentTime }));
 * ```
 */
export function tryLock(target: object): DispatchFn | null {
  const { meta, id, send } = newLock(target);
  // lockQueue is non-empty only while lockHolder is set: releaseLock hands the lock straight to the next waiter, and
  // disposeFlow empties the queue. Under a pending transition a send would only queue behind it (see sendUnderLock),
  // and tryLock cannot wait for it.
  if (meta.lockHolder != null || meta.pending.length > 0) {
    return null;
  }
  meta.lockHolder = id;
  return send;
}

/** A lock of `target` that holds nothing yet: lock() and tryLock() claim the target for its `id`. */
function newLock(target: object): LockHandle & { send: DispatchFn } {
  // metaEvenIfDisposed, not stateMeta: after disposeFlow the send answers Rejected instead of this call throwing.
  const handle: LockHandle = { target, meta: metaEvenIfDisposed(target), id: Symbol("lock") };
  const send: DispatchFn = Object.assign(
    (signal: Signal, options: DispatchOptions = {}): Result => sendUnderLock(handle, signal, options),
    { [Symbol.asyncDispose]: () => releaseLock(handle) },
  );
  return { ...handle, send };
}

/** One lock() or tryLock() call, as its send and its release share it. */
type LockHandle = {
  target: object;
  meta: StateFlowMeta;
  /** The lock's id: `meta.lockHolder` holds it while this lock holds the target. */
  id: symbol;
};

/** The lock's send (see lock). After the release it throws (SF020). */
function sendUnderLock({ target, meta, id }: LockHandle, signal: Signal, options: DispatchOptions): Result {
  if (meta.disposed) {
    return Verdict.rejected("SF008", `${meta.name} is disposed`).withSignal(signal);
  }
  if (meta.lockHolder !== id) {
    throw new StateFlowError("SF020", "Lock has been released");
  }
  // The flow is live here, so this throws only for a send from a reducer or a step. Checked before the queue and the
  // abort below, which would otherwise accept it.
  checkCanDispatch(target);
  if (meta.pending.length > 0) {
    return options.abort
      ? abortTransition(target, meta, signal, options, id)
      : queueBehindTransition(meta, signal, () => dispatchNow(target, meta, signal, options, id));
  }

  return dispatchNow(target, meta, signal, options, id);
}

/** The lock's release, its `Symbol.asyncDispose`. It does nothing unless this lock holds the target. */
async function releaseLock({ target, meta, id }: LockHandle): Promise<void> {
  if (meta.lockHolder !== id) {
    return;
  }

  // An abort or a queued send can start new transitions as others end. Not sync(), which throws once disposeFlow ran:
  // a lock taken before the dispose still releases.
  while (meta.pending.length > 0) {
    await Promise.all(meta.pending.map((t) => t.promise));
  }

  // Flushed before the hand-off, so the next holder's entries never interleave with this group. The lock is still
  // held, so no other dispatch adds to it.
  const group = meta.logGroup;
  if (group != null) {
    meta.logGroup = null;
    // allSettled, so one rejected entry does not drop the rest of the group.
    emitLogGroup(meta, group, await Promise.allSettled(group.entries));
  }

  // The release tells every commit made since the last delivery point while this lock was held or being taken, the
  // step that a background run's outcome decided during the waits above included. A disposed flow tells nothing at a
  // release.
  if (!meta.disposed) {
    tellRelease(target, meta);
  }

  // Straight to the next waiter, so the lock is never free in between (see lock).
  const next = meta.lockQueue.shift();
  if (next) {
    meta.lockHolder = next.id;
    next.resolve();
  } else {
    meta.lockHolder = null;
  }
}

/**
 * The log group of a lock labeled `label`, opened once the lock is held. `context` and `askedAt` are the dispatch
 * context and the time lock() read at its call. A user gesture's transient activation can expire while lock() waits,
 * so the context names a wait for the lock of 5 ms or more.
 */
function openLogGroup(label: string, context: string | null, askedAt: number): LogGroup {
  const lockWaitMs = Date.now() - askedAt;
  return {
    label,
    entries: [],
    context: context != null && lockWaitMs >= 5 ? `${context} [lock ${lockWaitMs}ms]` : context,
  };
}

/**
 * Emits `group`'s entries as one console group, through the flow's and the global log handlers (see emitGrouped in
 * logger.ts). An entry whose promise rejected logs nothing.
 */
function emitLogGroup(
  meta: StateFlowMeta,
  group: LogGroup,
  settledEntries: PromiseSettledResult<StateFlowLogEntry>[],
): void {
  const entries: StateFlowLogEntry[] = [];
  for (const settledEntry of settledEntries) {
    if (settledEntry.status === "fulfilled") {
      entries.push(settledEntry.value);
    }
  }
  emitGrouped(withGlobalLogHandlers(meta.logHandlers), group.label, entries, group.context);
}

/**
 * Checks that a dispatch or a lock's send to `target` may start, and returns the target's meta (see stateMeta in
 * meta.ts). Throws where none may start:
 * - SF015 inside a reducer, which is pure. Checked first, whatever the target.
 * - SF016 inside a step of the target, whose handlers answer outcomes instead.
 */
function checkCanDispatch(target: object): StateFlowMeta {
  if (isInReducer()) {
    throw new StateFlowError("SF015", "Cannot dispatch from inside a reducer");
  }
  const meta = stateMeta(target);
  if (meta.inStep) {
    throw new StateFlowError("SF016", `Cannot dispatch to ${meta.name} from inside its own dispatch`);
  }
  return meta;
}

/**
 * Reduces `signal` from the committed snapshot and runs what its reducers decided, as a send of the lock `lockId`, null
 * for a bare dispatch. It does not check the lock, a pending transition or re-entry: its callers do. It throws SF103
 * unless every declared handler is set (see checkHandlersSet in stand-ins.ts).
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
  // An imported `let` is live: this reads the count as it is now.
  if (meta.handlersVerifiedAt !== defineFlowCalls) {
    checkHandlersSet(target, meta);
  }
  const reduction = reduce(meta.states, committed, signal, meta.reducers, meta.byValue);
  // The reducers' own refusal or Ignored is the result: nothing is planned and no step runs.
  if (reduction instanceof Result) {
    return finish(run, committed, reduction);
  }
  const result = runPlan(run, committed, prepareDispatch(meta, committed, reduction));
  // done() also waits for the background runs the steps started.
  return awaitBackgroundRuns(result, run.backgroundRuns);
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
 * await settled(player); // every payload decided before has reached its listeners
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
 * Tears a flow down: removes its handlers, then disposes every DisposableBox the final states hold (see
 * DisposableBox).
 *
 * A pending declared transition ends with no further commit:
 * - Its `done()` resolves to an Error. Each of its declared transition handlers gives a record of kind error in it,
 *   carrying a TransitionAborted of kind disposed, "flow disposed".
 * - So do the `done()` of an abort waiting for its work, at once, and every send queued behind it.
 * - Its work's signal aborts last, with that TransitionAborted, once the teardown is done. The DisposableBoxes of its
 *   next state as planned and of the work's results are disposed then, or as those results settle (see startWork in
 *   transition-start.ts).
 * - No exit handler runs: the signal is the work's only notice to release what it holds.
 *
 * Every background run (see BackgroundSpec) is aborted the same way, after it. The done() of the send that started it
 * gets a record of kind dropped, and its late answer is dropped, with its DisposableBoxes.
 *
 * Afterwards:
 * - each state property holds the instance committed last, a pending transition's temp included;
 * - every send answers Rejected "<name> is disposed", whatever its lock, one taken before included;
 * - every lock() still waiting, or called afterwards, resolves to such a sender (see lock), and tryLock hands one
 *   while no lock is held, null while one is;
 * - a second disposeFlow does nothing, so a listener of the work's signal may dispose its own target;
 * - settled waits for the deliveries set before, which still run: an event's and a subscriber's arrive;
 * - a lock held or being taken at the dispose tells nothing at its release: the events that commits left for it are
 *   never decided;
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
  const backgroundRuns = [...meta.backgroundRuns.values()];
  const disposed = new TransitionAborted("disposed", "SF046", "flow disposed");
  const pending = endPendingAtDispose(meta, disposed);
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
  const final = prepareSnapshot(target, meta);
  meta.disposed = true;

  // A dispose that calls the flow finds it disposed. The flow owns no state any more, so every DisposableBox the final
  // states hold goes.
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
