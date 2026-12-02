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
/** On a definition: by prop, a function that returns the list of definitions whose nested states the prop may hold
 * (see `.holds()`); empty when it declares nothing it holds. */
export const HOLDS = Symbol.for("HOLDS");
/** On a definition: the builders of its declared events, by name (see `.events()`). */
export const EVENTS = Symbol.for("EVENTS");
/** On an outcome's declaration: its row (see OutcomeSpec.row). */
export const ROW = Symbol.for("ROW");
/** On a variant: the handlers its defineFlow declares, by name, each with its ref and its declaration, whose outcomes
 * carry their rows. */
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
