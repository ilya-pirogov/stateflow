/**
 * What the tools that stand in for a target's declared handlers share.
 * - a stand-in: what the engine runs in place of every declared handler's implementation on one target while
 *   replaceHandlers keeps it in force;
 * - a held call: a background handler's call that a tool's stand-in leaves open, to answer it later (HeldCall).
 */
import { addFlowTap, listHandlers, type Moment, noOutcome, replaceHandlers } from "@state-flow/core";

/** The answer factories of a handler, as the engine passes them to an implementation, untyped. */
export type Factories = Readonly<Record<string, (data?: unknown) => unknown>>;

/**
 * Whether a handler declared at the moment `on` answers later, by a promise: true for a transition and a background
 * handler, false for an enter, update, exit, call and commit handler, which answer at once. A switch over every
 * moment, so a moment the engine adds does not compile here until it is placed.
 */
export function answersLater(on: Moment): boolean {
  switch (on) {
    case "transition":
    case "background":
      return true;
    case "enter":
    case "update":
    case "exit":
    case "call":
    case "commit":
      return false;
  }
}

/**
 * Until `scope` ends, calls `onFirst` once for each target that a dispatch is sent to, before the dispatch checks that
 * the target's declared handlers are set (see addFlowTap): so the targets a build makes and sends to can stand in from
 * their first send. `scope` holds only the tap; what `onFirst` sets is the caller's to keep and end.
 */
export function onFirstDispatch(scope: DisposableStack, onFirst: (target: object) => void): void {
  const seen = new Set<object>();
  const dispatched = (target: object) => {
    if (!seen.has(target)) {
      seen.add(target);
      onFirst(target);
    }
  };
  scope.defer(addFlowTap({ dispatched, handled() {}, ended() {} }));
}

/**
 * Whether a stand-in is in force on `target` (see replaceHandlers), a test's dummies for example: the engine keeps one
 * stand-in per target, and a second would replace the first.
 */
export function hasStandIn(target: object): boolean {
  return listHandlers(target).some((entry) => entry.set === "stand-in");
}

/** A stand-in that does nothing for a handler declared at the moment `on`: it answers noOutcome, by a promise at the
 * moments that answer by one. */
export function nothingFor(on: Moment): () => unknown {
  return answersLater(on) ? async () => noOutcome : () => noOutcome;
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers) by one that does nothing (see nothingFor).
 * Returns what ends it; or undefined, changing nothing, when a stand-in is already in force on `target` (see
 * hasStandIn).
 */
export function doNothingOn(target: object): Disposable | undefined {
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (_handler, { on }) => nothingFor(on));
}

/**
 * A background handler's call that the walk or replay holds open, to answer it from its own moves or record: its answer
 * factories, its AbortSignal, which tells when the engine ended it, and `settle`, which answers it. A dummy's OpenCall
 * is a test's view of a call, which the test answers through `resolve`.
 */
export interface HeldCall {
  readonly answer: Factories;
  readonly signal: AbortSignal;
  readonly settle: (answered: unknown) => void;
}
