/**
 * A declared handler's call, as every moment makes it: the arguments its builder makes (argsOf, nodeArgs), whether
 * they changed (argsChanged), the call of its implementation (callDeclared), and the records a send's result reports
 * of its outcome (stepRecords, recordOf, errorRecord). step.ts, transition-start.ts and background.ts call handlers
 * with them. transition-end.ts makes the records of a transition's work with stepRecords.
 *
 * Its words, defined at the top of index.ts: a node, a declared handler, a moment, an outcome, a step, a background
 * handler. noOutcome is in outcomes.ts.
 */
import type { Declared } from "./handlers";
import {
  answersOf,
  type BackgroundSpec,
  type CallSpec,
  type HandlerRef,
  type HandlerSpec,
  isNoOutcome,
  type noOutcome,
  type Outcome,
  type OutcomeRecord,
  type UpdateSpec,
} from "./outcomes";
import { runInReducer } from "./reducer-scope";
import { reducerContext, sameProps } from "./reducers";
import { type Result, ResultKind } from "./result";
import type { FlowSnapshot, StateInstance } from "./state";
import { above, type HandlerCall, instanceAt } from "./tree";

/**
 * The arguments the builder of `spec`, a handler that runs in a step, makes from `instance`, an instance of the node of
 * `call`, and from a reducer's ctx on `snapshot`: the node's parent there, and its key. The builder runs in reducer
 * scope, so it reads the instance and the snapshot and nothing else, as a reducer does. An update handler's builder
 * gets the node alone (see nodeArgs). A throw goes to the caller.
 */
export function argsOf(spec: HandlerSpec, instance: StateInstance, call: HandlerCall, snapshot: FlowSnapshot): object {
  if (spec.on === "update") {
    return nodeArgs(spec, instance, call);
  }
  const parentPath = above(call.path);
  const parent = parentPath === undefined ? undefined : instanceAt(snapshot, parentPath);
  // runMoment (step.ts) passes a call's own arguments and never builds them here, and a background handler's are
  // built by nodeArgs (see startBackgroundRun), so `spec` is another moment's.
  const built = spec as Exclude<HandlerSpec, CallSpec | BackgroundSpec>;
  return runInReducer(() => built.args(instance, reducerContext(snapshot, parent, call.key)));
}

/**
 * The arguments the builder of `spec`, an update or a background handler, makes in reducer scope from `instance`, an
 * instance of the node of `call`, and the node's key. They come from the node alone, so they change only where the
 * node does (see UpdateSpec). A throw goes to the caller.
 */
export function nodeArgs(spec: UpdateSpec | BackgroundSpec, instance: StateInstance, call: HandlerCall): object {
  return runInReducer(() => spec.args(instance, { key: call.key }));
}

/**
 * Whether the builder of `spec`, an update or a background handler, makes other arguments from `before`, the node of
 * `call` as its handlers last saw it, than `after` gives for its new instance, compared by value (see sameProps).
 * A throw from either side counts as a change: the handler then runs, or starts, on the new instance, where the throw
 * is its Error. `after` is a function for restartChangedBackgroundRuns (background.ts), which builds the new arguments
 * inside this check; runMoment built them already.
 */
export function argsChanged(
  spec: UpdateSpec | BackgroundSpec,
  call: HandlerCall,
  before: StateInstance,
  after: () => object,
): boolean {
  try {
    return !sameProps(nodeArgs(spec, before, call), after());
  } catch {
    return true;
  }
}

/**
 * Calls the implementation of `declared` with `args` (see {@link argsOf}), the answer factories of its outcomes, and
 * `signal`, which an exit and a commit handler do not get. Returns what the implementation returned. A throw goes to
 * the caller.
 */
export function callDeclared(
  { ref, spec, implementation }: Declared,
  args: object,
  signal: AbortSignal | undefined,
): unknown {
  const answer = answersOf(ref.id, spec.outcomes);
  return implementation(args, signal === undefined ? { answer } : { answer, signal });
}

/**
 * The records of `answered`, the outcome the declared handler `ref` answered on the node of `call`, which its step took
 * as `result`:
 * - one of kind error when `result` is an Error: the handler or its builder threw, or its answer was refused;
 * - none for {@link noOutcome}, which names no outcome;
 * - otherwise one of the outcome.
 */
export function stepRecords(
  ref: HandlerRef,
  call: HandlerCall,
  answered: Outcome | typeof noOutcome,
  result: Result,
): OutcomeRecord[] {
  if (result.kind === ResultKind.Error) {
    return [errorRecord(ref, call, result.error)];
  }
  return isNoOutcome(answered) ? [] : [recordOf(ref, call, answered)];
}

/** The record of the declared handler `ref` on the node of `call`, with its `kind`, `name`, `reason` and `data`, as a
 * send's result reports it. */
export function recordOf(
  ref: HandlerRef,
  call: HandlerCall,
  { kind, name, reason, data }: Pick<OutcomeRecord, "kind" | "name" | "reason" | "data">,
): OutcomeRecord {
  return Object.freeze({ handler: ref.id, path: call.name, kind, name, reason, data });
}

/** The engine's record of the declared handler `ref` on the node of `call` that threw `error` (see OutcomeRecord). */
export function errorRecord(ref: HandlerRef, call: HandlerCall, error: unknown): OutcomeRecord {
  return recordOf(ref, call, { kind: "error", name: "error", reason: undefined, data: error });
}
