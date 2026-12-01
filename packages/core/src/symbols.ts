/** On a message: its kind, which its step's log entry names (see MessageKind in signal.ts). */
export const MESSAGE_KIND = Symbol.for("MESSAGE_KIND");
export const DEF = Symbol.for("DEF");
export const IS_INITIAL = Symbol.for("IS_INITIAL");
/** On a variant: whether it is transitional, committed only as the temp of a declared transition. */
export const IS_TRANSITIONAL = Symbol.for("IS_TRANSITIONAL");
/** On a variant: whether its entry is asynchronous, so a node enters it only as the next of a declared transition,
 * whose work is the variant's transition handlers. */
export const IS_ASYNC = Symbol.for("IS_ASYNC");
export const VARIANT = Symbol.for("VARIANT");
export const SIGNALS = Symbol.for("SIGNALS");
/** On a definition: the facts it takes, by name, as `.facts()` listed them. */
export const FACTS = Symbol.for("FACTS");
/** On a variant: the rows of the signals its state takes, by name, set once by defineFlow. */
export const SIGNAL_REDUCERS = Symbol.for("SIGNAL_REDUCERS");
/** On a variant: the rows of the facts its state takes, by name, set once by defineFlow. */
export const FACT_REDUCERS = Symbol.for("FACT_REDUCERS");
/**
 * On a variant: its fold rows, by outcome name, set once by defineFlow. Each returns the node in its variant, with data
 * folded in:
 * - a row of an outcome its enter, update or transition handlers declare folds that outcome's data;
 * - FAILURE's row folds what led to a failed step into a node that step enters or updates.
 * foldOne in reducers.ts runs them.
 */
export const FOLD_ROWS = Symbol.for("FOLD_ROWS");
/**
 * On a variant: its rows that decide a step, by outcome name, set once by defineFlow:
 * - a row of its background handler's outcome returns what a signal's row may return;
 * - a row of another state's outcome returns a next state only (asNextOnly in reducers.ts).
 * takeOutcome in reducers.ts runs them.
 */
export const ANSWER_ROWS = Symbol.for("ANSWER_ROWS");
/**
 * The key of the row by which a variant takes what led to a failure. A refused step, or the failure of a declared
 * transition, takes nodes to the failed their reducers declared; the engine folds `{ kind, reason, error }` (see
 * FailureData in state.ts) into every node that failed step enters or updates, through this reducer of its variant, if
 * it has one. A symbol, so no outcome a variant declares by name can be taken for it; and not one from the global
 * registry, so no symbol user code makes, `Symbol.for("FAILURE")` included, can be either.
 */
export const FAILURE = Symbol("FAILURE");
/** On a definition: by prop, a function that returns the list of definitions whose nested states the prop may hold
 * (see `.holds()`); empty when it declares nothing it holds. */
export const HOLDS = Symbol.for("HOLDS");
/** On a definition: the builders of its declared events, by name (see `.events()`). */
export const EVENTS = Symbol.for("EVENTS");
/** On an outcome's declaration: its row (see OutcomeSpec.row). */
export const ROW = Symbol.for("ROW");
/** On a variant: its declared handlers, by name, each with its ref and its declaration: those `handlers` in the
 * options of a variant declares, and those its defineFlow declares. */
export const HANDLERS = Symbol.for("HANDLERS");
/** On a variant: the entries of `takes` its defineFlow gives, as written: the rows by which it takes other states'
 * outcomes (see takenRowsOf in state.ts). */
export const TAKES = Symbol.for("TAKES");
/** On a variant: its `failure` row, which defineFlow gives: what the variant keeps of a failed step it is entered or
 * updated by. Absent when it has none. */
export const FAILURE_ROW = Symbol.for("FAILURE_ROW");
/** On an Items: its brand, by which the engine finds the nested states a prop holds by key. */
export const ITEMS = Symbol.for("ITEMS");
/** On a reducer's ctx: the frozen snapshot the reducer reads, so a definition called on ctx reads that snapshot. */
export const SNAPSHOT = Symbol.for("SNAPSHOT");
export const STRING_REPR = Symbol.for("STRING_REPR");
export const PARSER = Symbol.for("PARSER");
export const BOX = Symbol.for("BOX");

// small polyfill
if (typeof Symbol.dispose === "undefined") {
  Object.defineProperty(Symbol, "dispose", { value: Symbol.for("dispose") });
}

if (typeof Symbol.asyncDispose === "undefined") {
  Object.defineProperty(Symbol, "asyncDispose", { value: Symbol.for("asyncDispose") });
}
