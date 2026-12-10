/**
 * The taps: observers a tool adds for every flow of the page (addFlowTap), told each dispatch's signal, each handler's
 * result and each step's end. run.ts, step.ts and transition-start.ts tell them through tellTaps.
 *
 * Its words, defined at the top of index.ts: a tap, a step, a run, a declared transition, its temp step, work and
 * end, an accepted abort. The step guard is StateFlowMeta.inStep in meta.ts.
 *
 * The order of the tellings for one target, by the shape of the dispatch:
 *
 * | Dispatch                          | Tellings, in order                                                           |
 * | --------------------------------- | ---------------------------------------------------------------------------- |
 * | a step, refused or not            | `dispatched`; `handled` per handler, its failed step's too; `ended`          |
 * | a declared transition             | `dispatched`; the temp step's `handled`; `ended` (temp); then each end       |
 * | each end of a transition          | as its work settles: works' `handled`, the end's; `ended` (final, failed)    |
 * | a transition without work         | its end as above, inside the send                                            |
 * | a timeout, or a work refused      | `ended` (failed) lists the unsettled works; their late `handled` after it    |
 * | a handler's timedOut              | its `handled` (that outcome); `ended` (failed); its late answer's `handled`  |
 * | an accepted abort                 | `dispatched` when sent; works' `handled`; after the wait its step's, `ended` |
 * | a refused abort                   | `dispatched`; `ended` (abort); the transition goes on                        |
 * | a send queued behind a transition | all of it at its turn, after that transition's `ended`                       |
 * | a handler's dispatch elsewhere    | that target's, inside the handler's call, before its own `handled`           |
 * | disposeFlow, a transition pending | nothing more of it except the late answers' `handled`                        |
 *
 * What else holds:
 * - `dispatched` and `handled` are told inside the step, before it commits, except a late answer; `ended` after it.
 * - The transitions of one dispatch share its temp step, and each one's end comes as its own work settles.
 * - Every `dispatched` whose dispatch returns is followed by exactly one `ended` with the same signal object.
 * - Each end of a declared transition adds one `ended` with no `dispatched`.
 * - A tool pairs `dispatched` and `ended` by the signal's identity, as it pairs a late answer with the call an `ended`
 *   listed as unsettled.
 * - An accepted abort drops the ends of the transitions it aborts.
 * - The end of a transition with work that a handler's dispatch to another target declares comes as its work settles.
 * - A dispatch that throws once it was told `dispatched` is told its `ended`, with the Error, only when the throw came
 *   from its step. Such throws: SF103 (a declared handler with nothing set), a state's or a signal's `.stringRepr()`,
 *   an Error's getter, a flow timer.
 * - A tap added or removed between a step's `dispatched` and its `ended` gets only the one told while it was there.
 * - While a tap is told, its dispatch to the target and its disposeFlow throw, as a handler's do. The throw is
 *   reported as any throw of a tap is.
 */
import type { StateFlowMeta } from "./meta";
import type { Result } from "./result";
import type { Signal } from "./signal";
import type { StateInstance } from "./state";

/**
 * What a tap is told: each dispatch's signal, each handler's result, and each step's end, in the order the table at
 * the top of this module (taps.ts) gives. A recorder keeps them to run a session again with stand-ins for every
 * handler (see {@link addFlowTap} and replaceHandlers).
 */
export type FlowTap = {
  /** `signal` is dispatched to `target`, before its reducers run: a send, a bare dispatch, a queued send at its turn,
   * an abort when it is sent; a muted dispatch too, and one its reducers refuse or ignore. */
  dispatched(target: object, signal: Signal): void;
  /**
   * A handler of `kind` gave `result` in `call`, one call of a step on one node: what an exit, update, enter or call
   * handler returned, or what a transition handler's promise settled to, a throw as its Error, or the outcome the
   * engine answered for it past its timedOut, told when it settles or that outcome is answered:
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
   * after the step committed, or was refused, and its commit handlers ran: inside the dispatch, except for a
   * transition's end and an accepted abort's step, told when the work settles or the wait ends. `step` tells the step
   * only; it gives no way into the engine, and every tap gets the same object, which the engine does not freeze.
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
   * events reach the log and the listeners but no tap. Under a lock, a declared transition's temp step and the step
   * that ends it are delivery points of their own and carry their events. */
  events: ReadonlyArray<{ event: string; stateName: string; error?: string }>;
  /** The calls of the works that had not settled when this step ended their transition, by its timeout or another
   * work's refusal, or dropped it, in an accepted abort: the call objects their late answers are told to `handled`
   * with. Empty for any other step. */
  unsettled: ReadonlyArray<{ readonly name: string; readonly instance: StateInstance }>;
};

/** The taps every flow of the page tells; see addFlowTap. */
export const taps = new Set<FlowTap>();

/** Adds a tap that every flow of the page tells from now on. Returns the function that removes it. */
export function addFlowTap(tap: FlowTap): () => void {
  taps.add(tap);
  return () => {
    taps.delete(tap);
  };
}

/**
 * Calls `tell` with each tap there is when the telling starts, so a tap added or removed meanwhile changes the next
 * telling only. A tap only observes, so its throw goes to console.error, as a listener's does, and the step and the
 * other taps go on. The taps are told inside the step guard, which refuses a dispatch to the target and its dispose as
 * it does a handler's; the guard is put back as it was, since the handlers' results are told from inside a step.
 */
export function tellTaps(meta: StateFlowMeta, tell: (tap: FlowTap) => void): void {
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
