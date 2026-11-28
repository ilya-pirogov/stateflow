/**
 * Applies flows to targets and dispatches signals to them: applyFlow, lock and its send, the abort of a pending
 * transition, the background runs, which do not hold the lock, the delivery of declared events and their listeners,
 * subscribers and disposeFlow.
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
import { DisposableBox, madeDisposableBoxes } from "./box";
import {
  type Declared,
  declaredFor,
  type Implementations,
  type StandIn,
  type StateManager,
  stateManager,
  stepResult,
  transitionResult,
} from "./handlers";
import {
  consoleLogHandler,
  emitGrouped,
  getGlobalDispatchContext,
  type StateFlowLogEntry,
  type StateFlowLogHandler,
  withGlobalLogHandlers,
} from "./logger";
import {
  answersOf,
  type CallSpec,
  checkedOutcome,
  type HandlerRef,
  type HandlerSpec,
  type HandlerSpecs,
  noOutcome,
  type Outcome,
  type OutcomeRecord,
  type TimedOutSpec,
} from "./outcomes";
import { isInReducer, runInReducer } from "./reducer-scope";
import {
  type Answer,
  type Decided,
  type DeclaredAnswer,
  fold,
  type OutcomeToFold,
  type OutcomeWithData,
  type Reduction,
  reduce,
  reduceOutcome,
  reducerContext,
  type TreeReducers,
} from "./reducers";
import { type AskedCall, HandlerResult, mergeResults, Result, ResultCollector, ResultKind, Verdict } from "./result";
import type { OutcomeMessage, Signal } from "./signal";
import {
  type AnyDefinition,
  type ArrayToRecord,
  type EventContext,
  type EventRef,
  type FailureData,
  type FlowSnapshot,
  getInitialState,
  getName,
  isState,
  isStateDef,
  type StateDefinition,
  type StateInstance,
  type StateVariant,
} from "./state";
import { DEF, EVENTS, FAILURE, HANDLERS, MESSAGE_KIND, OUTCOME_ROWS, VARIANT } from "./symbols";
import {
  type AsynchronousEntry,
  above,
  addPlaces,
  adopt,
  compose,
  declaredTree,
  diffNode,
  face,
  findAsynchronousEntry,
  findAsynchronousEntryIn,
  findLostAnswer,
  findLostChange,
  findTransitional,
  findTransitionalIn,
  type HandlerCall,
  heldAt,
  instanceAt,
  type Path,
  type Place,
  pathName,
  placesIn,
  positionKey,
  replaceAt,
  type StateChange,
  type TreeDiff,
  topLevel,
  within,
} from "./tree";
import { isThenable, StateFlowError, TransitionAborted } from "./utils";

const managementStateMap = new WeakMap<object, StateFlowMeta>();

/** The values of the DisposableBoxes the engine disposed, each once (see disposeCarried); a WeakSet, so it holds none
 * of them alive. A plan that places one again is refused (see findBoxError). */
const disposedValues = new WeakSet<object>();

/**
 * What a tap is told: each dispatch's signal, each handler's result, and each step's end. A recorder keeps them to run
 * a session again with stand-ins for every handler (see {@link addFlowTap} and replaceHandlers). `dispatched` and
 * `handled` are told inside the step, before it commits, except a late answer (see `handled`); `ended` after it. While
 * a tap is told, its dispatch to the target and its disposeFlow throw, as a handler's do, and the throw is reported as
 * any throw of a tap is.
 *
 * Every `dispatched` whose dispatch returns is followed by exactly one `ended` with the same signal object, for a step
 * its reducers refuse or ignore and a refused abort too; each declared transition's end adds one more `ended`, marked
 * final or failed, with no `dispatched`. A tool pairs them by the signal's identity, as it pairs a late answer with
 * the call an `ended` listed as unsettled. An accepted abort drops the ends of the transitions it aborts, and the
 * abort's own `ended` lists the works it dropped unsettled. A transition pending when its flow is disposed gets no
 * end. A dispatch that throws is outside this: once it was told `dispatched`, only a declared handler with nothing set
 * (SF103), a string form, an Error's getter or a flow timer that throws makes it throw, and it is then told its
 * `ended`, with the Error, only when the throw came from its step. A tap added or removed between a step's
 * `dispatched` and its `ended` gets only the one told while it was there.
 * The order of the tellings, for one target:
 * - a plain step, one its reducers refuse or ignore, and one a handler refuses whose failed step commits:
 *   `dispatched`, then `handled` for each handler of the step and of its failed step, then `ended`;
 * - a declared transition: `dispatched`, the temp step's `handled`, `ended` marked temp; then, as its work settles,
 *   each work's `handled`, the end step's, and `ended` marked final or failed; with no work, all of it inside the send;
 *   several transitions of one dispatch share the temp step, and each one's end comes as its own work settles;
 * - a timeout, or a work's refusal while another work is unsettled: `ended` marked failed lists the unsettled works,
 *   and their answers, if they come, are told to `handled` after it;
 * - an accepted abort: its `dispatched` when it is sent; a work that answers the abort is told to `handled`; once the
 *   work settled or the wait ended, the abort's step's `handled` and its `ended`, marked abort;
 * - a refused abort: `dispatched`, then `ended` marked abort; the transition goes on;
 * - a send queued behind a transition: its `dispatched` and the rest at its turn, after that transition's `ended`;
 * - a muted dispatch: as any other, though it writes no entry;
 * - a dispatch a handler makes to another target: that target's tellings inside the handler's call, so before the
 *   handler's own `handled`, but for the end of a transition it declares with work, which comes as its work settles;
 * - disposeFlow with a transition pending: nothing more of it but the late answers.
 */
export type FlowTap = {
  /** `signal` is dispatched to `target`, before its reducers run: a send, a bare dispatch, a queued send at its turn,
   * an abort when it is sent; a muted dispatch too, and one its reducers refuse or ignore. */
  dispatched(target: object, signal: Signal): void;
  /**
   * A handler of `kind` gave `result` in `call`, one call of a step on one node: what an exit, update, enter or call
   * handler returned, or what a transition handler's promise settled to, a throw as its Error, told when it settles:
   * before the transition's end commits, or, for a late answer that settles once the transition ended (its timeout,
   * another work's refusal, an abort, disposeFlow), after that end committed. The name of the outcome a handler
   * answered is `result.outcomeName`, the data a refusal carries `result.data`. `call.name` is the node's path as the
   * log names it, `call.instance` the instance the handler got; every handler of one call is told with the same `call`
   * object, and another call has another. A commit handler is not told: it runs after the commit, and what it gives
   * changes no state. Nor is a background handler: it runs outside every step, and its answer comes to `dispatched` as
   * a message of kind outcome.
   */
  handled(
    target: object,
    kind: "exit" | "update" | "enter" | "call" | "transition",
    call: { readonly name: string; readonly instance: StateInstance },
    result: Result,
  ): void;
  /**
   * One step of `target` ended: told once for every log entry its dispatch writes, or would write when it is muted;
   * after the step committed, or was refused, and its commit handlers ran: inside the dispatch, but for a transition's
   * end and an accepted abort's step, told when the work settles or the wait ends. `step` tells the step only; it gives
   * no way into the engine, and every tap gets the same object, which the engine does not freeze.
   */
  ended(target: object, step: FlowTapStep): void;
};

/**
 * One step as `ended` tells it: values the engine hands out elsewhere too, for a tool that reads no log entry. It holds
 * instances where the entry holds their texts, and none of the entry's timings, handler results or final states.
 */
export type FlowTapStep = {
  /** The dispatch's signal, the object `dispatched` was told; a transition's end carries its dispatch's. */
  signal: Signal;
  /** That dispatch was sent as an abort of a pending transition, accepted or refused; a transition's end carries
   * its dispatch's. False for an abort sent with nothing pending, which is dispatched as usual. */
  abort: boolean;
  /** The step's Result: what the dispatch returns (for a temp step, a Pending of the same ends), or a transition's
   * end's outcome, which its dispatch's done() resolves to, merged with the other ends' when it declared several
   * transitions. A timeout's is an Error whose `code` is SF035. */
  result: Result;
  /** The log entry's mark: "temp" on a declared transition's temp step, "final" or "failed" on its end. */
  transition: "temp" | "final" | "failed" | undefined;
  /** Whether a declared transition is pending on the target once this step ended. */
  pending: boolean;
  /** What the step committed, node by node in the engine's pre-order (the states in the flow's order), with
   * `stateName` the node's path as the log names it; a side is undefined where the position was or becomes empty.
   * Empty when nothing committed. */
  changes: ReadonlyArray<{ stateName: string; old: StateInstance | undefined; next: StateInstance | undefined }>;
  /** The declared events this step decided as a delivery point (see `.events()` of the state builder): the log entry's
   * own objects, `event` the event's id and `stateName` the node's path as the log names it, with `error` where the
   * builder threw. Empty for a step committed under a lock, whose release decides them: a release is no step, so its
   * events reach the log and the listeners but no tap. A declared transition's temp step under a lock is a delivery
   * point of its own and carries its events. */
  events: ReadonlyArray<{ event: string; stateName: string; error?: string }>;
  /** The calls of the works that had not settled when this step ended their transition, by its timeout or another
   * work's refusal, or dropped it, in an accepted abort: the call objects their late answers are told to `handled`
   * with. Empty for any other step. */
  unsettled: ReadonlyArray<{ readonly name: string; readonly instance: StateInstance }>;
};

/** The taps every flow of the page tells; see addFlowTap. */
const taps = new Set<FlowTap>();

/** Adds a tap that every flow of the page tells from now on. Returns the function that removes it. */
export function addFlowTap(tap: FlowTap): () => void {
  taps.add(tap);
  return () => {
    taps.delete(tap);
  };
}

/**
 * The handlers `target`'s flow declares, as plain data JSON.stringify writes as it is: each with its variant as
 * "<state>.<variant>", its kind (the moment it runs at: enter, exit, update, transition, commit, background or call),
 * its declared name, and `set`, what runs for it: "stand-in" while replaceHandlers is in force, else "implementation"
 * when addHandler registered one; null when none is, which a send refuses (see dispatch).
 *
 * They are the handlers of the definitions of the target's states and of those their `.holds()` declare, at any depth,
 * in pre-order, each definition's variants in its keys' order and each variant's handlers in their declaration's order.
 *
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function listHandlers(target: object) {
  const meta = stateMeta(target);
  // Read from the instances: one FlowConfig.start gave may be of another definition than its state's.
  const roots = Object.values(prepareSnapshot(target, meta)).map((x) => x[VARIANT][DEF]);
  return [...declaredTree(roots)].flatMap((def) =>
    // A definition's own enumerable values are its variants.
    Object.values(def).flatMap((variant: StateVariant) =>
      Object.entries(variant[HANDLERS] as HandlerSpecs).map(([name, { on }]) => {
        const ref = (variant.handlers as Readonly<Record<string, HandlerRef>>)[name];
        return { variant: String(variant), kind: on, name, set: whatRunsFor(meta, ref) };
      }),
    ),
  );
}

/** What runs for the declared handler `ref`, as listHandlers names it. */
function whatRunsFor(meta: StateFlowMeta, ref: HandlerRef): "stand-in" | "implementation" | null {
  if (meta.standIn !== null) {
    return "stand-in";
  }
  return meta.implementations.has(ref) ? "implementation" : null;
}

/**
 * Throws when a handler the flow of `target` declares has nothing set for it (see listHandlers), naming each; otherwise
 * marks the flow checked, so later sends skip the check until a stand-in's dispose clears the mark (see
 * replaceHandlers). The check waits for a send, not applyFlow, so a test can build a product as production builds it
 * and replace its handlers before anything runs.
 */
function checkHandlersSet(target: object, meta: StateFlowMeta): void {
  const missing = listHandlers(target).filter(({ set }) => set === null);
  if (missing.length > 0) {
    const names = missing.map(({ variant, name }) => `${variant}.${name}`).join(", ");
    throw new StateFlowError(
      "SF103",
      `${meta.name}: no implementation is set for ${names}; register each with addHandler, or replace the handlers with replaceHandlers`,
    );
  }
  meta.checked = true;
}

/**
 * Replaces every declared handler of `target`'s flow, registered or not, with what `standIn` gives for it, until the
 * returned Disposable is disposed: each time the engine would call a handler's implementation, it calls
 * `standIn(handler, { on, path })`, with the moment the handler is declared at and the path of the node it runs on, and
 * calls the function that returns as it would call the implementation. A stand-in that answers {@link noOutcome} lets
 * the handler do nothing. It is how a test tool runs a product's logic with no real handler, or with every real one
 * replaced, on one target: other targets keep theirs.
 *
 * While it is in force every declared handler counts as set. Its dispose puts the implementations back and makes the
 * target's next send check again that every declared handler has one (see dispatch); what is already under way, a
 * transition's end or a background handler's answer, runs with what is set then. A later call replaces the stand-in of
 * an earlier one, whose dispose then changes nothing.
 *
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function replaceHandlers(target: object, standIn: StandIn): Disposable {
  const meta = stateMeta(target);
  meta.standIn = standIn;
  return {
    [Symbol.dispose]: () => {
      if (meta.standIn === standIn) {
        meta.standIn = null;
        meta.checked = false;
      }
    },
  };
}

/**
 * Calls `tell` with each tap there is when the telling starts, so a tap added or removed meanwhile changes the next
 * telling only. A tap only observes, so its throw goes to console.error, as a listener's does, and the step and the
 * other taps go on. The taps are told inside the step guard, which refuses a dispatch to the target and its dispose as
 * it does a handler's; the guard is put back as it was, since the handlers' results are told from inside a step.
 */
function tellTaps(meta: StateFlowMeta, tell: (tap: FlowTap) => void): void {
  const inStep = meta.inStep;
  meta.inStep = true;
  try {
    for (const tap of [...taps]) {
      try {
        tell(tap);
      } catch (err) {
        console.error(`[SF/${meta.name}] a tap threw:`, err);
      }
    }
  } finally {
    meta.inStep = inStep;
  }
}

//#region Helper Types

type StateFlowMeta = {
  /** Every timer of the flow goes through these (see {@link FlowConfig}). */
  timers: NonNullable<FlowConfig["timers"]>;
  /** Whether a reducer's next equal by value to its node's instance counts as that instance (FlowConfig.equalAnswers
   * "value"). */
  byValue: boolean;
  /** The implementations of declared handlers the initializer registered (see StateManager.addHandler). */
  implementations: Implementations;
  /** What stands in for every declared handler while replaceHandlers is in force, null otherwise. */
  standIn: StandIn | null;
  /** Whether a send found every declared handler set (see checkHandlersSet); a stand-in's dispose clears it. */
  checked: boolean;
  /** The background runs running on the target's nodes, by {@link backgroundRunKey}: from the commit of the step that
   * started each until its answer's step takes it, it throws, or it ends unanswered. */
  backgroundRuns: Map<string, BackgroundRun>;
  /** The declared transitions that have started and not ended yet, of one dispatch or, after an accepted abort whose
   * reducers declared more, of several; each ends on its own (see endTransition). Empty while none is pending. */
  pending: Transition[];
  /** The accepted abort waiting for the works of the transitions it aborts, null otherwise: those transitions, whose
   * works' results are dropped from now on, and its reducers' answers, which its step applies once the wait ends. An
   * end that commits meanwhile may not decide a node those answers decide (see {@link answerOutcome}). */
  aborting: { transitions: readonly Transition[]; answers: readonly Answer[] } | null;
  /** True while a step runs its handlers and its commit, or a transition's work its handlers' synchronous parts.
   * A dispatch to this target, or its disposeFlow, throws meanwhile: the step would overwrite the one, and still needs
   * the handlers the other removes. */
  inStep: boolean;
  /** The lock holder's sends made while a transition is pending; reduced in order once the last one ended. */
  queue: QueuedSend[];
  lockHolder: symbol | null;
  /** FIFO waiters. Each carries its OWN lock id so dispose() can hand ownership
   * over directly (set lockHolder = next.id) with no null-gap window. disposeFlow resolves every waiter and hands
   * nothing over: lock() finds the flow disposed (see lock). */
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
   * (see lock), and settled, which waits for the deliveries set before. */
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

/** The fourth argument of {@link applyFlow}. */
export interface FlowConfig {
  /** The flow's log handlers; absent or empty means {@link consoleLogHandler}. */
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
   * each, equal values: the same value (===), Boxes that wrap the same value, FrozenSets of one size whose elements
   * the other has, FrozenMaps of one size whose keys the other has with equal values, and arrays and plain records
   * whose elements are equal. Nothing else compares by value: a nested state and an Items only by ===. A temp and a
   * failed compare by === in either mode, so a failed with equal props still takes FAILURE. "value" costs one walk of
   * the props for each answer whose next is another instance of its node's variant.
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

/** Options of {@link dispatch} and of a lock's `send`. */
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
type Step = {
  from: FlowSnapshot;
  /** The snapshot the step prepared, frozen, which its handlers' arguments are built from. It commits with the
   * outcomes with data its update and enter handlers answer folded in, and the other states' answers to them (see
   * {@link runStep}). */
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
type AskedHandlerCall = HandlerCall & { asked: AskedCall };

/** What the reducers of a dispatch decided, prepared without touching the world: the committed snapshot `C` they ran
 * on, their reduction, and the first step: to next, or for a declared transition to its temp face. */
type Plan = { C: FlowSnapshot; reduction: Reduction; first: Step };

/**
 * What a failed step follows, as it takes it over: the refusal of the step before it, or what ended the transition, and
 * what that step carried, the outcomes with data its handlers answered and the snapshots it planned, whose
 * DisposableBoxes the failed step disposes with its own (see runFailedStep); none where no step ran, or where the step
 * threw and disposed them itself.
 */
type Refused = { refusal: Result; outcomesWithData: readonly OutcomeWithData[]; planned: readonly FlowSnapshot[] };

/** What a step did: committed the snapshot it returns, with any refusal of a floor step; or refused, committing
 * nothing. */
type StepOutcome = { committed: FlowSnapshot; refusal: Result | null } | ({ committed: null } & Refused);

/**
 * One dispatch, from its reducers to its last commit, a transition's end included: where it goes, and what its entry
 * records.
 */
type DispatchRun = {
  target: object;
  meta: StateFlowMeta;
  signal: Signal;
  /** Writes no entry; see {@link DispatchOptions}. */
  mute: boolean;
  /** The entry its steps write. */
  collector: ResultCollector;
  /** The transitions it aborts (see {@link answeredBy}): set on an abort's dispatch, empty for a refused one, and kept
   * by the ends of the transitions that dispatch declares; null on any other. */
  aborted: readonly Transition[] | null;
  /** The works of the transition whose end, or whose drop by an accepted abort, this run's entry writes; absent on
   * any other run. finish tells the taps those still unsettled. */
  works?: readonly WorkCall[];
  /** The changes the run's step committed, as the engine commits them; unset while nothing committed. */
  committed?: readonly StateChange[];
  /** The id of the lock whose send made the run, null for a bare dispatch; a queued send keeps the id it was queued
   * under. The background runs its steps start fold under that lock while it is held (see foldAnswer). */
  lockId: symbol | null;
  /** The background runs its steps started, which the done() of its result waits for (see awaitBackgroundRuns). The run
   * of a transition's end shares its send's list (see endTransition), so the runs an end starts join it, even after the
   * send returned. */
  backgroundRuns: BackgroundRun[];
  /** The records of the outcomes its steps' declared exit, update, enter and call handlers answered, in the order of
   * their calls, which the result of its entry reports (see finish). */
  outcomes: OutcomeRecord[];
};

/**
 * A background run: a declared handler `on: "background"` running on a node (see `handlers` in the options of a
 * variant), which, unlike a transition's work, does not hold the lock. Kept from the commit of the step that started it
 * until its answer's step takes it, it throws, or it ends unanswered.
 */
type BackgroundRun = {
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
  fold: { promise: Promise<Folded>; resolve: (folded: Folded) => void };
};

/** What became of a background run, for the done() of the send that started it: its record, or none when it answered
 * noOutcome, and its answer's step's result, null when no step was made of the answer. */
type Folded = { records: OutcomeRecord[]; result: Result | null };

/** The key under which a background run's answer travels in its message (see answerMessage). */
const ANSWER = Symbol("ANSWER");

/** A background run's answer as the engine dispatches it (see OutcomeMessage), carrying the run and the outcome. */
type AnswerMessage = OutcomeMessage & { readonly [ANSWER]: { backgroundRun: BackgroundRun; outcome: Outcome } };

/**
 * A transition handler as its transition's work calls it, on the node of `call`: its ref, whose id names it in the log,
 * and `invoke`, which calls it on the end's target as planned, with the transition's signal.
 */
type PlannedWork = {
  call: HandlerCall;
  ref: HandlerRef;
  invoke: () => unknown;
};

/** A transition handler called as a transition's work, the Result it settled to, null until it settles, and the
 * outcome it answered, which its record reports, null while it has answered none. */
type WorkCall = PlannedWork & { result: Result | null; answered: Outcome | null };

/** A commit delegate (see DelegatingOutcome.onCommit), with the exit, update, enter or transition call and the name of
 * the handler whose result carried it, which the log entry of its throw names. */
type DelegateCall = { call: HandlerCall; name: string; delegate: () => void };

/** A declared transition from its start to its end; see {@link startTransition}. Each transition a dispatch declares
 * has its own: its work, its timer and its signal belong to it alone. */
type Transition = {
  /** The dispatch that declared it. */
  run: DispatchRun;
  declared: DeclaredAnswer;
  /** Aborts the signal its work's handlers share, with a TransitionAborted: on an accepted abort, the timeout, a
   * failure, or disposeFlow. */
  controller: AbortController;
  /** Fires at the deadline and calls `expire`; every other end clears it. Set when the work starts. */
  timer: unknown;
  /** What the timer calls: the timeout's end (see {@link onTimeout}), or, once an abort is accepted, the end of the
   * abort's wait for the work (see {@link abortTransition}). Set when the work starts. */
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

/** A send the lock holder made while a transition was pending, the id of the lock it was made under, and the settle of
 * its pending result. */
type QueuedSend = {
  signal: Signal;
  options: DispatchOptions;
  lockId: symbol | null;
  settle: (outcome: Result | Promise<Result>) => void;
};

/** The node a declared event was decided for, as its listener gets it: its path, as the log names it, and its key in
 * its parent's Items, undefined elsewhere. */
type EventPlace = { readonly path: string; readonly key: unknown };

/** A listener of a declared event (see listen). */
type Listener = (payload: unknown, at: EventPlace) => void;

/** The message of the log entry a lock's release writes for the declared events it decided: no one sends it, it only
 * names what wrote the entry, as a signal names a step's. */
const RELEASE: Signal = Object.freeze({
  [MESSAGE_KIND]: "release" as const,
  [Symbol.toStringTag]: "release",
  [Symbol.toPrimitive]: () => "release",
});

/** A lock's dispatch function; see {@link lock}. */
export type DispatchFn = ((signal: Signal, options?: DispatchOptions) => Result) & {
  [Symbol.asyncDispose](): Promise<void>;
};

//#endregion

//#region Helper Functions

/**
 * The flow applyFlow set up on `target`.
 *
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
function stateMeta(target: object): StateFlowMeta {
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
function disposedError(meta: StateFlowMeta): StateFlowError {
  return new StateFlowError("SF008", `${meta.name} is disposed`);
}

/** A promise and the function that resolves it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  // The executor runs synchronously, so `resolve` is replaced before this function returns.
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

//#endregion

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

/** The target's committed states by name, frozen: reducers read it, and a write to it would change no state. */
function prepareSnapshot(target: object, meta: StateFlowMeta): FlowSnapshot {
  return Object.freeze(
    Object.fromEntries(meta.states.map((s) => [s[Symbol.toStringTag], Reflect.get(target, s[Symbol.toStringTag])])),
  );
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
 *   declares has nothing set for it (see listHandlers), naming each; so does the first after replaceHandlers' dispose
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
          : queueBehindTransition(meta, signal, options, id);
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

//#region Dispatch

/** A new dispatch of `signal` on `target` under the lock `lockId`, with its own entry; `aborted` is set on an
 * abort's. */
function newRun(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  aborted: readonly Transition[] | null,
  lockId: symbol | null,
): DispatchRun {
  // Production never registers a tap, so a dispatch must not pay a call and a closure for one: each place that tells
  // the taps checks the set's size first.
  taps.size > 0 && tellTaps(meta, (tap) => tap.dispatched(target, signal));
  return {
    target,
    meta,
    signal,
    mute: options.mute === true,
    collector: new ResultCollector(meta.name, signal),
    aborted,
    lockId,
    backgroundRuns: [],
    outcomes: [],
  };
}

/** Tags `result` with the run's signal and the records of the outcomes its declared handlers answered, finishes the
 * run's entry with it and `snapshot`, its final states, tells the taps the step ended (see FlowTap.ended), and returns
 * it. Every entry, a muted one too, ends here. */
function finish(run: DispatchRun, snapshot: FlowSnapshot, result: Result): Result {
  const tagged = result.withSignal(run.signal).withOutcomes(run.outcomes);
  finishEntry(run.meta, run.collector, snapshot, tagged, run.mute);
  if (taps.size > 0) {
    const { entry } = run.collector;
    // The works of the transition this entry ends or drops have not settled since it wrote them: a work settles on a
    // later microtask (see startWork), and everything from there to here runs in one synchronous call.
    const step: FlowTapStep = {
      signal: run.signal,
      abort: run.aborted !== null,
      result: tagged,
      transition: entry.transition,
      pending: run.meta.pending.length > 0,
      changes: run.committed ?? [],
      events: entry.events,
      unsettled: (run.works ?? []).filter((work) => work.result === null).map((work) => work.call),
    };
    tellTaps(run.meta, (tap) => tap.ended(run.target, step));
  }
  return tagged;
}

/**
 * Reduces `signal` from the committed snapshot and runs what its reducers decided, as a send of the lock `lockId`, null
 * for a bare dispatch; a background run's answer goes to {@link takeAnswer} instead. Does not check the lock, a pending
 * transition or re-entry: its callers do. A signal, unlike an answer, which only finishes what a send started, runs
 * only once every declared handler is set (see checkHandlersSet). When the steps started background runs, the result's
 * done() waits for them too (see {@link awaitBackgroundRuns}).
 */
function dispatchNow(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): Result {
  const answer = (signal as Partial<AnswerMessage>)[ANSWER];
  // The taps are told the dispatch first, so a tool that stands in for the handlers of each target it is told of
  // does so before the check.
  const run = newRun(target, meta, signal, options, null, lockId);
  const committed = prepareSnapshot(target, meta);
  if (answer !== undefined) {
    return takeAnswer(run, committed, answer.backgroundRun, answer.outcome);
  }
  if (!meta.checked) {
    checkHandlersSet(target, meta);
  }
  const reduction = reduce(meta.states, committed, signal, meta.reducers, meta.byValue);
  return awaitBackgroundRuns(
    runPlan(run, committed, prepareDispatch(meta, committed, reduction, [])),
    run.backgroundRuns,
  );
}

/**
 * Runs the step of `outcome`, the answer of `backgroundRun`, on the committed snapshot: the row of the
 * run's variant decides it at the run's node, and other states' rows of its name take it (see {@link reduceOutcome}).
 * The background runs that step starts join no done(): only the runs a send's steps start do. An answer whose run ended
 * while it waited for its turn, so that it is no longer its node's run, is Ignored: unlike one that arrives after its
 * run ended (see onBackgroundRunAnswered), it was sent already, so its turn has an entry, as every queued send's has.
 */
function takeAnswer(run: DispatchRun, committed: FlowSnapshot, backgroundRun: BackgroundRun, outcome: Outcome): Result {
  const { meta } = run;
  const key = backgroundRunKey(backgroundRun.call, backgroundRun.ref);
  if (meta.backgroundRuns.get(key) !== backgroundRun) {
    const dropped = `${String(run.signal)} came after its background handler's run ended; the answer is dropped`;
    return finish(run, committed, Verdict.ignored("SF095", dropped));
  }
  // Its step takes the answer now, so the run is over: a step that leaves the variant has nothing to abort.
  meta.backgroundRuns.delete(key);
  const taken = { call: backgroundRun.call, name: outcome.name, data: outcome.data };
  const reduction = reduceOutcome(meta.states, committed, taken, String(run.signal), meta.reducers, meta.byValue);
  return runPlan(run, committed, prepareDispatch(meta, committed, reduction, []));
}

/** Runs `plan`, what a dispatch's reducers decided on `committed`: its refusal or Ignored as the run's result, or its
 * first step, a declared transition's temp step included. */
function runPlan(run: DispatchRun, committed: FlowSnapshot, plan: Result | Plan): Result {
  if (plan instanceof Result) {
    return finish(run, committed, plan);
  }
  return plan.reduction.declared.length > 0 ? startTransition(run, plan) : runOk(run, plan);
}

/**
 * Plans, without touching the world, what `reduction`, the reducers' reduction of a signal on the committed snapshot
 * `C` (see {@link reduce}), decided: their answers composed into the tree (see {@link face}), and the first step, to
 * next, or for declared transitions to their temp face: there each declaring node holds its temp, while every other
 * answer takes its next.
 * `aborted` are the transitions an abort's dispatch aborts, none for any other dispatch; it leaves the others pending,
 * and no answer of it replaces their nodes (see {@link answeredBy}). Returns the reducers' refusal or Ignored; an Error
 * when the answers break a rule of the plan, each checked in this order (see {@link findConflict}, the transitional
 * check below, {@link findStepError}), so nothing commits; or the plan.
 */
function prepareDispatch(
  meta: StateFlowMeta,
  C: FlowSnapshot,
  reduction: Reduction | Result,
  aborted: readonly Transition[],
): Result | Plan {
  if (reduction instanceof Result) {
    return reduction;
  }
  const conflict = findConflict(reduction);
  if (conflict !== null) {
    return conflict;
  }
  const N = face(C, reduction.decided, (answer) => answer.next);
  const T =
    reduction.declared.length === 0
      ? N
      : face(C, reduction.decided, (answer) => answer.transition?.temp ?? answer.next);
  const first = { ...prepareStep(meta, C, T), call: askedCalls(reduction) };
  // The transitional check: an Error when the dispatch would leave a node in a transitional variant, which commits
  // only as the temp of a declared transition. An abort's dispatch runs on a snapshot that holds one, the temp of
  // each pending transition, and its reducers must leave those of the transitions it aborts:
  // - None may stay at any depth of next (`N`), once the transitions the abort leaves pending have reached their next,
  //   as their ends will put it. The temp face needs no check of its own: outside the declaring nodes' subtrees it
  //   holds the variants `N` holds, and inside them a temp may hold transitional variants.
  // - None may stand in a failed as it composes with the failed of the answers below it: each one's failed, or its
  //   node before the signal when it declares none.
  const atNexts = reachedNext(N, keptBy(meta, aborted));
  const left = findTransitionalIn(C, atNexts);
  if (left !== null) {
    const variant = (instanceAt(atNexts, left) as StateInstance)[VARIANT];
    return Verdict.error(
      new StateFlowError(
        "SF021",
        `${pathName(left)} would be left in ${String(variant)}, a transitional variant, which commits only as the temp of a declared transition`,
      ),
    );
  }
  for (const answer of reduction.answers) {
    const failed = answer.failed;
    if (failed === undefined) {
      continue;
    }
    const composed = compose(answer.node, (b) => (b === answer ? failed : (b.failed ?? b.before)), answer.before);
    const found = findTransitional(answer.before, composed, answer.node.path);
    if (found !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF022",
          `${pathName(answer.node.path)}: its failed ${String(failed)} would leave ${pathName(found)} in a transitional variant`,
        ),
      );
    }
  }
  return findStepError(meta, reduction, first, aborted) ?? { C, reduction, first };
}

/** The transitions pending on `meta`'s target that a dispatch aborting `aborted` leaves pending: every other one. */
function keptBy(meta: StateFlowMeta, aborted: readonly Transition[]): Transition[] {
  return meta.pending.filter((t) => !aborted.includes(t));
}

/**
 * Whether `answer` replaces or removes the node at `path`, its own node or one below it: its next, its temp or its
 * failed holds there another instance than its node before the signal held, the one its reducer saw.
 */
function replaces(answer: Answer, path: Path): boolean {
  if (!within(path, answer.node.path)) {
    return false;
  }
  const below = path.positions.slice(answer.node.path.positions.length);
  const was = heldAt(answer.before, below);
  return [answer.next, answer.transition?.temp, answer.failed].some((x) => x !== undefined && heldAt(x, below) !== was);
}

/** `snapshot` with the node of each transition of `kept` at its next, as its end puts it there (see endFace). */
function reachedNext(snapshot: FlowSnapshot, kept: readonly Transition[]): FlowSnapshot {
  return kept.reduce((reached, t) => endFace(reached, t.declared, t.declared.next), snapshot);
}

/**
 * The plan's conflict check: an Error when a reducer's answer replaced or removed a node below it whose own reducer
 * answered too, so two reducers would decide one state; null when there is none. An answer's next, temp and failed
 * must each hold every answered node below it (see {@link findLostAnswer}).
 */
function findConflict(reduction: Reduction): Result | null {
  for (const answer of reduction.answers) {
    for (const x of [answer.next, answer.transition?.temp, answer.failed]) {
      const lost = isState(x) ? findLostAnswer(x, answer.node) : null;
      if (lost !== null) {
        return Verdict.error(
          new StateFlowError(
            "SF023",
            `${pathName(answer.node.path)} replaced or removed ${pathName(lost.path)}, whose own reducer also answered`,
          ),
        );
      }
    }
  }
  return null;
}

/**
 * The plan's step checks: an Error when a step of the plan enters an asynchronous variant, or a face it may commit
 * breaks one of the DisposableBox rules (see {@link findBoxError}); null when none does.
 *
 * No step may make a node enter an asynchronous variant but the end of a declared transition into it, whose work is
 * that variant's transition handlers. The variant's mark decides, whatever handlers are set. Every other step is
 * synchronous, so none of these may enter one:
 * - `first`: to next, or to the temp face (which is next without a transition);
 * - the failed step after a refused `first`, which runs when an answer declared a failed: to the failed face, where
 *   each answer holds its failed, or else its instance before the signal, as one without failed stays;
 * - each declared transition's failed end, from the temp face to its failed.
 *
 * The DisposableBox rules check the faces the plan may commit; in an abort's dispatch (`aborted`, the transitions it
 * aborts) the failed step's face holds such a transition's failed where the failed face would leave its temp, as
 * failPath places it (see {@link failedFaceOfAbort}).
 *
 * The ends and the failed ends start from the committed temp, which is not made yet, so their faces are planned here
 * from the temp face, each end alone. For the entry rule that is exact: a fold changes no variant, another state's
 * answer to an outcome with data commits in the temp step only where both ends keep the node (see endsHold), and an end
 * changes only its own declaring node.
 */
function findStepError(
  meta: StateFlowMeta,
  reduction: Reduction,
  first: Step,
  aborted: readonly Transition[],
): Result | null {
  const entered = findAsynchronousEntryIn(first.from, first.to);
  if (entered !== null) {
    return Verdict.error(
      new StateFlowError("SF024", `${entering(entered)}, whose entry is asynchronous; declare a transition`),
    );
  }

  const { declared } = reduction;

  // Each failed step's start and the face it goes to, with its name in an Error. Without a failed declared, the failed
  // face holds the committed instances, which it does not enter anew, so it is not built.
  const followed: Array<[FlowSnapshot, FlowSnapshot, string]> = [];

  // For the DisposableBox checks: the faces the plan may commit before the declared transitions' ends, and the faces
  // of those ends, two per transition, each with its name in an Error.
  const faces: Array<[FlowSnapshot, string]> = [[first.to, declared.length === 0 ? "in next" : "in temp"]];
  const ends: Array<[FlowSnapshot, string]> = [];

  if (reduction.answers.some((answer) => answer.failed !== undefined)) {
    const F = face(first.from, reduction.decided, (answer) => answer.failed ?? answer.before);
    followed.push([first.from, F, "in the failed step"]);

    // An abort's failed step also ends the transitions it aborts in their failed, where F would leave their temps
    // (see failPath), so that is the face it may commit.
    faces.push([failedFaceOfAbort(meta, first.from, F, aborted).face, "in the failed step"]);
  }

  const temp = first.to;
  for (const answer of declared) {
    const failedEnd = endFace(temp, answer, answer.failed);
    followed.push([temp, failedEnd, "at the failed end of the transition"]);
    ends.push(
      [endFace(temp, answer, answer.next), "at the end of the transition"],
      [failedEnd, "at the failed end of the transition"],
    );
  }

  for (const [from, failed, where] of followed) {
    const asynchronous = findAsynchronousEntryIn(from, failed);
    if (asynchronous !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF025",
          `${entering(asynchronous)}, whose entry is asynchronous, ${where}; declare a transition`,
        ),
      );
    }
  }

  // Skipped while no DisposableBox was made: no face can hold one then.
  return madeDisposableBoxes === 0 ? null : findBoxError(first, faces, ends);
}

/**
 * The plan's DisposableBox checks (see DisposableBox): an Error when a face of `faces`, those the plan may commit
 * before a declared transition's ends, or of `ends`, the faces of those ends, breaks a rule of one face (see
 * {@link findFaceBoxError}); or when an end holds a box that the committed states (`first.from`) hold and the temp
 * (`first.to`) does not, since the temp's commit disposes it. Each face comes with its name in an Error. Null when none
 * does.
 */
function findBoxError(
  first: Step,
  faces: ReadonlyArray<[FlowSnapshot, string]>,
  ends: ReadonlyArray<[FlowSnapshot, string]>,
): Result | null {
  for (const [face, where] of [...faces, ...ends]) {
    const found = findFaceBoxError(face, where);
    if (found !== null) {
      return found;
    }
  }

  // Only a declared transition has ends. Its temp commits before them and disposes what it drops of the committed
  // states, so neither end may hold that again.
  if (ends.length === 0) {
    return null;
  }

  const temp = new Set(placesIn(first.to).map((place) => place.box.deref()));
  const committed = new Map(placesIn(first.from).map((place) => [place.box.deref(), place]));
  for (const [end, where] of ends) {
    for (const place of placesIn(end)) {
      const value = place.box.deref();
      const was = committed.get(value);
      if (was !== undefined && !temp.has(value)) {
        return Verdict.error(
          new StateFlowError(
            "SF026",
            `${placeName(place)} holds ${String(place.box)} ${where}, which the temp drops from ${placeName(was)}; the temp's commit disposes it`,
          ),
        );
      }
    }
  }
  return null;
}

/**
 * The DisposableBox rules of one face (see DisposableBox): an Error, which names the places and has `where` name the
 * face, when `face` holds one box in two places or a box the engine disposed already; null when it holds neither. Two
 * boxes are one by Box.equals, so the places are keyed by the boxed value.
 */
function findFaceBoxError(face: FlowSnapshot, where: string): Result | null {
  const seen = new Map<unknown, Place>();
  for (const place of placesIn(face)) {
    const value = place.box.deref();
    const twin = seen.get(value);
    if (twin !== undefined) {
      return Verdict.error(
        new StateFlowError(
          "SF027",
          `${placeName(twin)} and ${placeName(place)} hold ${String(place.box)} ${where}; a DisposableBox has one place in the states`,
        ),
      );
    }

    if (disposedValues.has(value)) {
      return Verdict.error(
        new StateFlowError(
          "SF028",
          `${placeName(place)} holds ${String(place.box)} ${where}, which the engine disposed already`,
        ),
      );
    }

    seen.set(value, place);
  }
  return null;
}

/** How an Error names `place`: the node's path as the log names it, then the prop (`link.conn`). */
function placeName(place: Place): string {
  return `${pathName(place.path)}.${place.prop}`;
}

/** "<path> enters <variant>", for the node at `path` entering `entered`. */
function entering({ path, entered }: AsynchronousEntry): string {
  return `${pathName(path)} enters ${String(entered[VARIANT])}`;
}

/**
 * Runs a dispatch whose reducers declared no transition: its first step commits next, and when a handler refuses it
 * the failed path follows in the same entry (see {@link failPath}). Returns the dispatch's result.
 */
function runOk(run: DispatchRun, plan: Plan): Result {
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

//#endregion

//#region Failed

/**
 * The failed path of `refused`, a refused ok or temp step, written to its entry: every answer goes to the failed its
 * reducer declared, and one without failed stays as it was. The failed step is the diff from the snapshot the reducers
 * ran on to that face, and takes over what the refused step carried (see {@link runFailedStep}). In a transition's
 * dispatch, its entry is marked failed when that step commits.
 */
function failPath(run: DispatchRun, plan: Plan, refused: Refused): Result {
  const F = face(plan.C, plan.reduction.decided, (answer) => answer.failed ?? answer.before);
  const { face: failed, ending } = failedFaceOfAbort(run.meta, plan.C, F, run.aborted ?? []);
  const step = prepareStep(run.meta, plan.C, failed);
  if (plan.reduction.declared.length > 0 && step.changes.length > 0) {
    run.collector.setTransition("failed");
  }
  return runFailedStep(run, step, refused, ending ? "aborted" : null);
}

/**
 * `F`, the failed face of a dispatch on `C`, with each transition of `aborted`, those an abort's dispatch aborts, that
 * F would leave in a transitional variant at its failed; and `ending`, whether there was one, which makes the step's
 * FAILURE cause "aborted".
 * An abort's dispatch runs on a snapshot that holds the temps of the transitions it aborts, at or below their declaring
 * nodes. A node without failed keeps its temp, and a transitional variant commits only as a temp, so such a transition
 * ends in its failed in this step, with the other answers' failed. The temps of the transitions the abort leaves
 * pending stay, so the check looks at each aborted node once those have reached their next (see reachedNext).
 * Placed on this face, that failed enters no asynchronous variant: what it shares with its temp comes from this face,
 * which this dispatch's plan checked, and its own plan checked the rest against that temp, which `C` holds as it
 * committed (a fold changes no variant, and another state's answer in that temp step stands only where the failed
 * keeps the node, see endsHold).
 */
function failedFaceOfAbort(
  meta: StateFlowMeta,
  C: FlowSnapshot,
  F: FlowSnapshot,
  aborted: readonly Transition[],
): { face: FlowSnapshot; ending: boolean } {
  const atNexts = reachedNext(F, keptBy(meta, aborted));
  let failed = F;
  let ending = false;
  for (const { declared } of aborted) {
    const { path } = declared.node;
    if (findTransitional(instanceAt(C, path), instanceAt(atNexts, path) as StateInstance, path) !== null) {
      failed = endFace(failed, declared, declared.failed);
      ending = true;
    }
  }
  return { face: failed, ending };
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
function runFailedStep(run: DispatchRun, step: Step, refused: Refused, cause: "timeout" | "aborted" | null): Result {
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
 * FAILURE, with `data`, as an outcome to fold for each node the failed step `step` enters or updates whose variant
 * has a row for it, in the order the step makes those calls, updates before enters. Every such node lies inside a
 * failed that a reducer declared, since a node without one keeps its instance.
 */
function failureOutcomes(step: Step, data: FailureData): OutcomeToFold[] {
  return [...step.update, ...step.enter].flatMap((call) =>
    FAILURE in call.instance[VARIANT][OUTCOME_ROWS] ? [{ call, name: FAILURE, data }] : [],
  );
}

//#endregion

//#region Steps

/**
 * The step from `from` to `to`, a frozen snapshot, prepared without touching the world: each state's tree is
 * diffed node by node (see {@link diffNode}). Inside each tree, exits run children first and later siblings
 * first, and updates and enters parents first; the states take their turns in the flow's order.
 */
function prepareStep(meta: StateFlowMeta, from: FlowSnapshot, to: FlowSnapshot): Step {
  const exit: HandlerCall[] = [];
  const update: HandlerCall[] = [];
  const enter: HandlerCall[] = [];
  const changes: StateChange[] = [];
  for (const def of meta.states) {
    const state = getName(def);
    const tree: TreeDiff = { exit: [], update, enter, changes };
    diffNode(from[state], to[state], topLevel(state), undefined, tree);
    // diffNode collects in pre-order; reversed, this tree's exits run children first and later siblings first.
    exit.push(...tree.exit.reverse());
  }
  return { from, to, exit, update, enter, call: [], changes };
}

/**
 * The calls the answers of `reduction` ask for (see StateResult.call), in the order the reducers answered, each on its
 * node as its reducer saw it: the call moment of the first step of their signal.
 */
function askedCalls(reduction: Reduction): AskedHandlerCall[] {
  // `key` is read only by argument builders, which a call has none of.
  return reduction.answers.flatMap(({ node: { path }, before, call }) =>
    call === undefined ? [] : [{ path, name: pathName(path), instance: before, key: undefined, asked: call }],
  );
}

/**
 * Runs a prepared step: its exit, update and enter handlers and the calls its reducers asked for (see
 * StateResult.call), the fold of the outcomes with data the update and enter handlers answered into the nodes whose
 * handlers answered them, the answers of the other states that take those outcomes (see {@link answerOutcomes}), the
 * commit of what that gives, then the commit delegates: `delegates` first, then those the handlers' outcomes carry, of
 * every round, in the order of their calls (see DelegatingOutcome.onCommit), then the commit handlers, then the
 * disposal of the DisposableBoxes the step carried that the committed states do not hold (see {@link disposeCarried}).
 *
 * The handlers of the moments see the instances as the reducers declared them; the commit, the delegates, the commit
 * handlers, the subscribers and the entry's changes see them folded.
 *
 * `outcomesWithData` and `planned` are what the step carries besides its own, whose DisposableBoxes it disposes with
 * its own: at a declared transition's end (see {@link reachNext}), its work's outcomes with data and the end's face
 * before they folded in; in a failed step, what the refused step before it carried (see {@link runFailedStep}). At the
 * end, `delegates` are those its work's results carry, which the end step runs before its own handlers' and drops with
 * them when it does not commit.
 *
 * When other states took a result, a further round runs the handlers of the nodes their answers change, on the target
 * with the results folded in, and folds the outcomes with data those handlers answer, which other states may take in
 * turn; the step commits once a round leaves nothing more to take. A round answers only nodes that no earlier round,
 * and no reducer of the step, changed, so the rounds end.
 *
 * A moment's refusal or a fold's or an answer's failure stops the step: nothing after it runs, nothing commits, the
 * entry gets the changes the round attempted, and the step returns what it carried, which the failed step after it
 * takes over. A failed step (`failure` given: the FAILURE data of what refused the step before it, or ended the
 * transition) is a floor, which commits whatever its handlers return instead: every moment runs, every outcome that
 * folds folds, the commit and the commit handlers run, and the refusals come back with what it committed. Its first
 * fold starts with FAILURE (see {@link failureOutcomes}).
 *
 * In a temp step (`starting`, the transitions its dispatch declared), they are pending from the commit on, so a commit
 * handler that calls sync() or lock() waits for their ends.
 *
 * The update, enter and call handlers of every round get the step's AbortSignal, which aborts when the step does not
 * commit, whatever stopped it, and never once it committed (see Implementation). A throw that stops the step before its
 * commit (a string form, see logChanges) reaches the caller, and no failed step takes over what the step carried: as
 * the signal aborts, the DisposableBoxes the committed states do not hold are disposed. The step is the unit because
 * its rounds commit together or not at all.
 */
function runStep(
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

  // The given ones, then those the rounds add; a step that does not commit drops them all unrun.
  const delegates: DelegateCall[] = [...givenDelegates];

  // What the step carries, whose DisposableBoxes are disposed when the committed states after it do not hold them: the
  // outcomes with data, those given, then those of every round; and the snapshots, those given, the step's target, then
  // that of every further round, which holds what the round before folded and answered.
  const outcomesWithData: OutcomeWithData[] = [...givenOutcomesWithData];
  const planned: FlowSnapshot[] = [...givenPlanned, step.to];

  meta.inStep = true;
  try {
    let refusal: Result | null = null;
    let failures: OutcomeToFold[] = failure === null ? [] : failureOutcomes(step, failure);
    let round = step;
    let to: FlowSnapshot;
    for (;;) {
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
      if (ran.failure !== null) {
        refusal = refusal === null ? ran.failure : refusal.merge(ran.failure);
        if (!floor) {
          logChanges(collector, prepareStep(meta, step.from, round.to).changes);

          // Inside the step guard, so a listener can no more dispatch to or dispose the target than a handler can.
          controller.abort();
          return { committed: null, refusal, outcomesWithData, planned };
        }
      }
      if (ran.answered === ran.folded) {
        to = ran.folded;
        break;
      }
      round = prepareStep(meta, ran.folded, ran.answered);
      planned.push(round.to);
      failures = [];
    }
    // Every node the step changed, with what commits there, undefined where a position empties, and the enter calls,
    // whose commit handlers run: the diff from where the step started to what its rounds left.
    const done = prepareStep(meta, step.from, to);
    logChanges(collector, done.changes);
    applyState(target, meta, done.changes, collector);
    run.committed = done.changes;
    meta.pending.push(...starting);
    // A delivery point of declared events: a commit made while no lock is held or being taken, and a temp step, whose
    // transitions a lock's release waits for, so the application sees the temp while their work runs. lock() sets
    // lockHolder before it waits for the pending transitions, so a commit made during that wait, while the lock is
    // being taken, is told at that lock's release.
    if (meta.lockHolder === null || starting.length > 0) {
      collector.logEvents(tellEvents(target, meta));
    }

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
    disposeCarried(meta, [step.from, ...planned], outcomesWithData, to);

    // After the commit, still inside the step guard: a background run's synchronous part, and its signal's abort
    // listeners, can no more dispatch to or dispose the target than a handler can.
    endLeftBackgroundRuns(meta, done);
    restartChangedBackgroundRuns(run, done);
    startEnteredBackgroundRuns(run, done);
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
 * Disposes each DisposableBox a step carried that `kept`, the committed states after it, does not hold (see
 * DisposableBox): those that the top-level instances of the snapshots `dropped` hold where `kept` holds another
 * instance, and those of `outcomesWithData`, the outcomes with data the step's handlers answered, a data that is a box
 * included. `dropped` is the side of the step that did not stay: what it planned, and after a commit the states before
 * it too. A failed step's `dropped` and `outcomesWithData` include what the refused step before it carried. Each value
 * is disposed once, through `Symbol.dispose`, or else `Symbol.asyncDispose`, not awaited; a throw or a rejection goes
 * to console.error. Skipped while no DisposableBox was made: no state or result can hold one then.
 */
function disposeCarried(
  meta: StateFlowMeta,
  dropped: readonly FlowSnapshot[],
  outcomesWithData: readonly OutcomeWithData[],
  kept: FlowSnapshot,
): void {
  if (madeDisposableBoxes === 0) {
    return;
  }

  const carried: Place[] = [];
  for (const snapshot of dropped) {
    for (const state in snapshot) {
      if (snapshot[state] !== kept[state]) {
        addPlaces(snapshot[state], topLevel(state), carried);
      }
    }
  }

  // An outcome's data may be a box itself, placed here under the outcome's name, or hold boxes in its props as a node
  // does. A string is skipped: for-in would read each of its characters as a prop.
  for (const { call, name, data } of outcomesWithData) {
    if (data instanceof DisposableBox) {
      carried.push({ box: data, path: call.path, prop: name });
    } else if (typeof data === "object") {
      addPlaces(data, call.path, carried);
    }
  }

  // Every node of the committed states counts, so they are read only when the step carried a box.
  if (carried.length === 0) {
    return;
  }

  const held = new Set(placesIn(kept).map((place) => place.box.deref()));
  for (const { box } of carried) {
    const value = box.deref();
    if (held.has(value) || disposedValues.has(value)) {
      continue;
    }
    disposedValues.add(value);

    // DisposableBox.of took a value that has one of the two. The executor runs at once, so a sync dispose is called
    // now; its throw, like an async dispose's rejection, rejects the promise, which nothing awaits.
    new Promise((resolve) => resolve((value[Symbol.dispose] ?? value[Symbol.asyncDispose]).call(value))).catch(
      (err: unknown) => console.error(`[SF/${meta.name}] the dispose of ${String(box)} failed:`, err),
    );
  }
}

/**
 * Runs one round of a step that started from `from`: the exit, update and enter handlers of `round` and the calls its
 * reducers asked for, which only the first step of a dispatch or an accepted abort has, in its first round (see
 * askedCalls; prepareStep, which builds every later round and the failed step, asks for none), the fold of `failures`
 * and of the outcomes with data the update and enter handlers answer into `round.to`, in the order of their calls, and
 * the other states' answers to those outcomes (see {@link answerOutcomes}); `declared` are the transitions whose temps
 * the step commits, none in any other step, `signal` the step's AbortSignal, and `delegates` the step's commit
 * delegates, which the handlers' results add to.
 *
 * @returns The round's failure: outside a floor step, the first moment's refusal, which stops the round, or the fold's
 *   or an answer's; in a floor step, the merge of all of them; null when none failed. Also the target with the outcomes
 *   folded in, and that target with the answers composed in, the same snapshot when no other state took an outcome; and
 *   the outcomes with data the round's handlers answered.
 */
function runRound(
  run: DispatchRun,
  from: FlowSnapshot,
  round: Step,
  failures: readonly OutcomeToFold[],
  floor: boolean,
  declared: readonly DeclaredAnswer[],
  signal: AbortSignal,
  delegates: DelegateCall[],
): { failure: Result | null; folded: FlowSnapshot; answered: FlowSnapshot; outcomesWithData: OutcomeWithData[] } {
  const outcomesWithData: OutcomeWithData[] = [];
  const refusals: Result[] = [];
  for (const kind of ["exit", "update", "enter", "call"] as const) {
    const refused = runMoment(run, kind, round[kind], from, round.to, outcomesWithData, signal, delegates);
    if (refused !== null) {
      refusals.push(refused);
      if (!floor) {
        return { failure: refused, folded: round.to, answered: round.to, outcomesWithData };
      }
    }
  }
  const folded = fold(round.to, [...failures, ...outcomesWithData], floor);
  const answered = answerOutcomes(run.meta, from, folded, floor, declared);
  if (answered.failure !== null) {
    refusals.push(answered.failure);
  }
  return {
    failure: refusals.length > 0 ? mergeResults(refusals) : null,
    folded: folded.snapshot,
    answered: answered.snapshot,
    outcomesWithData,
  };
}

/**
 * Takes each outcome with data among `folded.taken`, the outcomes a fold into a step's target folded, as a fact of
 * the flow: the other states' answers to it compose into `folded.snapshot` (see {@link answerOutcome}), on top of the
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
function answerOutcomes(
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
  // the step's target, which the plan checked, or at a transition's end reachNext checks.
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
 * temp step of `declared`, a node at or below a declaring node that its next or failed does not keep (see {@link
 * endsHold}); it replaces or removes the node of a transition pending while the step runs, at the end of another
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
  // has it to take the step's changes below from. With no answer, `to` itself, the same snapshot, which tells runStep
  // that no further round is due.
  return reduction.answers.length === 0
    ? to
    : face(to, reduction.decided, (answer) =>
        adopt(answer.next, answer.before, instanceAt(to, answer.node.path) as StateInstance),
      );
}

/**
 * Whether the ends of `declared`, its next and its failed, keep `x`, the instance of the node at `path` before the temp
 * step, as the temp does, when `path` is the declaring node or below it; true for a node elsewhere. The end puts what
 * the temp step committed in the place of what the ends keep (see adoptAt), so another state's answer there commits at
 * the end too; a node an end builds anew is that end's decision, as for the answers of the transition's own signal.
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
 * - Which run: all of them, but an update handler only when its arguments changed: when what its builder makes from the
 *   new instance, on `snapshot`, and from the node's instance in `from`, the snapshot the step started from, differ
 *   (see {@link argsChanged}). Otherwise it is not called, logged or recorded. In a later round too the instance
 *   before is the one in `from`, since the one the round replaces may be an engine rebuild an earlier round's fold
 *   made.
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
  from: FlowSnapshot,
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
        if (kind === "update" && !argsChanged(declared.spec, call, from, () => args)) {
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
 * The arguments the builder of `spec` makes from `instance`, an instance of the node of `call`, and a reducer's ctx
 * on `snapshot` (the node's parent there, its key), in reducer scope, so the builder reads the instance and the
 * snapshot and nothing else, as a reducer does. A throw goes to the caller.
 */
function argsOf(spec: HandlerSpec, instance: StateInstance, call: HandlerCall, snapshot: FlowSnapshot): object {
  const parentPath = above(call.path);
  const parent = parentPath === undefined ? undefined : instanceAt(snapshot, parentPath);
  // runMoment passes a call's own arguments and never builds them here, so `spec` is another moment's.
  const built = spec as Exclude<HandlerSpec, CallSpec>;
  return runInReducer(() => built.args(instance, reducerContext(snapshot, parent, call.key)));
}

/** Whether two objects one builder made hold the same keys with the same values, each compared by Object.is. */
function sameArgs(before: object, after: object): boolean {
  const keys = Object.keys(after);
  return (
    keys.length === Object.keys(before).length &&
    keys.every(
      (key) =>
        key in before && Object.is((before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key]),
    )
  );
}

/**
 * Calls the implementation of `declared` with `args` (see {@link argsOf}), the answer factories of its outcomes and
 * `signal`, which an exit and a commit handler do not get. Returns what the implementation returned; a throw goes to
 * the caller.
 */
function callDeclared({ ref, spec, implementation }: Declared, args: object, signal: AbortSignal | undefined): unknown {
  const answer = answersOf(ref.id, spec.outcomes);
  return implementation(args, signal === undefined ? { answer } : { answer, signal });
}

/** The record of `answered`, the outcome the declared handler `ref` answered on the node of `call`, which its step took
 * as `result`, in a list of none or one: one of kind error when `result` is an Error (the handler or its builder threw,
 * or its answer was refused), none for {@link noOutcome}, which names no outcome, and otherwise one of the outcome. */
function stepRecords(ref: HandlerRef, call: HandlerCall, answered: Outcome, result: Result): OutcomeRecord[] {
  if (result.kind === ResultKind.Error) {
    return [errorRecord(ref, call, result.error)];
  }
  // noOutcome is typed apart from every outcome, so no implementation can return it; hence the cast.
  return (answered as unknown) === noOutcome ? [] : [recordOf(ref, call, answered)];
}

/** The record of the declared handler `ref` on the node of `call`, with its `kind`, `name`, `reason` and `data`, as a
 * send's result reports it. */
function recordOf(
  ref: HandlerRef,
  call: HandlerCall,
  { kind, name, reason, data }: Pick<OutcomeRecord, "kind" | "name" | "reason" | "data">,
): OutcomeRecord {
  return Object.freeze({ handler: ref.id, path: call.name, kind, name, reason, data });
}

/** The engine's record of the declared handler `ref` on the node of `call` that threw `error` (see OutcomeRecord). */
function errorRecord(ref: HandlerRef, call: HandlerCall, error: unknown): OutcomeRecord {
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

//#endregion

//#region Transition

/**
 * Starts the transitions the answers of `plan` declared (see StateResult.transition), one per declaring answer. Their
 * first step is one, which commits the temp face: temp at each declaring node and every other answer's next (see
 * {@link runTempStep}). Then, in pre-order, each transition without work ends at once, inside this call; and then each
 * other one's work starts (see {@link startWork}), on its end as planned from what committed last (see
 * {@link plannedEnd}), so a work's target holds the ends that ran inside this call.
 *
 * @returns A pending result whose done() resolves, once every transition ended, to the merge of their ends' outcomes;
 *   that merge itself when none has work, as every end then runs inside this call; or the failed path's result when a
 *   handler refused the temp step, which starts no transition.
 */
function startTransition(run: DispatchRun, plan: Plan): Result {
  const transitions = plan.reduction.declared.map((declared) => newTransition(run, declared));
  // done() reports the records of the temp step, then those of every end, in the order of the transitions:
  // run.outcomes is read once the ends resolved, when runTempStep below has written the temp step's records into it.
  const ends = Promise.all(transitions.map((t) => t.promise)).then((outcomes) =>
    mergeEnds(outcomes).withOutcomes([...run.outcomes, ...outcomes.flatMap((end) => end.outcomes)]),
  );
  const committed = runTempStep(run, plan, transitions, ends);
  if (committed instanceof Result) {
    return committed;
  }
  const endedInSend: Result[] = [];
  const working: Transition[] = [];
  for (const t of transitions) {
    if (plannedEnd(t).planned.length > 0) {
      working.push(t);
    } else {
      // No work: the end enters no asynchronous variant, or no transition handler of one runs. The end runs inside this
      // call; no handler got the signal, so a refused end has no signal to abort.
      endedInSend.push(endTransition(t, null).outcome);
    }
  }
  for (const t of working) {
    const { to, planned } = plannedEnd(t);
    startWork(t, to, planned);
  }
  // The send reports the records of the steps it ran: the temp step's, then those of the ends that ran inside it.
  const records = [...run.outcomes, ...endedInSend.flatMap((end) => end.outcomes)];
  return (working.length === 0 ? mergeEnds(endedInSend) : Verdict.pending(ends).withSignal(run.signal)).withOutcomes(
    records,
  );
}

/**
 * The end of `t` planned from what committed last, the step to next, which changes only its declaring node (see
 * {@link endFace}): its target, and its work, every transition handler of every asynchronous variant its enter calls
 * enter, nested states included: for each call, its variant's ones in the order it declares them. The end that commits
 * is prepared again when it runs (see {@link endTransition}), since another transition's end may commit first.
 */
function plannedEnd(t: Transition): { to: FlowSnapshot; planned: PlannedWork[] } {
  const { target, meta } = t.run;
  const now = prepareSnapshot(target, meta);
  const end = prepareStep(meta, now, endFace(now, t.declared, t.declared.next));
  const { signal } = t.controller;
  const planned = end.enter.flatMap((call): PlannedWork[] =>
    declaredFor(meta, call.instance[VARIANT], "transition", call.name).map((declared) => ({
      call,
      ref: declared.ref,
      invoke: () => callDeclared(declared, argsOf(declared.spec, call.instance, call, end.to), signal),
    })),
  );
  return { to: end.to, planned };
}

/**
 * The outcome of a dispatch whose transitions ended in `outcomes`: their merge (see Result.merge, which carries no
 * records). A single end's own Result comes back unchanged, so done() and the tap see the same object.
 */
function mergeEnds(outcomes: readonly Result[]): Result {
  return outcomes.reduce((merged, outcome) => merged.merge(outcome));
}

/** A transition of `declared`, in `run`, before anything of it ran. */
function newTransition(run: DispatchRun, declared: DeclaredAnswer): Transition {
  const { promise, resolve } = deferred<Result>();
  const startTime = Date.now();
  return {
    run,
    declared,
    controller: new AbortController(),
    timer: undefined,
    expire: () => {},
    works: [],
    settled: Promise.resolve(),
    dropped: false,
    startTime,
    promise,
    resolve: (outcome) => resolve(outcome.withTimestamps(startTime, Date.now())),
  };
}

/**
 * Runs the temp step of the dispatch of `transitions`, a full step with the dispatch's other answers, written to the
 * dispatch's entry, marked temp; one that changes nothing makes no call and commits nothing new, as any step. The
 * transitions are pending from the commit on (see {@link runStep}). The entry is finished before the work is planned,
 * so it records the pending result, `ends`, even when a transition turns out to have no work and its end, in an entry
 * of its own, runs inside the send. A refused temp step follows ok's rules: the failed path runs (see
 * {@link failPath}) and no transition starts, so no next commits: the failed step takes over each next's face as
 * planned with what the temp step carried.
 *
 * @returns What the step committed; or, when a handler refused it, the failed path's result.
 */
function runTempStep(
  run: DispatchRun,
  plan: Plan,
  transitions: readonly Transition[],
  ends: Promise<Result>,
): FlowSnapshot | Result {
  run.collector.setTransition("temp");
  let outcome: Result = Verdict.pending(ends);
  try {
    const stepped = runStep(run, plan.first, { starting: transitions });
    if (stepped.committed === null) {
      const nexts = transitions.map(({ declared }) => endFace(plan.first.to, declared, declared.next));
      outcome = failPath(run, plan, { ...stepped, planned: [...stepped.planned, ...nexts] });
      return outcome;
    }
    return stepped.committed;
  } catch (err) {
    // A string form that throws while the step's changes are logged stops it before its commit, so before the
    // transitions are pending: none starts, and the throw goes on to the caller.
    outcome = Verdict.error(err);
    throw err;
  } finally {
    finish(run, prepareSnapshot(run.target, run.meta), outcome);
  }
}

/**
 * `x`, an answer of `declared`'s reducer (its next, or a failed), as the end puts it at the declaring node of `from`
 * (see {@link adopt}): the reducer built `x` beside temp, from the same instance, and temp stands in `from` as it
 * committed, with the answers below it and the outcomes with data folded into them, and the ends of the transitions
 * below it that ended since.
 */
function adoptAt(from: FlowSnapshot, declared: DeclaredAnswer, x: StateInstance): StateInstance {
  // `from` holds the declaring node: it committed it, or it is an abort's failed face that holds the transitional
  // node at or below it (see failPath).
  const cur = instanceAt(from, declared.node.path) as StateInstance;
  return adopt(x, declared.transition.temp, cur);
}

/** `from` with `x` at the declaring node, adopted (see {@link adoptAt}): an end changes only that node. */
function endFace(from: FlowSnapshot, declared: DeclaredAnswer, x: StateInstance): FlowSnapshot {
  return replaceAt(from, declared.node.path, adoptAt(from, declared, x));
}

/**
 * Starts the work of `t`: each planned transition handler, called on `endTo`, the end's target as planned when the work
 * starts (see {@link plannedEnd}), before any fold, with the arguments its builder makes there (see argsOf) and the
 * transition's signal, all at once. Their synchronous parts run inside the step guard, so none dispatches to or
 * disposes its own target. Each work's result goes to {@link onWorkSettled} as it settles, unless the timer ends the
 * transition first (see {@link onTimeout}). The signal aborts at every end that commits none of the work's results, and
 * only there: as it aborts, the DisposableBoxes of `endTo` and of the results settled by then are disposed, unless the
 * committed states hold them or the failed end after a refused end step disposed them already (see
 * {@link runFailedStep}), and onWorkSettled disposes those of a result that settles later.
 */
function startWork(t: Transition, endTo: FlowSnapshot, planned: readonly PlannedWork[]): void {
  const { target, meta } = t.run;
  const { timeoutMs } = t.declared.transition;
  const signal = t.controller.signal;

  signal.addEventListener("abort", () =>
    disposeCarried(meta, [endTo], workResults(t.works), prepareSnapshot(target, meta)),
  );

  t.expire = () => onTimeout(t);
  t.timer = meta.timers.setTimeout(() => t.expire(), timeoutMs);
  const settled: Array<Promise<Result>> = [];
  meta.inStep = true;
  try {
    for (const plannedWork of planned) {
      const work: WorkCall = { ...plannedWork, result: null, answered: null };
      t.works.push(work);
      const name = work.ref.id;
      // The promised outcome becomes the HandlerResult the end takes, as in a step (see runMoment).
      const result = transitionResult(
        work.invoke,
        (answered) => {
          work.answered = checkedOutcome(answered, name);
          return HandlerResult.of(work.answered);
        },
        name,
      );
      settled.push(
        result.then((r) => {
          work.result = r;
          onWorkSettled(t, work, r);
          return r;
        }),
      );
    }
  } finally {
    meta.inStep = false;
  }
  t.settled = Promise.all(settled);
}

/**
 * Takes `result`, what `work` of `t` settled to. While `t` is pending, the first Rejected or Error ends it at once in
 * its failed, whatever its other works give; once every work of it has settled OK or Ignored, its end reaches next
 * (see {@link endTransition}). The other transitions of its dispatch go on, each to its own end. When the work's
 * result will not commit (a work refused, or the end step did not commit: refused, a fold or another state's answer
 * failed, or a string form threw while it was logged), failed commits, the queue drains once no transition is pending,
 * and then the work's signal aborts as failed, as on a timeout.
 * A result that settles once the signal aborted never commits, so its DisposableBoxes are disposed (see startWork).
 * A result after `t` ended (the timeout, a failure, disposeFlow) is dropped; one while an accepted abort waits is
 * left for the abort's entry; one after that entry is reported on the console, since no entry will show it.
 */
function onWorkSettled(t: Transition, work: WorkCall, result: Result): void {
  const { target, meta } = t.run;
  taps.size > 0 && tellTaps(meta, (tap) => tap.handled(target, "transition", work.call, result));

  // Settled once the work's signal aborted, the result never commits.
  if (t.controller.signal.aborted) {
    disposeCarried(meta, [], workResults([work]), prepareSnapshot(target, meta));
  }

  if (t.dropped) {
    console.error(
      `[SF/${meta.name}] transition handler ${work.ref.id} on ${work.call.name}: dropped after abort: ${String(result)}`,
    );
    return;
  }
  if (!meta.pending.includes(t) || meta.aborting?.transitions.includes(t)) {
    return;
  }
  if (result.in(ResultKind.Rejected, ResultKind.Error)) {
    meta.timers.clearTimeout(t.timer);
    // A tagged copy, so the refusal names its handler and its node; the handler's own result may be a shared constant.
    const failure = result.copy().withHandlerName(work.ref.id).withStateUpdating(`transition ${work.call.name}`);
    const reason = transitionFailed(failure);
    endTransition(t, failure, reason);
    drainQueue(target, meta);
    t.controller.abort(reason);
    return;
  }
  if (t.works.every((other) => other.result !== null)) {
    meta.timers.clearTimeout(t.timer);
    const { refused } = endTransition(t, null);
    drainQueue(target, meta);
    if (refused !== null) {
      t.controller.abort(transitionFailed(refused.refusal));
    }
  }
}

/** The reason the work's signal aborts with when `refusal` keeps the work's result from committing. */
function transitionFailed(refusal: Result): TransitionAborted {
  return new TransitionAborted(
    "failed",
    "SF034",
    `failed: ${refusal.message ?? refusal.error?.message ?? String(refusal)}`,
  );
}

/**
 * Ends `t` when its work outlasts its timeout: the node goes to its failed with an Error whose error is a
 * TransitionAborted of kind timeout, the queue drains once no transition is pending, and then the work's signal aborts
 * with that same reason, so its listeners find the failed end committed. Every other end clears the timer, and an
 * accepted abort takes it over for its wait (see {@link abortTransition}), so this runs only while `t` is pending and
 * not aborting.
 */
function onTimeout(t: Transition): void {
  const { declared } = t;
  const reason = new TransitionAborted(
    "timeout",
    "SF035",
    `${pathName(declared.node.path)} did not reach ${String(declared.next[VARIANT])} within ${declared.transition.timeoutMs} ms`,
  );
  endTransition(t, Verdict.error(reason), reason);
  drainQueue(t.run.target, t.run.meta);
  t.controller.abort(reason);
}

/**
 * Ends `t` in an entry of its own, marked final or failed, whose handler results begin with its work's: each work's
 * result, or "unsettled at failure" for one still unsettled when `failure` ends the transition before its whole work
 * settled: another work's refusal, or the timeout ("unsettled at timeout"). `reason`, given only with `failure`, is the
 * TransitionAborted the work's signal aborts with after this end, of kind failed or timeout. The records of the end's
 * result begin with those of the declared transition handlers (see {@link workRecords}): with no `reason`, as when the
 * end step is refused, each one's own outcome. `t` is pending no more from here on. The end is prepared now, from the
 * snapshot committed last: another transition of the dispatch may have ended since `t` started. Without a failure the
 * end reaches next (see {@link reachNext}); a failure, or a refusal on the way to next, takes the node to its failed
 * (see {@link failEnd}), whose FAILURE data takes the timeout as its kind. Resolves `t` with the outcome. After an
 * asynchronous end no caller is on the stack, so it never throws: a throw from the failed end's step (a string form
 * that throws while its changes are logged) becomes the outcome, and the waiters are released either way. That throw
 * stopped the failed end's commit, and nothing else is left to commit, so the declaring node keeps temp, as the temp
 * step committed it, even when its variant is transitional.
 *
 * @returns The outcome; and what kept next from committing, null when next committed or a failure ended the
 *   transition.
 */
function endTransition(
  t: Transition,
  failure: Result | null,
  reason: TransitionAborted | null = null,
): { outcome: Result; refused: Refused | null } {
  const cause = reason?.kind === "timeout" ? "timeout" : null;
  const run = {
    // Keeps the send's backgroundRuns: the runs this end starts join the send's done() (see awaitBackgroundRuns).
    ...t.run,
    collector: new ResultCollector(t.run.meta.name, t.run.signal),
    works: t.works,
    committed: undefined,
    outcomes: workRecords(t.works, reason),
  };
  const { target, meta } = run;
  meta.pending.splice(meta.pending.indexOf(t), 1);
  run.collector.setTransition("final");
  for (const work of t.works) {
    run.collector.logHandler(
      work.call.name,
      "transition",
      work.ref.id,
      work.result ?? `unsettled at ${cause ?? "failure"}`,
    );
  }
  let outcome: Result;
  let refused: Refused | null = null;
  try {
    const from = prepareSnapshot(target, meta);
    if (failure !== null) {
      // No end step ran, so the failed end takes nothing over: the work's signal aborts on that (see startWork).
      outcome = failEnd(run, t, from, { refusal: failure, outcomesWithData: [], planned: [] }, cause);
    } else {
      refused = reachNext(run, t, prepareStep(meta, from, endFace(from, t.declared, t.declared.next)));
      outcome = refused === null ? Verdict.ok() : failEnd(run, t, from, refused, null);
    }
  } catch (err) {
    outcome = Verdict.error(err);
  }
  if (t.works.length > 0) {
    // A work settles after the send that started it returned.
    run.collector.markAsync(t.startTime);
  }
  const result = finish(run, prepareSnapshot(target, meta), outcome);
  t.resolve(result);
  return { outcome: result, refused };
}

/**
 * Reaches next once the work of `t` succeeded, in `run`'s entry: the outcomes with data the work answered fold into the
 * target of `end`, the step to next, in the order of the calls that returned them, the other states take them (see
 * {@link answerOutcomes}), and the end step commits what that gives, so its handlers see the fold and the answers. The
 * commit delegates the work's results carry run first when it commits, in the order of the works. Returns null when
 * next committed; otherwise what kept it from committing: the fold's or an answer's failure, a DisposableBox rule the
 * end's target breaks, the end step's refusal, or a throw from the end step as an Error. Only the refused end step
 * hands over what it carried, the work's results and next's face as planned among it, to the failed end (see
 * {@link runFailedStep}): after a failed fold or answer, or a broken box rule, those are disposed as the work's signal
 * aborts (see {@link startWork}), and an end step that threw disposed what it carried already.
 */
function reachNext(run: DispatchRun, t: Transition, end: Step): Refused | null {
  const outcomesWithData = workResults(t.works);
  const answered = answerOutcomes(run.meta, end.from, fold(end.to, outcomesWithData, false), false, []);

  // The end puts next on the temp as it committed, which the plan saw only as planned: what the temp step folded or
  // answered may leave next holding a box the temp's commit disposed, or one box twice, also when nothing folds here.
  const failure =
    answered.failure ??
    (madeDisposableBoxes === 0 ? null : findFaceBoxError(answered.snapshot, "at the end of the transition"));
  if (failure !== null) {
    return { refusal: failure, outcomesWithData: [], planned: [] };
  }
  // A fold changes no variant and no nested state, so this step makes the calls `end` prepared, on the folded
  // instances, and those of the nodes the other states' answers change.
  const step = prepareStep(run.meta, end.from, answered.snapshot);

  // Every work settled OK or Ignored, so its result is the HandlerResult its handler returned (see transitionResult).
  const delegates = t.works.flatMap(({ call, ref, result }) =>
    (result as HandlerResult).delegates.map((delegate) => ({ call, name: ref.id, delegate })),
  );
  try {
    const stepped = runStep(run, step, { delegates, outcomesWithData, planned: [end.to] });
    return stepped.committed === null ? stepped : null;
  } catch (err) {
    // A string form that throws while the end step's changes are logged stops it before its commit, after its
    // handlers ran: next did not commit, as when a handler refuses.
    return { refusal: Verdict.error(err), outcomesWithData: [], planned: [] };
  }
}

/**
 * The records of the transition handlers among `works`, in their order, as their transition ends with `reason`, the
 * TransitionAborted their signal aborts with, null when it does not abort. A handler that answered gives its own
 * outcome, as an enter handler does in a refused step, so a refusal by another handler leaves it so; one that has not
 * answered gives a record of kind error carrying `reason`. A timeout or an abort ends the transition whatever its
 * handlers answered, so then every one gives that record.
 */
function workRecords(works: readonly WorkCall[], reason: TransitionAborted | null): OutcomeRecord[] {
  const endsWhateverAnswered = reason !== null && reason.kind !== "failed";
  return works.flatMap(({ call, ref, result, answered }) =>
    stepRecords(
      ref,
      call,
      answered as Outcome,
      result === null || endsWhateverAnswered ? Verdict.error(reason) : result,
    ),
  );
}

/** The outcomes with data among the results `works` settled to, in their order, each with its work's call. */
function workResults(works: readonly WorkCall[]): OutcomeWithData[] {
  return works.flatMap(({ call, result }) =>
    result instanceof HandlerResult && result.named !== null
      ? [{ call, name: result.named.name, data: result.named.data }]
      : [],
  );
}

/**
 * The failed end of `t`, written to `run`'s entry, marked failed: the declaring node goes from `from`, what committed
 * last, to the failed its reducer declared, so a transitional temp never stays. The other answers of its dispatch
 * committed in the temp step and keep their next. The failed end is a failed step from what committed, after
 * `refused`, with `cause` timeout when the timeout ended the transition (see {@link runFailedStep}).
 */
function failEnd(
  run: DispatchRun,
  t: Transition,
  from: FlowSnapshot,
  refused: Refused,
  cause: "timeout" | null,
): Result {
  run.collector.setTransition("failed");
  const { declared } = t;
  return runFailedStep(run, prepareStep(run.meta, from, endFace(from, declared, declared.failed)), refused, cause);
}

//#endregion

//#region Abort

/**
 * Aborts the pending transitions with `signal` (see {@link DispatchOptions}): every reducer the signal reaches runs on
 * the committed snapshot, which holds each pending transition's temp, and the abort is for the transitions its answers
 * answer for (see {@link answeredBy}). It is refused when the reducers refuse or change nothing, when they answer for
 * no pending transition, when they break a rule of the plan (see {@link prepareDispatch}), and when another abort is in
 * progress; every transition then continues. Accepted, the signal of each aborted transition's work aborts with a
 * TransitionAborted of kind aborted, "aborted by <signal>", and the abort waits for each one's work to settle, no
 * longer than what is left of its timeout and not past a disposeFlow, then runs its own dispatch (see
 * {@link completeAbort}). The transitions it leaves pending go on meanwhile and end on their own.
 */
function abortTransition(
  target: object,
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): Result {
  const run = newRun(target, meta, signal, options, [], lockId);
  const committed = prepareSnapshot(target, meta);
  const name = signal[Symbol.toStringTag];
  if (meta.aborting !== null) {
    return finish(
      run,
      committed,
      Verdict.rejected("SF036", `an abort of ${pathsOf(meta.aborting.transitions)} is already in progress`),
    );
  }
  const reduction = reduce(meta.states, committed, signal, meta.reducers, meta.byValue);
  const aborted = reduction instanceof Result ? [] : answeredBy(reduction, meta.pending);
  const plan = prepareDispatch(meta, committed, reduction, aborted);
  if (plan instanceof Result) {
    let refusal: Result;
    if (plan.kind === ResultKind.Ignored) {
      refusal = Verdict.rejected("SF037", `${name} changes nothing; the transition continues`);
    } else if (plan.kind === ResultKind.Rejected) {
      // A refusal may carry no message (`StateResult.rejected("")`); the signal's name then says what was refused.
      refusal = Verdict.rejected("SF038", `${plan.message ?? `${name} was rejected`}; the transition continues`);
    } else {
      // An Error result always carries an Error: every way to build one goes through toError (result.ts). Its
      // message may be empty (`throw new Error()`), as a refusal's may.
      const error = plan.error as Error;
      refusal = Verdict.error(
        new StateFlowError("SF039", `${error.message || `${name} failed`}; the transition continues`, error),
      );
    }
    return finish(run, committed, refusal);
  }
  if (aborted.length === 0) {
    return finish(
      run,
      committed,
      Verdict.rejected("SF098", `${name} answers for none of the pending transitions; they continue`),
    );
  }
  if (plan.reduction.declared.length === 0 && plan.first.changes.length === 0) {
    return finish(run, committed, Verdict.rejected("SF037", `${name} changes nothing; the transition continues`));
  }

  run.aborted = aborted;
  run.collector.setAborted(aborted.map((t) => pathName(t.declared.node.path)));
  meta.aborting = { transitions: aborted, answers: plan.reduction.answers };
  // Each waits for its own work, no longer than what is left of its own timeout: only its timer knows that on the
  // flow's timers, so from here it ends this wait at the deadline instead of the transition. Every timer is swapped
  // before the first abort() runs a work's listeners, so a timer that fires in one of them ends a wait, not a
  // transition.
  const waits = aborted.map((t) => {
    const deadline = new Promise<void>((resolve) => {
      t.expire = resolve;
    });
    // `t.promise` resolves during the wait only through disposeFlow (the work's result is dropped while aborting),
    // and then the work no longer matters.
    return Promise.race([t.settled, deadline, t.promise]).then(() => {
      // When the work won, the timer would otherwise keep the event loop or a simulated clock busy until the deadline.
      meta.timers.clearTimeout(t.timer);
    });
  });
  // abort() runs the work's abort listeners inside the call. A send they make queues behind the abort, a second
  // abort meets `aborting`, and a disposeFlow ends the transitions with no step.
  const reason = new TransitionAborted("aborted", "SF040", `aborted by ${name}`);
  for (const t of aborted) {
    t.controller.abort(reason);
  }

  const outcome = Promise.all(waits).then(() => completeAbort(aborted, plan, run, reason));
  return Verdict.pending(outcome).withSignal(signal);
}

/**
 * The transitions of `pending` that `reduction`, an abort's, answered for. An answer answers for the transition of the
 * deepest pending node at or above it, so an answer inside a temp answers for that temp's transition and not for that
 * of a pending node above it. It also answers for each pending node it replaces or removes (see {@link replaces}),
 * whose transition could not end at a node that is gone.
 */
function answeredBy(reduction: Reduction, pending: readonly Transition[]): Transition[] {
  const owners = reduction.answers.map(({ node }) => deepestAt(node.path, pending));
  return pending.filter(
    (t) => owners.includes(t) || reduction.answers.some((answer) => replaces(answer, t.declared.node.path)),
  );
}

/** The transition of the deepest node of `pending` at or above the node at `path`; undefined when none is. */
function deepestAt(path: Path, pending: readonly Transition[]): Transition | undefined {
  const above = pending.filter((t) => within(path, t.declared.node.path));
  // The nodes at or above one node lie on one line from its top-level state, so the deepest is below all the others.
  return above.find((t) => above.every((other) => within(t.declared.node.path, other.declared.node.path)));
}

/** The paths of the declaring nodes of `transitions`, as the log names them, joined for a message. */
function pathsOf(transitions: readonly Transition[]): string {
  return transitions.map((t) => pathName(t.declared.node.path)).join(", ");
}

/**
 * Completes an accepted abort once the work of each transition it aborts settled or its deadline passed: each of
 * `aborted` ends Rejected "aborted by <signal>", its declared handlers' records carrying `reason`, the
 * TransitionAborted its work's signal aborted with (see {@link workRecords}), the abort's entry lists every work of
 * theirs as dropped, with what it settled to or as unsettled, and the abort's own dispatch runs its plan: a step, or
 * new transitions its reducers declared, which join those pending. The plan's answers stay as its reducers gave them
 * when the abort was accepted, and its step is prepared now, from the snapshot committed last (see
 * {@link adoptReduction}): a transition the abort left pending may have ended during the wait. When disposeFlow ran
 * during the wait, no step runs.
 *
 * @returns The abort's result: its step's, or the merged ends of the transitions it declared.
 */
function completeAbort(
  aborted: readonly Transition[],
  plan: Plan,
  run: DispatchRun,
  reason: TransitionAborted,
): Result | Promise<Result> {
  const { target, meta, signal } = run;
  meta.aborting = null;
  if (meta.disposed) {
    // disposeFlow ran during the wait: the target is torn down, so no step runs.
    return finish(
      run,
      plan.C,
      Verdict.error(new StateFlowError("SF041", `flow disposed during the abort of ${pathsOf(aborted)}`)),
    );
  }
  for (const t of aborted) {
    meta.pending.splice(meta.pending.indexOf(t), 1);
    t.resolve(
      Verdict.rejected("SF040", `aborted by ${signal[Symbol.toStringTag]}`)
        .withSignal(t.run.signal)
        .withOutcomes(workRecords(t.works, reason)),
    );
    for (const work of t.works) {
      run.collector.logHandler(
        work.call.name,
        "transition",
        work.ref.id,
        `dropped after abort: ${work.result ?? "unsettled"}`,
      );
    }
    t.dropped = true;
  }
  run.works = aborted.flatMap((t) => t.works);
  const C = prepareSnapshot(target, meta);
  const reduction = adoptReduction(plan.reduction, C);
  const now: Plan = {
    C,
    reduction,
    first: {
      ...prepareStep(
        meta,
        C,
        face(C, reduction.decided, (answer) => answer.transition?.temp ?? answer.next),
      ),
      call: askedCalls(reduction),
    },
  };
  let outcome: Result | Promise<Result>;
  try {
    const result = reduction.declared.length > 0 ? startTransition(run, now) : runOk(run, now);
    // As for any send, the abort's done() waits for the background runs its own steps started.
    outcome = awaitBackgroundRuns(result, run.backgroundRuns).done();
  } catch (err) {
    // The step threw before its commit (a string form that throws while its changes are logged); no caller is on
    // the stack to take it.
    outcome = Verdict.error(err).withSignal(signal);
  }
  // Does nothing while a transition is pending, one the abort's reducers declared or one it left pending; the last
  // end drains.
  drainQueue(target, meta);
  return outcome;
}

/**
 * `reduction`, an accepted abort's, with each answer put on `C`, what committed during the abort's wait, as an end is
 * put on what committed last (see {@link adoptAt}): its node's instance in `C` becomes its instance before, and its
 * next, temp and failed take what they share with the instance the reducer ran on from that one (see {@link adopt}).
 * No reducer runs again, and the checks made when the abort was accepted still hold: what commits during the wait is
 * the ends of the transitions the abort left pending, each of which changes only its own node, which these answers
 * keep (or they would have answered for it, see answeredBy), and the other states' answers in those ends, which may
 * not decide a node these answers decide (see answerOutcome). So each answer's node stands as the reducer saw it, or
 * holds an end below it, which the answer then keeps.
 */
function adoptReduction(reduction: Reduction, C: FlowSnapshot): Reduction {
  const answers: Answer[] = [];
  const put = (was: Decided): Decided => {
    const node: Decided = { path: was.path, answer: null, below: [] };
    const answer = was.answer;
    if (answer !== null) {
      const before = instanceAt(C, was.path) as StateInstance;
      const onC = (x: StateInstance) => adopt(x, answer.before, before);
      node.answer = {
        ...answer,
        node,
        before,
        next: onC(answer.next),
        failed: answer.failed === undefined ? undefined : onC(answer.failed),
        transition: answer.transition === null ? null : { ...answer.transition, temp: onC(answer.transition.temp) },
      };
      answers.push(node.answer);
    }
    node.below = was.below.map(({ position, decided }) => ({ position, decided: put(decided) }));
    return node;
  };
  const decided = new Map([...reduction.decided].map(([state, was]) => [state, put(was)]));
  return {
    decided,
    answers,
    declared: answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null),
  };
}

//#endregion

//#region Background runs

/**
 * Ends the background run of each node that `done`, a committed step, left in the variant that declares the handler
 * (see endBackgroundRun). A node given another instance of the same variant keeps its run going, unless its arguments
 * changed (see restartChangedBackgroundRuns).
 */
function endLeftBackgroundRuns(meta: StateFlowMeta, done: Step): void {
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
function restartChangedBackgroundRuns(run: DispatchRun, done: Step): void {
  const { meta } = run;
  for (const call of done.update) {
    const variant = call.instance[VARIANT];
    const specs = variant[HANDLERS] as HandlerSpecs;
    // Every declared handler, not declaredFor's list: that leaves out one with nothing set, whose run must end too.
    for (const [name, ref] of Object.entries(variant.handlers as Readonly<Record<string, HandlerRef>>)) {
      const running = meta.backgroundRuns.get(backgroundRunKey(call, ref));
      const spec = specs[name];
      if (
        running !== undefined &&
        argsChanged(spec, call, done.from, () => argsOf(spec, call.instance, call, done.to))
      ) {
        const reason = `the arguments of ${call.name}'s background handler ${ref.id} changed; the handler starts again`;
        endBackgroundRun(meta, running, new TransitionAborted("dropped", "SF101", reason));
        const again = declaredFor(meta, variant, "background", call.name).find((declared) => declared.ref === ref);
        if (again !== undefined) {
          startBackgroundRun(run, done.to, call, again);
        }
      }
    }
  }
}

/**
 * Whether the builder `spec` makes other arguments for the node of `call`, an update call of the step that started
 * from `from`, from its instance in `from`, on `from`, than `after` builds from the new instance: when the two differ
 * in a key one of them lacks, or in a key's value by Object.is (see sameArgs). `after` runs inside the check, so a
 * throw from either side cannot show they are the same and counts as a change: the handler then runs, or starts, on
 * the new instance, where a throw is its Error.
 */
function argsChanged(spec: HandlerSpec, call: HandlerCall, from: FlowSnapshot, after: () => object): boolean {
  try {
    // An update call's node holds an instance of the same variant on the snapshot the step started from (see runStep).
    return !sameArgs(argsOf(spec, instanceAt(from, call.path) as StateInstance, call, from), after());
  } catch {
    return true;
  }
}

/**
 * Starts each background run with an implementation that the variant of each node `done`, a committed step, entered
 * declares. Only a committed step gets here, so nothing starts for a refused step, nor for an initial or a start
 * instance, which no step entered.
 */
function startEnteredBackgroundRuns(run: DispatchRun, done: Step): void {
  for (const call of done.enter) {
    for (const declared of declaredFor(run.meta, call.instance[VARIANT], "background", call.name)) {
      startBackgroundRun(run, done.to, call, declared);
    }
  }
}

/**
 * Starts the background run `declared` on the node of `call`, an enter or update call of a step that committed
 * `snapshot`: its implementation gets the arguments its builder makes from the node's committed instance, with the
 * run's signal (see argsOf). Its answer goes to onBackgroundRunAnswered; a throw from either, a rejection, or an answer
 * that no answer factory made (SF053) to onBackgroundRunFailed. The first timedOut declared among its outcomes sets its
 * timer on the flow's timers once the implementation returned (see onBackgroundRunTimedOut).
 */
function startBackgroundRun(run: DispatchRun, snapshot: FlowSnapshot, call: HandlerCall, declared: Declared): void {
  const { target, meta } = run;
  const { ref } = declared;
  const backgroundRun: BackgroundRun = {
    ref,
    call,
    controller: new AbortController(),
    timer: undefined,
    lockId: run.lockId,
    fold: deferred<Folded>(),
  };
  meta.backgroundRuns.set(backgroundRunKey(call, ref), backgroundRun);
  run.backgroundRuns.push(backgroundRun);
  let answered: Promise<Outcome>;
  try {
    // A background handler may answer at once (see Implementation); its answer is a step of its own either way.
    const args = argsOf(declared.spec, call.instance, call, snapshot);
    answered = Promise.resolve(callDeclared(declared, args, backgroundRun.controller.signal)).then((value) =>
      checkedOutcome(value, ref.id),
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
  outcome: Outcome,
): void {
  if (backgroundRun.controller.signal.aborted) {
    disposeAnswer(target, meta, backgroundRun, outcome);
    return;
  }
  meta.timers.clearTimeout(backgroundRun.timer);
  // noOutcome is typed apart from every outcome, so no implementation can return it; hence the cast.
  if ((outcome as unknown) === noOutcome) {
    meta.backgroundRuns.delete(backgroundRunKey(backgroundRun.call, backgroundRun.ref));
    backgroundRun.fold.resolve({ records: [], result: null });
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
    // A string form that throws while the step's changes are logged throws out of its dispatch (see runOk).
    .catch((error: unknown) => Verdict.error(error).withSignal(message))
    .then((result) => {
      disposeAnswer(target, meta, backgroundRun, outcome);
      // A deferred resolves once: when the run ended meanwhile, done() keeps the dropped record endBackgroundRun
      // gave it.
      backgroundRun.fold.resolve({ records: [recordOf(backgroundRun.ref, backgroundRun.call, outcome)], result });
    });
}

/**
 * Dispatches `message`, the answer of `backgroundRun`, and resolves to the result of its step, or to
 * the end of the transition that step declared:
 * - while the lock whose send started the run is held, as a send of that lock, and while no lock is held, as a bare
 *   dispatch: at once, or behind a pending transition as such a send waits, so it commits before that lock's release.
 *   A release hands the lock straight to the next waiter (see lock), so while no lock is held none is waited for;
 * - while another lock is held, as the send of a lock of its own, taken behind the holder and the callers queued
 *   before it.
 * Being async, it rejects with what the dispatch throws.
 */
async function foldAnswer(
  target: object,
  meta: StateFlowMeta,
  backgroundRun: BackgroundRun,
  message: AnswerMessage,
): Promise<Result> {
  const holder = meta.lockHolder;
  if (holder === null || holder === backgroundRun.lockId) {
    const result =
      meta.pending.length === 0
        ? dispatchNow(target, meta, message, {}, holder)
        : queueBehindTransition(meta, message, {}, holder);
    return result.done();
  }
  const send = await lock(target);
  try {
    return await send(message).done();
  } finally {
    await send[Symbol.asyncDispose]();
  }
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
  backgroundRun.fold.resolve({ records: [errorRecord(backgroundRun.ref, backgroundRun.call, error)], result: null });
}

/**
 * Ends `backgroundRun` unanswered, with `reason`: the done() of the send that started it gets a record
 * of kind dropped, an answer after this is dropped, and the run's signal aborts last, so its listeners find the run
 * ended.
 */
function endBackgroundRun(meta: StateFlowMeta, backgroundRun: BackgroundRun, reason: TransitionAborted): void {
  meta.timers.clearTimeout(backgroundRun.timer);
  meta.backgroundRuns.delete(backgroundRunKey(backgroundRun.call, backgroundRun.ref));
  const dropped = recordOf(backgroundRun.ref, backgroundRun.call, {
    kind: "dropped",
    name: "dropped",
    reason: reason.message,
    data: undefined,
  });
  backgroundRun.fold.resolve({ records: [dropped], result: null });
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
 * for each of them to fold or end, and resolves to the merge of its own outcome with the result of each fold, carrying
 * the records of what it waited for, then for each run its record and those of its fold's step (see Result.done);
 * `result` itself when it started none and no end of its transitions is still to come. `started` is read once those
 * ends ran, since an end that commits after the send returned adds the runs it starts to it (see
 * DispatchRun.backgroundRuns).
 */
function awaitBackgroundRuns(result: Result, started: readonly BackgroundRun[]): Result {
  if (started.length === 0 && result.kind !== ResultKind.InTransition) {
    return result;
  }
  const final = result.done().then(async (outcome) => {
    const folded = await Promise.all(started.map((backgroundRun) => backgroundRun.fold.promise));
    // A merge makes a copy: with nothing to merge, done() gives the end's own Result, the one FlowTap.ended was told.
    return folded.length === 0
      ? outcome
      : mergeResults([outcome, ...folded.flatMap((each) => (each.result === null ? [] : [each.result]))]).withOutcomes([
          ...outcome.outcomes,
          ...folded.flatMap((each) => [...each.records, ...(each.result?.outcomes ?? [])]),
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

//#endregion

/** Queues a send of the lock `lockId` behind the pending transitions; it is reduced after the last end, in order. */
function queueBehindTransition(
  meta: StateFlowMeta,
  signal: Signal,
  options: DispatchOptions,
  lockId: symbol | null,
): Result {
  const { promise, resolve } = deferred<Result>();
  meta.queue.push({ signal, options, lockId, settle: resolve });
  return Verdict.pending(promise).withSignal(signal);
}

/**
 * Reduces the queued sends in order, once no transition is pending, until the queue is empty or one of them leaves
 * transitions pending, whose last end drains the rest. Runs with no caller on the stack, so a send whose dispatch
 * throws settles with the Error and the loop goes on.
 */
function drainQueue(target: object, meta: StateFlowMeta): void {
  while (meta.pending.length === 0) {
    const queued = meta.queue.shift();
    if (queued == null) {
      return;
    }
    try {
      // done() is the result itself, or the end of a transition the send declared, and the folds of the background runs
      // its steps started.
      queued.settle(dispatchNow(target, meta, queued.signal, queued.options, queued.lockId).done());
    } catch (err) {
      queued.settle(Verdict.error(err).withSignal(queued.signal));
    }
  }
}

/**
 * Finishes `collector`'s entry with `result` and delivers it: buffered under a labeled lock (its dispose
 * flushes the group), otherwise after the finish resolves. A muted dispatch writes none.
 */
function finishEntry(
  meta: StateFlowMeta,
  collector: ResultCollector,
  snapshot: FlowSnapshot,
  result: Result,
  mute: boolean,
): void {
  if (mute) {
    return;
  }
  const finished = collector.finish(snapshot, result);
  const group = meta.logGroup;
  if (group != null) {
    group.pending.push(finished);
  } else {
    finished
      .then((entry) => {
        withGlobalLogHandlers(meta.logHandlers).forEach((handler) => {
          handler(entry);
        });
      })
      .catch(() => {});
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

/**
 * Tells the declared events of what committed since the last delivery point (see `.events()` of the state builder):
 * compares `meta.toldStates`, the states at that point, with the committed ones, and for each state, in the flow's
 * order, tells the events of every node that differs, in pre-order (see tellNode), or, for a top-level state that did
 * not change, its own events on its instance; nothing when nothing changed. The committed states then become
 * `meta.toldStates`. Returns what it decided, for the delivery point's log entry.
 */
function tellEvents(target: object, meta: StateFlowMeta): StateFlowLogEntry["events"] {
  const before = meta.toldStates;
  const after = prepareSnapshot(target, meta);
  // Only the step's node diff is read: nothing runs.
  const { changes } = prepareStep(meta, before, after);
  if (changes.length === 0) {
    return [];
  }
  meta.toldStates = after;
  const read = (name: string) => ({ before: before[name], after: after[name] });
  const decided: StateFlowLogEntry["events"] = [];
  for (const def of meta.states) {
    const state = getName(def);
    const tree = changes.filter((change) => change.path.state === state);
    // A top-level state that did not change runs its events all the same, its instance as both sides, since one may
    // read the states that did.
    const nodes =
      tree.length > 0 ? tree : [{ path: topLevel(state), stateName: state, old: after[state], next: after[state] }];
    for (const node of nodes) {
      decided.push(...tellNode(meta, node, read));
    }
  }
  return decided;
}

/**
 * Tells the events of `node`'s definition, in declaration order, built from its instance before and after; a position
 * holds instances of the one definition `.holds()` names there. Each payload goes to the event's listeners (see
 * deliverEvent). Returns each event that gave one, and each whose builder threw, with the throw, which also goes to
 * console.error: a builder cannot break what committed.
 */
function tellNode(
  meta: StateFlowMeta,
  { path, stateName, old, next }: StateChange,
  read: EventContext["read"],
): StateFlowLogEntry["events"] {
  const last = path.positions[path.positions.length - 1];
  const ctx: EventContext = Object.freeze({ key: last === undefined ? undefined : positionKey(last), read });
  const decided: StateFlowLogEntry["events"] = [];
  // A change has an instance on at least one side.
  const def = ((next ?? old) as StateInstance)[VARIANT][DEF] as AnyDefinition;
  for (const [name, build] of Object.entries(def[EVENTS])) {
    // AnyDefinition types `events` as empty; build() puts one ref under every builder's name.
    const event: EventRef = Reflect.get(def.events, name);
    try {
      const payload = build(old, next, ctx);
      if (payload !== undefined) {
        decided.push({ event: event.id, stateName });
        deliverEvent(meta, event, payload, { path: stateName, key: ctx.key });
      }
    } catch (err) {
      decided.push({ event: event.id, stateName, error: String(Verdict.error(err)) });
      console.error(`[SF/${meta.name}] the builder of ${event.id} on ${stateName} threw:`, err);
    }
  }
  return decided;
}

/**
 * Delivers `payload` of `event` to each of its listeners on its own turn of the flow's timers, counted in the
 * deliveries settled waits for, and only while the listener is registered. A listener's throw goes to console.error.
 */
function deliverEvent(meta: StateFlowMeta, event: EventRef, payload: unknown, at: EventPlace): void {
  for (const listener of meta.listeners.get(event) ?? []) {
    meta.deliveries += 1;
    meta.timers.setTimeout(() => {
      meta.deliveries -= 1;

      // Its disposer and disposeFlow take it off.
      if (!meta.listeners.get(event)?.has(listener)) {
        return;
      }
      try {
        listener(payload, at);
      } catch (err) {
        console.error(`[SF/${meta.name}] a listener of ${event.id} threw:`, err);
      }
    }, 0);
  }
}

/** Tells the declared events a lock's release decides (see tellEvents), and writes them to a log entry of their own,
 * of kind `release`, when it decided any. */
function tellRelease(target: object, meta: StateFlowMeta): void {
  const decided = tellEvents(target, meta);
  if (decided.length > 0) {
    const collector = new ResultCollector(meta.name, RELEASE);
    collector.logEvents(decided);
    finishEntry(meta, collector, meta.toldStates, Verdict.ok(), false);
  }
}

/**
 * Listens to a declared event of the target's flow (see `.events()` of the state builder): each payload the engine
 * decides for `event` reaches `listener` on a later turn of the flow's timers, with the path of the node it was decided
 * for, as the log names it, and the node's key. Only while the listener is registered: once the returned Disposable or
 * disposeFlow removed it, a payload decided before does not reach it. A throw from the listener goes to console.error.
 * Await settled(target) after releasing your lock to have every payload delivered.
 *
 * @throws StateFlowError when the target is no flow, or its flow is disposed
 *
 * @example
 * ```ts
 * using opened = listen(mediaCtrl, microphone.events.opened, ({ fallback }) => showFallbackHint(fallback));
 * ```
 */
export function listen<P>(
  target: object,
  event: EventRef<P>,
  listener: (payload: P, at: EventPlace) => void,
): Disposable {
  const meta = stateMeta(target);
  const listeners = meta.listeners.get(event) ?? new Set();
  meta.listeners.set(event, listeners);
  // A registration of its own per call: one function listened to twice hears each payload twice, and each Disposable
  // removes only its own registration.
  const registration: Listener = (payload, at) => listener(payload as P, at);
  listeners.add(registration);
  return {
    [Symbol.dispose]: () => {
      listeners.delete(registration);
    },
  };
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
 * A `subscribeFlow` subscriber cannot influence the flow at all: it receives a plain {@link FlowChange} value (with the
 * real, frozen `prev`/`next` state instances) and has no handle to dispatch or mutate flow state. It runs strictly
 * AFTER the state has committed, each change on its own turn of the flow's timers (see {@link FlowConfig}), so nothing
 * it does can reorder or block the dispatch. A throwing subscriber is isolated — it never affects the dispatch or other
 * subscribers.
 *
 * One {@link FlowChange} is delivered per node that changed in a commit: each top-level state that changed, and each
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
 * those results settle (see startWork). No exit handler runs; the signal is the work's only notice to release what it
 * holds. Every background run (see HandlerSpec) is aborted the same way, after it: the
 * done() of the send that started it gets a record of kind dropped, and its late answer is dropped, with its
 * DisposableBoxes. From then on every send answers Rejected "<name> is disposed", whatever its lock, one taken before
 * included, and every lock() still waiting, or called afterwards, resolves to such a sender (see lock). Every other
 * call on the target afterwards throws a StateFlowError "<name> is disposed", except settled (below) and disposeFlow: a
 * second call does nothing, so a listener of the work's signal may dispose its own target. The deliveries set before it
 * still run: an event's and a subscriber's arrive (see settled).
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
