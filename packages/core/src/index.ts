/**
 * The entry of @state-flow/core and the map of its engine: one worked example, every word the comments use, the path
 * of a send and the modules. Each word is defined here once, by its place in the example. The other modules name the
 * words they use and point here.
 *
 * The example, in seven moves. A target holds `audio`, unmuted, and `meter`, idle. The flow of `audio.muted` declares
 * an enter handler `muteTrack`, whose outcome `silenced` carries `{ at }` and a row. `meter.idle` takes `silenced`
 * under `takes`.
 * 1. `send(mute())` sends the signal `mute` to the target.
 * 2. audio's row for `mute` answers `audio.muted(a)`. meter's variant has no row for it.
 * 3. The step to `{ audio: muted, meter: idle }` runs its first round: `muteTrack` returns `silenced({ at: 12 })`.
 * 4. silenced's row folds `{ at: 12 }` into audio: a new instance of muted that holds it.
 * 5. meter's row that takes `silenced` answers `meter.dimmed(m)`, which goes into the snapshot that move 4 left.
 * 6. The second round runs the handlers of what moves 4 and 5 changed: audio's update handlers whose arguments changed,
 *    and meter's exit and enter handlers. None of them returns data, so nothing changes and the step settles.
 * 7. The step commits `{ audio: muted(at=12), meter: dimmed }`.
 * In its second form, audio's row in move 2 answers a declared transition, `StateResult.transition(audio.muted(a),
 * audio.muting(a), audio.broken(a))`. There muted is asynchronous and muting transitional. The temp step commits muting
 * at once. Then the work, muted's transition handlers, runs, and the sends made meanwhile wait in the queue. The end
 * step commits muted when the work succeeds. The failed end commits broken when it fails (transition-end.ts).
 *
 * The library's words, those a state file is written in:
 * - target: the object applyFlow sets a flow up on (flow.ts). Its props `audio` and `meter` hold the top-level states.
 * - state: what defineState builds, such as `audio`: a name, the type of its props and its variants (state.ts).
 * - variant: one form of a state, such as `audio.muted` (state.ts). defineFlow gives it its rows and declares its
 *   handlers.
 * - instance: a frozen value of one variant with its props, such as `audio.muted({ volume: 0.5 })` (state.ts).
 * - nested state: a state that an instance's props hold, such as a `needle` inside meter (`.holds()` declares it).
 * - node: one place in the target's tree of states: audio, meter, or the needle inside meter (tree.ts).
 * - snapshot: the target's top-level instances by state name, frozen, such as `{ audio: unmuted, meter: idle }`
 *   (FlowSnapshot).
 * - signal: what the application asks a target for, through a lock's send or dispatch: `mute` in move 1 (signal.ts).
 * - fact: what the world reports to a target, such as a `trackEnded` from the browser. It is reduced as a signal is.
 * - row: what defineFlow gives a variant for one signal, fact or outcome, such as audio's row for `mute` in move 2. It
 *   decides what the node becomes. A signal's row is also called its reducer (rows.ts). An outcome's row is written on
 *   its declaration, `ok<D>().row(fn)`; another state's outcome is taken by a row under `takes`, as meter's is in
 *   move 5.
 * - declared handler: a handler that a variant's defineFlow declares by name, such as `muteTrack`. defineFlow returns
 *   its ref, `audioMuted.muteTrack` for `const audioMuted = defineFlow(audio.muted, ...)`, by which code names it
 *   and registers its implementation.
 * - moment: when a declared handler runs, its `on`. `muteTrack` runs on enter (see Moment in outcomes.ts).
 * - outcome: what a declared handler returns, such as `silenced({ at: 12 })` in move 3: a kind (ok, ignored or
 *   rejected), a name, and the data it carries.
 * - fold: what move 4 does. An outcome's data goes into the node whose handler returned it, by the row its declaration
 *   carries, inside that handler's step. The node keeps its variant (reducers.ts).
 * - to refuse: to keep a step from committing. A row or a handler refuses by returning a Rejected or an Error
 *   (result.ts).
 * - world: what the handlers talk to, such as the browser or a server. An outcome says what it did.
 * - transitional variant: muting in the second form. A node holds it only as the temp state of a declared transition.
 * - asynchronous variant: muted in the second form. A node enters it only as the next state of a declared transition.
 * - background handler: a declared handler `on: "background"`. It runs without holding lock(target). The outcome it
 *   returns is no fold: its row, and the rows of other states that take it, decide a step of its own (background.ts).
 *
 * The engine's words:
 * - decision: what one row decided for its node, such as `audio.muted(a)` in move 2 (Decision in result.ts).
 * - answer: a decision put at its node in the decided tree, with the instance the row ran on: `audio.muted(a)` in move
 *   2, and `meter.dimmed(m)` in move 5 (Answer in reducers.ts).
 * - declared transition: an answer that names a temp state besides its next state, audio's in the second form.
 * - next state, temp state and failed state of an answer: muted, muting and broken in the second form. Its node goes
 *   to the next state when all goes well. It waits in the temp state until its declared transition ends. It goes to
 *   the failed state when a handler refuses the step or the transition fails.
 * - declaring node: a node whose answer declares a transition, audio in the second form.
 * - run: one dispatch, moves 1 to 7, with the log entry it writes (DispatchRun in run.ts). A transition's end has a
 *   run of its own.
 * - plan: the answers of move 2, with the snapshot their rows ran on and the first step (Plan in plan.ts).
 * - step: one change of the target's states from one snapshot to the next, moves 3 to 7 (step.ts). Its handlers run
 *   before it commits, and it commits whole or not at all. The temp step, the end step, the failed end and the failed
 *   step are steps.
 * - round: one pass of a step's handlers, with the folds and the answers their outcomes bring: moves 3 to 5, then 6.
 * - the failed step: the step that commits the failed states after a handler refused a step (failed-step.ts). In the
 *   second form, it commits broken.
 * - face: the snapshot one side of every answer would commit, the committed snapshot with that side put in (see
 *   plan.ts). In the second form, the nextFace is `{ audio: muted, meter: idle }`, the tempFace `{ audio: muting,
 *   meter: idle }` and the failedFace `{ audio: broken, meter: idle }`.
 * - to compose: to put answers into a snapshot, each at its node, with the answers below it inside it, as move 5 puts
 *   meter's (compose in tree.ts).
 * - to adopt: to put an answer onto its node as the step has changed that node since the row ran. Had the needle
 *   answered `mute` in move 2, meter's row in move 5 would run on meter as it was, and the adopted `meter.dimmed(m)`
 *   would hold the needle as move 2 answered it (adopt in tree.ts).
 * - origin: the instance a row built, or the one built from the target's initial props. The instance move 4 gives
 *   audio is its own origin. The engine's rebuild of a node around a changed nested state keeps that node's origin
 *   (originOf in tree.ts).
 * - temp step: a dispatch's first step when its answers declare transitions. In the second form, it commits muting.
 * - work: the transition handlers of the asynchronous variants the end step enters, muted's. They start at once and
 *   share one AbortSignal.
 * - end step: the step that commits muted once the work succeeded.
 * - failed end: the step that commits broken when the work fails or outlasts its timeout.
 * - deadline: the moment a transition's timeoutMs runs out, counted from the start of its work.
 * - pending: what a transition is from its temp step's commit until its end (`meta.pending`).
 * - the queue: the sends made while a transition is pending. Each runs once none is pending (queue.ts).
 * - accepted abort: a send with `{ abort: true }` whose rows end pending transitions (see DispatchOptions.abort in
 *   meta.ts).
 * - the lock: what `lock(target)` takes, and `tryLock(target)` only when no lock is held and no declared transition is
 *   pending. One holder sends at a time, and the others wait their turn. Its holder's id is `meta.lockHolder`.
 * - background run: one call of a background handler on a node, from the commit that started it until the step its
 *   outcome decides. It is no run.
 * - delivery point: where the declared events are decided: a lock's release, the commit of a declared transition's
 *   temp step or of the step that ends it, an accepted abort's included, and every commit made while no lock is held
 *   or being taken (events.ts).
 * - tap: an observer a tool adds for every flow of the page (addFlowTap in taps.ts).
 * - stand-in: what replaceHandlers runs in place of every declared handler of a target.
 * - commit delegate: what an outcome leaves for its step's commit (DelegatingOutcome.onCommit in outcomes.ts).
 * - to carry, to sweep: a step carries the DisposableBoxes held by the snapshots it prepared, by the states before it
 *   once it commits, and by the outcomes with data its handlers answered. When the step commits or throws, it sweeps
 *   them: each box the committed states do not hold is disposed (disposeCarried in disposal.ts). A refused step
 *   sweeps nothing: the failed step after it sweeps what the refused step carried.
 *
 * The path of a send under a lock. Each number is one function and its module; an indented number runs inside the one
 * above it.
 * 1. lock (flow.ts) takes the target's lock and returns its send.
 * 2. sendUnderLock (flow.ts), that send, checks that the lock still holds the target and calls dispatchNow.
 * 3. dispatchNow (flow.ts) runs the send:
 *    4. newRun (run.ts) opens the run and tells the taps the signal.
 *    5. Until a send has found every declared handler set, and again after a defineFlow that declared handlers,
 *       dispatchNow checks it (checkHandlersSet in stand-ins.ts; a handler nobody set throws, SF103).
 *    6. reduce (reducers.ts) runs the rows of the signal.
 *    7. prepareDispatch (plan.ts) plans their answers.
 *    8. runPlan (transition-start.ts) runs the plan, for a send, an abort and a background handler's outcome alike: 9
 *       when no answer declares a transition, 14 when answers declare transitions.
 *       9. runOk (transition-start.ts) runs the first step:
 *          10. runStep (step.ts) runs the step. settleStep runs its handlers in rounds, folds their outcomes and lets
 *              the other states answer them (answerOutcomes in outcome-answers.ts).
 *              11. commitStep (step.ts) commits what the rounds left and hands the changes to the subscribers
 *                  (applyState). Then it tells the events (tellCommit in events.ts), runs the commit handlers,
 *                  disposes the DisposableBoxes the states dropped (disposeCarried in disposal.ts), and starts and
 *                  ends background runs.
 *          12. failPath (failed-step.ts), only when a handler refused the first step, runs the failed step.
 *          13. finish (run.ts) ends the run's log entry and tells the taps. The send returns the result.
 *       14. startTransition (transition-start.ts) starts the transitions. One with no work ends at once, through 18.
 *          15. runTempStep (transition-start.ts) runs the temp step through 10 and 11. The transitions are pending
 *              from its commit on. When a handler refuses it, 12 runs and no transition starts. It ends the send's
 *              entry (13).
 *          16. startWork (transition-start.ts) starts each transition's work. The send returns a pending result.
 *    17. awaitBackgroundRuns (background.ts) makes the send's done() wait for the background runs its steps started.
 * 18. endTransition (transition-end.ts), as a work settles or the deadline passes, runs the end step or the failed end,
 *     in a run of its own whose entry 13 ends.
 * 19. drainQueue (queue.ts) runs the sends queued meanwhile, each from 3.
 * 20. releaseLock (flow.ts), at the end of the lock's scope, waits until no transition is pending, flushes the labeled
 *     log group, tells the release (tellRelease in events.ts) and hands the lock on.
 * Off this path:
 * - While a transition is pending, sendUnderLock calls no dispatchNow. It queues the send (queueBehindTransition in
 *   queue.ts), or runs abortTransition (abort.ts) for a send with `{ abort: true }`.
 * - A bare dispatch (flow.ts) takes no lock. With `{ abort: true }` while a transition is pending, it runs
 *   abortTransition. Otherwise it throws under a held lock (SF018; an abort answers Rejected there instead, SF017) and
 *   while a transition is pending (SF019). Else it calls dispatchNow itself.
 *
 * The modules by concern.
 * - index.ts: this map and the package's exports.
 * - flow.ts: the calls an application makes on a target: applyFlow, dispatch, lock, tryLock, sync, settled,
 *   subscribeFlow and disposeFlow.
 * - meta.ts: what the engine keeps for a target (StateFlowMeta), and the public types of a flow.
 * Defining:
 * - state.ts: defineState and defineFlow, and the types of definitions, variants and instances.
 * - signal.ts: defineSignal and defineFact, and the messages the engine dispatches.
 * - outcomes.ts: declared handlers, their moments and outcomes, and the factories an implementation answers by.
 * - rows.ts: the types of the rows defineFlow takes for a variant.
 * - symbols.ts: the symbols that key the members of definitions, instances and messages.
 * - collections.ts: Items, FrozenSet and FrozenMap, the collections a prop holds.
 * - box.ts: Box and DisposableBox, which carry a value that is no data.
 * - seal-props.ts: freezing an instance's props and checking the nested states they hold.
 * - list-states.ts: a flow's definitions as plain data, for the tools.
 * Reducing and planning, without touching the world:
 * - reducer-scope.ts: the flag that says code runs in reducer scope.
 * - reducers.ts: where the rows run and the outcomes fold.
 * - tree.ts: the tree of states: where a node is, composing, adopting, the face of a transition's end, and the diff of
 *   two snapshots.
 * - plan.ts: the plan of a dispatch, its checks, the failedFace, and the step between two snapshots.
 * - abort-plan.ts: what an accepted abort changes in the plan of its dispatch.
 * Running:
 * - run.ts: a run from its start to its log entry.
 * - step.ts: the step: its rounds, folds, commit, and what follows a commit.
 * - failed-step.ts: the failed step.
 * - outcome-answers.ts: what other states answer to an outcome inside a step, and the rules those answers keep.
 * - handler-calls.ts: a declared handler's arguments, its call, and the records of its outcome.
 * - transition.ts: what a declared transition is, its stages, and the hand-off of its deadline to an abort's wait.
 * - transition-start.ts: runPlan, the first step of a dispatch with no transition, a transition's temp step and work.
 * - transition-end.ts: a transition's end step and failed end, and its end at an accepted abort or at disposeFlow.
 * - abort.ts: the abort of pending transitions.
 * - queue.ts: the queue behind a pending transition.
 * - background.ts: the background handlers and their runs.
 * - handlers.ts: the registered implementations, and which of them run for a variant at a moment.
 * - stand-ins.ts: replaceHandlers, listHandlers and the check that every declared handler is set.
 * - disposal.ts: the DisposableBoxes the engine disposes.
 * - events.ts: the declared events, their delivery points and their listeners.
 * Results, logs and observers:
 * - result.ts: the results of rows, handlers and sends.
 * - log-entry.ts, logger.ts: the log entry of a run, and where entries go.
 * - logger-mock.ts: a log handler for tests that records the entries.
 * - taps.ts: the taps.
 * - utils.ts: StateFlowError, TransitionAborted, and helpers on values.
 * - package-json.ts: the package's name and version, written by the build.
 *
 * The application's side of the example, on a smaller `audio` with no meter: the definition, the registration of a
 * handler, and a send.
 *
 * @example ```ts
 * const audio = defineState<{ volume: number }>()
 *   .name("audio")
 *   .signals({ mute, unmute })
 *   .variant("unmuted", { initial: true })
 *   .variant("muted")
 *   .build();
 *
 * defineFlow(audio.unmuted, { signals: { mute: (s) => audio.muted(s) } });
 * // defineFlow returns the refs of the handlers it declares.
 * const audioMuted = defineFlow(audio.muted, {
 *   handlers: {
 *     muteEl: { on: "enter", args: () => ({}), outcomes: { muted: ok(), already: ignored() } },
 *   },
 * });
 *
 * const mediaCtrl = {
 *   audio: { volume: 0.5 }, // applyFlow builds the initial instance from these props
 *   el: document.createElement("video"),
 * };
 *
 * applyFlow(mediaCtrl, [audio], (sm) => {
 *   sm.implement(audioMuted.muteEl, (_args, { answer }) => {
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
import packageJson from "./package-json";

export { Box, BoxOptions, DisposableBox, isBox } from "./box";
export { definitionOf, FrozenMap, FrozenSet, Items } from "./collections";
export { listen } from "./events";

export { applyFlow, dispatch, disposeFlow, lock, settled, subscribeFlow, sync, tryLock } from "./flow";
export { Implementation, StateManager } from "./handlers";
export { listStates } from "./list-states";
export { ResultCollector } from "./log-entry";
export {
  addGlobalLogHandler,
  consoleLogHandler,
  StateFlowLogEntry,
  StateFlowLogHandler,
  setConsoleLogSilenced,
  setGlobalDispatchContextProvider,
} from "./logger";
export { DispatchFn, DispatchOptions, FlowChange, FlowConfig, FlowSubscriber } from "./meta";
export {
  AnswerOf,
  Answers,
  DelegatingOutcome,
  HandlerRef,
  ignored,
  KeyContext,
  Moment,
  noOutcome,
  Outcome,
  OutcomeData,
  OutcomeRecord,
  OutcomeSpec,
  ok,
  PassedByCaller,
  passedByCaller,
  RecordOf,
  rejected,
  ThrewSpec,
  TimedOutSpec,
  threw,
  timedOut,
} from "./outcomes";
export {
  CallOf,
  HandlerResult,
  Result,
  ResultKind,
  StateResult,
  TransitionOptions,
} from "./result";
export { defineFact, defineSignal, Message, MessageKind, ReducerContext, Signal } from "./signal";
export { listHandlers, replaceHandlers } from "./stand-ins";
export {
  defineFlow,
  defineState,
  EventContext,
  EventRef,
  FailureData,
  FlowSnapshot,
  InstanceBase,
  InstanceOf,
  InVariant,
  isIn,
  isState,
  isVariant,
  ReducerReturn,
  StateDefinition,
  StateInstance,
  StateVariant,
  stateVar,
} from "./state";
// They key members of exported types. Exported so that a consumer's declarations can name them.
export { PARSER, SIGNALS, STRING_REPR, VARIANT } from "./symbols";
export { addFlowTap, FlowTap, FlowTapStep } from "./taps";
export { declaredTree } from "./tree";
export { Infer, StateFlowError, serializeDebug, TransitionAborted } from "./utils";

declare global {
  // eslint-disable-next-line no-var
  var __STATE_FLOW__: { version: string };
}

// Exposes the running version on the global object so it can be inspected from the
// browser/node console without importing the package — e.g. `globalThis.__STATE_FLOW__.version`.
globalThis.__STATE_FLOW__ ??= {
  version: `${packageJson.version} (${packageJson.branch} <${packageJson.commit}>)`,
};
