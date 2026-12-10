/**
 * What the engine keeps for a target its flow is applied to (StateFlowMeta, found by stateMeta), and the public types
 * of a flow: its options, a lock's send, a subscriber's change. This module calls none of the modules that run a
 * dispatch.
 *
 * Its words, defined at the top of index.ts: a target, a snapshot, a step, an answer, a declared transition, pending,
 * the queue, the lock, a background run, a delivery point, a stand-in.
 */
import type { BackgroundRun } from "./background";
import type { Listener } from "./events";
import type { Implementations, StandIn } from "./handlers";
import type { StateFlowLogEntry, StateFlowLogHandler } from "./logger";
import type { QueuedSend } from "./queue";
import type { Answer, TreeReducers } from "./reducers";
import type { Result } from "./result";
import type { Signal } from "./signal";
import type { EventRef, FlowSnapshot, StateDefinition, StateInstance } from "./state";
import type { Transition } from "./transition";
import { StateFlowError } from "./utils";

/** Every applied target's meta. stateMeta reads it and throws for a disposed flow; metaEvenIfDisposed reads it for
 * the calls that answer a disposed flow themselves. */
export const managementStateMap = new WeakMap<object, StateFlowMeta>();

/** What the engine keeps for a target its flow is applied to: the flow itself, the lock, the pending transitions and
 * the queue, the delivery of events and to subscribers, the log, and the handlers with their background runs. */
export type StateFlowMeta = {
  // The flow: its name, its states, its rows and options, whether a step runs and whether it is disposed.
  /** The target's name in the log and in errors: its `Symbol.toStringTag`, or its constructor's name. */
  name: string;
  /** The definitions of the flow's top-level states, as applyFlow was given them. */
  states: Array<StateDefinition>;
  /** The rows of each top-level state's tree, by state name, kept from one dispatch to the next (TreeReducers, see
   * reduce in reducers.ts). An entry holds its tree alive, so applyState drops it when the state commits another
   * instance, and disposeFlow drops all. */
  reducers: Map<string, TreeReducers>;
  /** Whether an answer equal by value to its node's instance counts as that instance (FlowConfig.equalAnswers
   * "value"). */
  byValue: boolean;
  /** Every timer of the flow goes through these (see {@link FlowConfig}). */
  timers: NonNullable<FlowConfig["timers"]>;
  /** True while a step runs its handlers and its commit, or a transition's work its handlers' synchronous parts.
   * A dispatch to this target, or its disposeFlow, throws meanwhile: the step would overwrite the one, and still needs
   * the handlers the other removes. */
  inStep: boolean;
  /** Set by disposeFlow: from then on every call on the target throws (see stateMeta), except disposeFlow itself,
   * which does nothing, every send, which answers Rejected whatever its lock, lock(), which resolves to such a sender
   * (see lock in flow.ts), and settled, which waits for the deliveries set before. */
  disposed: boolean;

  // The lock.
  /** The id of the lock that holds the target or is being taken: lock() sets it before it waits for the pending
   * transitions (see sync in flow.ts), and a release hands it straight to the next waiter. Null only while no lock is
   * held or being taken. */
  lockHolder: symbol | null;
  /** The lock() calls waiting for the lock, first in first out. Each carries its own lock id, so a release hands the
   * lock over directly (lockHolder = next.id) and lockHolder is never null in between. disposeFlow resolves every
   * waiter and hands nothing over: lock() then finds the flow disposed (see lock in flow.ts). */
  lockQueue: Array<{ id: symbol; resolve: () => void }>;

  // Transitions and the queue.
  /** The declared transitions that have started and not ended yet, of one dispatch or, after an accepted abort whose
   * reducers declared more, of several; each ends on its own (see endTransition in transition-end.ts). Empty while none
   * is pending. Only moveToStage (transition.ts) adds or removes one. */
  pending: Transition[];
  /** The accepted abort waiting for the works of the transitions it aborts, null otherwise: those transitions, whose
   * works' results are dropped from now on, and its reducers' answers, which its step applies once the wait ends. An
   * end that commits meanwhile may not decide a node those answers decide (see findAnswerError in
   * outcome-answers.ts). */
  aborting: { transitions: readonly Transition[]; answers: readonly Answer[] } | null;
  /** The sends made while a transition is pending (see QueuedSend in queue.ts); run in order once the last pending
   * transition ended. */
  queue: QueuedSend[];

  // The delivery of events and to subscribers.
  /** The flow's subscribers (see `subscribeFlow`), which only observe. Each committed change of a node, top-level or
   * nested, is delivered to every subscriber as a `FlowChange` after the commit, on its own turn of `timers`. A flow
   * with no subscribers pays nothing. */
  flowSubscribers: Set<FlowSubscriber>;
  /** How many deliveries set on `timers` have not run yet: the changes of subscribers, and the payloads of declared
   * events. Each one takes itself off as it starts; settled waits until none is left. */
  deliveriesWaiting: number;
  /** The committed states at the last delivery point of declared events, the initial ones at first. The next delivery
   * point compares the committed states with them (see tellEvents in events.ts). */
  statesAtLastDelivery: FlowSnapshot;
  /** Whether a step whose own log entry is written committed under a lock since the last delivery point (see
   * tellRelease in events.ts). */
  releaseWritesEntry: boolean;
  /** The listeners of each declared event (see listen in events.ts). */
  listeners: Map<EventRef, Set<Listener>>;

  // The log.
  /** Where the flow's log entries go, besides the global log handlers (FlowConfig.logHandlers). */
  logHandlers: StateFlowLogHandler[];
  /** The log group of the labeled lock that holds the target, null when none does. */
  logGroup: LogGroup | null;

  // The handlers and their background runs.
  /** The implementations of declared handlers the initializer registered (see StateManager.implement). */
  implementations: Implementations;
  /** What stands in for every declared handler while replaceHandlers is in force, null otherwise. */
  handlersReplacedBy: StandIn | null;
  /** The count of defineFlow calls (defineFlowCalls in state.ts) when a send last found every declared handler set (see
   * checkHandlersSet in stand-ins.ts); -1 before that, and after a stand-in's dispose. */
  handlersVerifiedAt: number;
  /** The background runs running on the target's nodes, keyed `<handler id> at <node name>` (see backgroundRunKey in
   * background.ts): from the commit of the step that started each until its answer's step takes it, it throws, or it
   * ends unanswered. */
  backgroundRuns: Map<string, BackgroundRun>;
};

/**
 * The log group of a labeled lock while it holds the target. Each entry is buffered here and flushed with the others
 * under one console group when the lock is released (see `lock(target, label)` and `emitGrouped`).
 */
export type LogGroup = {
  /** The lock's label, the console group's title. */
  label: string;
  /** Each run's log entry, as its run finishes it (see finishEntry in run.ts). */
  entries: Array<Promise<StateFlowLogEntry>>;
  /** What the dispatch-context provider gave when lock() was called, null without a provider (the default). */
  context: string | null;
};

/**
 * A single change delivered to a {@link FlowSubscriber}. Describes one node of the flow's tree, a top-level state or a
 * nested state inside one, whose instance changed within a dispatch, with the real (readable, frozen) state instances
 * before and after. A nested node's position may be empty on one side: that side is undefined, its variant "(none)".
 */
export interface FlowChange<T = unknown> {
  /** Name of the flow container (the target's `Symbol.toStringTag` / constructor name). */
  flowName: string;
  /** Name of the state definition that changed (e.g. `"playback"`); for a nested node, the definition of its instance
   * after the change, or before it when the node left. */
  stateName: string;
  /** A nested node's path, as the log names it (e.g. `"media.producers[cam]"`); absent on a top-level state's
   * change. */
  path?: string;
  /** Variant name before the change (e.g. `"off"`); `"(none)"` where a nested node's position was empty. */
  prevVariant: string;
  /** Variant name after the change (e.g. `"on"`); `"(none)"` where a nested node's position empties. */
  nextVariant: string;
  /** The real state instance before the change — frozen, props readable; undefined where a nested node's position
   * was empty. */
  prev: T;
  /** The real state instance after the change — frozen, props readable; undefined where a nested node's position
   * empties. */
  next: T;
  /** Stringified signal that drove the dispatch. */
  signal: string;
  /** The `dispatchOrder` of the log entry of the step that committed the change. */
  dispatchOrder: number;
}

/** Observation-only callback invoked once per changed node, top-level or nested, after commit. See `subscribeFlow`. */
export type FlowSubscriber = (change: FlowChange) => void;

/** The fourth argument of applyFlow (flow.ts). */
export interface FlowConfig {
  /** The flow's log handlers; absent or empty means consoleLogHandler (logger.ts). */
  logHandlers?: StateFlowLogHandler[];
  /**
   * What every timer of the flow goes through: a declared transition's timeout, an accepted abort's wait for the work,
   * the deliveries of events and subscribers, and settled's wait for them. A simulation passes its own to control time
   * without faking globals.
   * - Absent means the global setTimeout and clearTimeout, looked up at each call, so fake timers installed after
   *   applyFlow still apply.
   * - The engine calls them as methods of this object. For the global functions, pass `globalThis` or functions bound
   *   to it, since browsers throw when they are called on another object.
   * - A callback must run after setTimeout returns.
   * - clearTimeout must ignore a handle whose timer already ran or was cleared.
   * - Neither may throw. A throw stops the engine where it called them, which can leave a transition with no end, no
   *   entry and no tap told.
   */
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  /**
   * When a reducer's answer counts as no change:
   * - "identity", the default: only the instance the reducer was given.
   * - "value": also a next state of that instance's variant with equal props. It then counts as that instance, so no
   *   handler runs and nothing commits there. It costs one walk of the props for each answer whose next state is
   *   another instance of its node's variant.
   *
   * Props are equal when they have the same own enumerable keys and equal values under each:
   * - the same value by SameValueZero (=== except that NaN equals NaN);
   * - Boxes that wrap the same value;
   * - FrozenSets of one size whose elements the other has;
   * - FrozenMaps of one size whose keys the other has with equal values;
   * - arrays and plain records whose elements are equal.
   *
   * Nothing else compares by value: a nested state and an Items compare only by ===. A temp state and a failed state
   * compare by === in either mode, so a failed state with equal props still takes its failure.
   */
  equalAnswers?: "identity" | "value";
  /**
   * States to start from, for tests and tools that begin in the middle of a session. Under a state's name, an instance
   * taken as that state's committed one in place of the initial variant built from the target's props. The target
   * still needs props under that name; a state not named starts from them as usual.
   * - Nothing runs for the start: no handler, no log entry, and no variant is entered, so the instance may be in an
   *   asynchronous one. Events compare the first commit with it.
   * - No transition is pending, so a variant marked transitional is refused, as in an initial instance. A temp state
   *   without that mark is an ordinary state.
   * - Its definition's `takes` are checked as an initial instance's are (SF105, see applyFlow). Nothing else is
   *   checked: a name that matches no state is ignored, and an instance of another definition is taken as it is.
   * - Its DisposableBoxes follow the rules of DisposableBox: a box given to two flows is disposed by the first to drop
   *   it.
   */
  // `any`, as in StateResult.ok: an instance typed by its state's props is not assignable to the bare StateInstance.
  start?: Readonly<Partial<Record<string, StateInstance<any, any, any, any>>>>;
}

/** Options of dispatch (flow.ts) and of a lock's `send`. */
export interface DispatchOptions {
  /**
   * Abort the target's pending declared transitions with this signal. Every reducer the signal reaches runs on the
   * committed snapshot, which holds each transition's temp state.
   * - Which: the transition of each pending node its reducers answer at or inside (the deepest one where pending
   *   nodes nest), and of each pending node an answer replaces or removes.
   * - Accepted when its reducers commit something, end a transition, and leave no node of those they end in a
   *   transitional variant. The signal of each ended transition's work aborts, the engine waits for that work no
   *   longer than the last bound of a handler of the work that has not answered, and the abort's own step commits.
   *   Each ended transition's result is Rejected "aborted by <signal>". The other transitions go on meanwhile and end
   *   on their own.
   * - Refused otherwise: the abort's result is Rejected or Error, and every transition continues. A second abort
   *   during the first is refused too.
   * - With nothing pending, the signal is dispatched as usual. A bare `dispatch` under a held lock then returns
   *   Rejected instead of throwing.
   */
  abort?: boolean;
  /** `true`: write no log entry for this dispatch (none of a transition it declares). `"ignored"`: write none only
   * when its result is Ignored, so a frequent signal that rows mostly ignore is logged when a row acts on it. A lock's
   * release writes no entry when only muted sends committed under it since the last delivery point; the listeners hear
   * their events all the same. */
  mute?: boolean | "ignored";
}

/** A lock's dispatch function; see lock (flow.ts). */
export type DispatchFn = ((signal: Signal, options?: DispatchOptions) => Result) & {
  [Symbol.asyncDispose](): Promise<void>;
};

/**
 * The flow applyFlow set up on `target`.
 *
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function stateMeta(target: object): StateFlowMeta {
  const meta = managementStateMap.get(target);
  if (meta == null) {
    // Untyped code may pass a value that is no object, which is no flow either and is named "null"; a
    // null-prototype object (Object.create(null)) has no constructor.
    const name =
      typeof target === "object" && target !== null
        ? Symbol.toStringTag in target
          ? target[Symbol.toStringTag]
          : target.constructor?.name
        : null;
    throw new StateFlowError("SF007", `${String(name)} doesn't contain state flows`);
  }
  if (meta.disposed) {
    throw disposedError(meta);
  }
  return meta;
}

/**
 * The flow applyFlow set up on `target`, disposed or not: for lock, settled and disposeFlow, which answer a disposed
 * flow themselves.
 *
 * @throws StateFlowError (SF007) when `target` was never applied
 */
export function metaEvenIfDisposed(target: object): StateFlowMeta {
  // stateMeta also throws for a disposed flow; it runs here only for a target never applied, to throw SF007.
  return managementStateMap.get(target) ?? stateMeta(target);
}

/** What a call on a disposed flow throws. */
export function disposedError(meta: StateFlowMeta): StateFlowError {
  return new StateFlowError("SF008", `${meta.name} is disposed`);
}

/** The target's committed states by name, frozen: reducers read it, and a write to it would change no state. */
export function prepareSnapshot(target: object, meta: StateFlowMeta): FlowSnapshot {
  return Object.freeze(
    Object.fromEntries(meta.states.map((s) => [s[Symbol.toStringTag], Reflect.get(target, s[Symbol.toStringTag])])),
  );
}
