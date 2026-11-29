/**
 * What the engine keeps for a target its flow is applied to (StateFlowMeta, found by stateMeta), the flow's options,
 * and the shapes of a send in flight: its run, its plan, its steps, its declared transitions and the sends queued
 * behind them: the shapes several modules share, in one place. The modules that run a dispatch read these; this one
 * calls none of them.
 */
import type { BackgroundRun } from "./background";
import type { Listener } from "./events";
import type { Implementations, StandIn } from "./handlers";
import type { StateFlowLogEntry, StateFlowLogHandler } from "./logger";
import type { HandlerRef, Outcome, OutcomeRecord } from "./outcomes";
import type { Answer, DeclaredAnswer, OutcomeWithData, Reduction, TreeReducers } from "./reducers";
import type { AskedCall, Result, ResultCollector } from "./result";
import type { Signal } from "./signal";
import type { EventRef, FlowSnapshot, StateDefinition, StateInstance } from "./state";
import type { HandlerCall, StateChange } from "./tree";
import { StateFlowError } from "./utils";

/** Every applied target's meta. stateMeta reads it and throws for a disposed flow; lock, settled and disposeFlow read
 * it directly where a disposed flow must not throw. */
export const managementStateMap = new WeakMap<object, StateFlowMeta>();

/** What the engine keeps for a target its flow is applied to: the flow's states and reducers, the handlers, the lock
 * and its queue, the pending transitions, the background runs, the log and the listeners. */
export type StateFlowMeta = {
  /** Every timer of the flow goes through these (see {@link FlowConfig}). */
  timers: NonNullable<FlowConfig["timers"]>;
  /** Whether a reducer's next equal by value to its node's instance counts as that instance (FlowConfig.equalAnswers
   * "value"). */
  byValue: boolean;
  /** The implementations of declared handlers the initializer registered (see StateManager.addHandler). */
  implementations: Implementations;
  /** What stands in for every declared handler while replaceHandlers is in force, null otherwise. */
  standIn: StandIn | null;
  /** Whether a send found every declared handler set (see checkHandlersSet in handlers-set.ts); a stand-in's dispose
   * clears it. */
  checked: boolean;
  /** The background runs running on the target's nodes, keyed `<handler id> at <node name>` (see backgroundRunKey in
   * background.ts): from the commit of the step that
   * started each until its answer's step takes it, it throws, or it ends unanswered. */
  backgroundRuns: Map<string, BackgroundRun>;
  /** The declared transitions that have started and not ended yet, of one dispatch or, after an accepted abort whose
   * reducers declared more, of several; each ends on its own (see endTransition in transition.ts). Empty while none is
   * pending. */
  pending: Transition[];
  /** The accepted abort waiting for the works of the transitions it aborts, null otherwise: those transitions, whose
   * works' results are dropped from now on, and its reducers' answers, which its step applies once the wait ends. An
   * end that commits meanwhile may not decide a node those answers decide (see answerOutcome in step.ts). */
  aborting: { transitions: readonly Transition[]; answers: readonly Answer[] } | null;
  /** True while a step runs its handlers and its commit, or a transition's work its handlers' synchronous parts.
   * A dispatch to this target, or its disposeFlow, throws meanwhile: the step would overwrite the one, and still needs
   * the handlers the other removes. */
  inStep: boolean;
  /** The sends made while a transition is pending (see QueuedSend); run in order once the last pending transition
   * ended. */
  queue: QueuedSend[];
  /** The id of the lock that holds the target or is being taken: lock() sets it before it waits for the pending
   * transitions (see sync in flow.ts), and a release hands it straight to the next waiter. Null only while no lock is
   * held or being taken. */
  lockHolder: symbol | null;
  /** FIFO waiters. Each carries its OWN lock id so dispose() can hand ownership
   * over directly (set lockHolder = next.id) with no null-gap window. disposeFlow resolves every waiter and hands
   * nothing over: lock() finds the flow disposed (see lock in flow.ts). */
  lockQueue: Array<{ id: symbol; resolve: () => void }>;
  states: Array<StateDefinition>;
  /** The signal reducers of each state's tree, by state name, kept from one dispatch to the next (see reduce). An entry
   * holds its tree alive, so applyState drops it when the state commits another instance, and disposeFlow drops all. */
  reducers: Map<string, TreeReducers>;
  name: string;
  logHandlers: StateFlowLogHandler[];
  /** Active labeled-lock log group. While set, each dispatched entry is buffered here instead of
   * being emitted immediately, then flushed together (under one console group) when the lock
   * releases. Null when no labeled lock is held. `context` is the dispatch-context provider's
   * snapshot captured at `lock()` CALL time (null without a provider — the default).
   * See `lock(target, label)` and `emitGrouped`. */
  logGroup: { label: string; pending: Array<Promise<StateFlowLogEntry>>; context: string | null } | null;
  /** Observation-only per-flow subscribers (see `subscribeFlow`). Each committed change of a node, top-level or
   * nested, is delivered to every subscriber as a `FlowChange`, post-commit, on its own turn of `timers`. Empty by
   * default so a flow with no subscribers pays nothing. */
  flowSubscribers: Set<FlowSubscriber>;
  /** The deliveries set on `timers` that have not run yet: the changes of subscribers, and the payloads of declared
   * events. Each one takes itself off as it starts; settled waits until none is left. */
  deliveries: number;
  /** The committed states at the last delivery point of declared events, the initial ones first, which the next one
   * compares the committed states with (see tellEvents). */
  toldStates: FlowSnapshot;
  /** The listeners of each declared event (see listen). */
  listeners: Map<EventRef, Set<Listener>>;
  /** Set by disposeFlow: from then on every call on the target throws (see stateMeta), except disposeFlow itself,
   * which does nothing, every send, which answers Rejected whatever its lock, lock(), which resolves to such a sender
   * (see lock in flow.ts), and settled, which waits for the deliveries set before. */
  disposed: boolean;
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
   * the deliveries of events and subscribers, and settled's wait for them. Absent means the global setTimeout and
   * clearTimeout, looked up at each call, so fake timers installed after applyFlow still apply. The engine calls them
   * as methods of this object: for the global functions, pass `globalThis` or functions bound to it, since browsers
   * throw when they are called on another object. A callback must run after setTimeout returns, and clearTimeout must
   * ignore a handle whose timer already ran or was cleared. Neither may throw: a throw stops the engine where it called
   * them, which can leave a transition with no end, no entry and no tap told. A simulation passes its own to control
   * time without faking globals.
   */
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  /**
   * When a reducer's answer counts as no change. "identity", the default: only the instance the reducer was given.
   * "value": also a next of that instance's variant with equal props, which then counts as that instance, so no
   * handler runs and nothing commits there. Props are equal when they have the same own enumerable keys and, under
   * each, equal values: the same value by SameValueZero (=== except that NaN equals NaN), Boxes that wrap the same
   * value, FrozenSets of one size whose elements the other has, FrozenMaps of one size whose keys the other has with
   * equal values, and arrays and plain records whose elements are equal. Nothing else compares by value: a nested state
   * and an Items only by ===. A temp and a failed compare by === in either mode, so a failed with equal props still
   * takes FAILURE. "value" costs one walk of the props for each answer whose next is another instance of its node's
   * variant.
   */
  equalAnswers?: "identity" | "value";
  /**
   * States to start from, for tests and tools that begin in the middle of a session: under a state's name, an instance
   * taken as that state's committed one in place of the initial variant built from the target's props (the target still
   * needs props under that name; a state not named starts from them as usual). Nothing runs for the start: no handler,
   * no log entry, and no variant is entered, so the instance may be in an asynchronous one. Events compare the first
   * commit with it. No transition is pending, so a variant marked transitional is refused, as in an initial instance,
   * and a temp without that mark is an ordinary state. The other checks an initial instance gets (outcome names) run on
   * it too. Nothing else is checked: a name that matches no state is ignored, and an instance of another definition is
   * taken as it is. Its DisposableBoxes follow the rules of DisposableBox: a box given to two flows is disposed by the
   * first to drop it.
   */
  // `any`, as in StateResult.ok: an instance typed by its state's props is not assignable to the bare StateInstance.
  start?: Readonly<Partial<Record<string, StateInstance<any, any, any, any>>>>;
}

/** Options of dispatch (flow.ts) and of a lock's `send`. */
export interface DispatchOptions {
  /** Abort the target's pending declared transitions with this signal. Every reducer the signal reaches runs on the
   * committed snapshot, which holds each transition's temp. The abort ends the transition of each pending node its
   * reducers answer at or inside, the deepest one where pending nodes nest, and of each pending node an answer replaces
   * or removes. It is accepted when its reducers commit something, end a transition and leave no node of those they
   * end in a transitional variant: the signal of each ended transition's work aborts, the engine waits for that work
   * no longer than what is left of its timeout, and the abort's own step commits; each ended transition's result is
   * Rejected "aborted by <signal>". The others go on meanwhile and end on their own. Otherwise the abort's result is
   * Rejected or Error and every transition continues; so is a second abort during the first. With nothing pending,
   * the signal is dispatched as usual (a bare `dispatch` under a held lock returns Rejected instead of throwing). */
  abort?: boolean;
  /** Write no log entry for this dispatch (none of a transition it declares). */
  mute?: boolean;
}

/**
 * A step prepared from one snapshot to another without touching the world: the handler calls it makes on the
 * nodes of every state's tree, and the nodes it changes.
 */
export type Step = {
  from: FlowSnapshot;
  /** The snapshot the step prepared, frozen, which its handlers' arguments are built from. It commits with the
   * outcomes with data its update and enter handlers answer folded in, and the other states' answers to them (see
   * runStep in step.ts). */
  to: FlowSnapshot;
  exit: HandlerCall[];
  update: HandlerCall[];
  /** Also the calls of the commit handlers, which are keyed like enter handlers. */
  enter: HandlerCall[];
  /** The calls the reducers of the step's signal asked for (see StateResult.call); empty in every other step. */
  call: AskedHandlerCall[];
  changes: StateChange[];
};

/** A call a reducer asked for (see StateResult.call): the node it runs on, and the handler with its arguments. */
export type AskedHandlerCall = HandlerCall & { asked: AskedCall };

/** What the reducers of a dispatch decided, prepared without touching the world: the committed snapshot `C` they ran
 * on, their reduction, and the first step: to next, or for a declared transition to its temp face. */
export type Plan = { C: FlowSnapshot; reduction: Reduction; first: Step };

/**
 * What a failed step follows, as it takes it over: the refusal of the step before it, or what ended the transition, and
 * what that step carried, the outcomes with data its handlers answered and the snapshots it planned, whose
 * DisposableBoxes the failed step disposes with its own (see runFailedStep in step.ts); none where no step ran, or
 * where the step threw and disposed them itself.
 */
export type Refused = {
  refusal: Result;
  outcomesWithData: readonly OutcomeWithData[];
  planned: readonly FlowSnapshot[];
};

/**
 * One dispatch, from its reducers to its last commit, a transition's end included: where it goes, and what its entry
 * records.
 */
export type DispatchRun = {
  target: object;
  meta: StateFlowMeta;
  signal: Signal;
  /** Writes no entry; see {@link DispatchOptions}. */
  mute: boolean;
  /** The entry its steps write. */
  collector: ResultCollector;
  /** The transitions it aborts (see answeredBy in abort.ts): set on an abort's dispatch, empty for a refused one, and
   * kept by the ends of the transitions that dispatch declares; null on any other. */
  aborted: readonly Transition[] | null;
  /** The works of the transition whose end, or whose drop by an accepted abort, this run's entry writes; absent on
   * any other run. finish tells the taps those still unsettled. */
  works?: readonly WorkCall[];
  /** The changes the run's step committed, as the engine commits them; unset while nothing committed. */
  committed?: readonly StateChange[];
  /** The id of the lock whose send made the run, null for a bare dispatch; a queued send keeps the id it was queued
   * under. The background runs its steps start fold under that lock while it is held (see foldAnswer in
   * background.ts). */
  lockId: symbol | null;
  /** The background runs its steps started, which the done() of its result waits for (see awaitBackgroundRuns). The run
   * of a transition's end shares its send's list (see endTransition in transition.ts), so the runs an end starts join
   * it, even after the send returned. */
  backgroundRuns: BackgroundRun[];
  /** The records of the outcomes its steps' declared exit, update, enter and call handlers answered, in the order of
   * their calls, which the result of its entry reports (see finish in run.ts). */
  outcomes: OutcomeRecord[];
};

/**
 * A transition handler as its transition's work calls it, on the node of `call`: its ref, whose id names it in the log,
 * and `invoke`, which calls it on the snapshot planned for the end, with the transition's signal.
 */
export type PlannedWork = {
  call: HandlerCall;
  ref: HandlerRef;
  invoke: () => unknown;
};

/** A transition handler called as a transition's work, the Result it settled to, null until it settles, and the
 * outcome it answered, which its record reports, null while it has answered none. */
export type WorkCall = PlannedWork & { result: Result | null; answered: Outcome | null };

/** A declared transition from its start to its end; see startTransition in transition.ts. Each transition a dispatch
 * declares has its own: its work, its timer and its signal belong to it alone. */
export type Transition = {
  /** The dispatch that declared it. */
  run: DispatchRun;
  declared: DeclaredAnswer;
  /** Aborts the signal its work's handlers share, with a TransitionAborted: on an accepted abort, the timeout, a
   * failure, or disposeFlow. */
  controller: AbortController;
  /** Fires at the deadline and calls `expire`; every other end clears it. Set when the work starts. */
  timer: unknown;
  /** What the timer calls: the timeout's end (see onTimeout in transition.ts), or, once an abort is accepted, the end
   * of the abort's wait for the work (see abortTransition in abort.ts). Set when the work starts. */
  expire: () => void;
  /** The transition handlers called as its work, in the order of the end's enter calls. */
  works: WorkCall[];
  /** Settles when every work has settled. Set when the work starts. */
  settled: Promise<unknown>;
  /** Set once an accepted abort's entry logged the works: a work that settles after that is reported on the
   * console, since no entry will show it. */
  dropped: boolean;
  startTime: number;
  /** Resolves with the outcome; the pending result of its dispatch waits on it, with those of the other transitions
   * that dispatch declared. */
  promise: Promise<Result>;
  /** Every end resolves through here, which stamps the outcome with the transition's span (startedAt when it
   * started, finishedAt the end) before it resolves `promise`. */
  resolve: (outcome: Result) => void;
};

/** A send made while a transition was pending, by a lock holder or as a background handler's answer: its signal, the
 * dispatch that runs it at its turn, and the settle of its pending result. */
type QueuedSend = {
  signal: Signal;
  dispatch: () => Result;
  settle: (outcome: Result | Promise<Result>) => void;
};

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
