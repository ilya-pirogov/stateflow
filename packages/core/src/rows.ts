/**
 * The types that decide which rows and handlers defineFlow takes for a variant, the type of each, and the refs it
 * returns. Types only. A variant's rows:
 * - the rows of its signals and facts;
 * - the rows its handlers' outcomes carry on their declarations: those that fold an outcome's data, and those of its
 *   background handlers' outcomes;
 * - the rows by which it takes other states' outcomes;
 * - its row of a failure.
 * The types also say which rows are required, and where a row may not be.
 *
 * Its words, defined at the top of index.ts: a row, fold, a step, a background handler. BackgroundSpec is in
 * outcomes.ts.
 *
 * The examples below use the microphone of examples/microphone. Its variant live declares a background handler,
 * openStream (gotStream and gotFallbackStream with data, nothingAsked ignored, refused rejected with data), an update
 * handler, applyEnabled (applied, noStream and ended, none of them with data), and a call, resetCanceller.
 */
import type {
  DataOf,
  HandlerRef,
  HandlerSpec,
  KeyContext,
  NotEngineAnswered,
  OutcomeData,
  OutcomeKind,
  OutcomeSpec,
  OutcomeWithRow,
  PassedByCaller,
  RowPlace,
  SpecOf,
  TimedOutSpec,
} from "./outcomes";
import type { CallOf } from "./result";
import type { ReducerContext, SignalReducers } from "./signal";
import type { FailureData, ReducerReturn, StateInstance, StateVariant } from "./state";
import type { DEF, FACTS, ROW } from "./symbols";
import type { Infer } from "./utils";

/**
 * The rows of the variant `V`, by who sends what:
 * - `signals`, the rows of the signals its state takes;
 * - `facts`, the rows of the facts it takes;
 * - `handlers`, the handlers it declares, `H` as written: each with its moment, its arguments' builder and its
 *   outcomes, each outcome with its row where it has one (see HandlerOf);
 * - `takes`, the outcomes it takes from other states' handlers, from the refs each entry's `from` returns, `T` (see
 *   Takes);
 * - `failure`, what it keeps of a failed step (see FailureRow).
 * The rows of signals, facts and background outcomes may ask for a call by the name of a call handler `handlers`
 * declares.
 */
export type Rows<V, H = Record<never, never>, T extends readonly RefsInPlaceOrAsConst[] = []> = {
  readonly signals?: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallsOf<H>>;
  readonly facts?: SignalReducers<Infer<V>, FactsOf<V>, DefsOf<V>, CallsOf<H>>;
  readonly handlers?: TypedHandlers<V, H>;
  readonly takes?: Takes<V, T>;
  readonly failure?: FailureRow<V>;
};

//#region Handlers declared in defineFlow

/**
 * One handler as defineFlow takes it under `handlers`, by its moment: what its builder gets, and its outcomes' rule.
 * Written with the variant `V`, so each builder's and each row's parameters are typed with no annotation. A transition
 * handler only on an asynchronous variant. `Calls` are the calls a background outcome's row may ask for.
 * Example: for live, `openStream: { on: "background", args: (mic) => ..., outcomes: { gotStream: ok<D>().row(...)
 * } }` is the background member.
 */
type HandlerOf<V, Calls extends CallOf> =
  | { readonly on: "enter"; readonly args: Builder<V>; readonly outcomes: Outcomes<FoldOutcome<V>> }
  | { readonly on: "update"; readonly args: Builder<V>; readonly outcomes: Outcomes<FoldOutcome<V>> }
  | { readonly on: "exit"; readonly args: Builder<V>; readonly outcomes: Outcomes<ExitOutcome> }
  | { readonly on: "commit"; readonly args: Builder<V>; readonly outcomes: Outcomes<CommitOutcome> }
  | { readonly on: "call"; readonly args: PassedByCaller<object>; readonly outcomes: Outcomes<CallOutcome> }
  | {
      readonly on: "background";
      readonly args: (state: Infer<V>, ctx: KeyContext) => object;
      readonly outcomes: Outcomes<StepOutcome<V, Calls>>;
    }
  // On a variant that is not asynchronous `args` is never, so no transition handler compiles there. The member itself
  // stays unconditional: one that a conditional type gives leaves the state of its outcomes' `.row()` typed any.
  | {
      readonly on: "transition";
      readonly args: V extends StateVariant<any, any, any, any, any, true> ? Builder<V> : never;
      readonly outcomes: Outcomes<FoldOutcome<V> | (TimedOutSpec & Bare<"rejected", undefined>)>;
    }
  // No handler is this member: it is here for the compiler's messages only. To point at the outcome that breaks its
  // moment's rule, TypeScript first reads `outcomes` of every member together, and only when one member has none does
  // it pick the member by `on`. Without it, a row on an update handler's ignored outcome, which a background handler
  // would allow, is reported as a missing row of another outcome, by the background rule.
  | { readonly on: never };

/** The outcomes of a handler, by name, each as its moment's rule `O` allows. */
type Outcomes<O> = { readonly [name: string]: O };

/**
 * The outcomes of an enter, update or transition handler: an ok outcome with data folds into its node by its row,
 * which returns props or an instance of the node's variant; every other outcome folds nothing and has no row. A
 * refusal reaches the failed state's `failure` row, a transition handler's timedOut too, which takes no row. Example:
 * a lamp's `lit: ok<{ watts: number }>().row((l, { watts }) => ({ ...l, watts }))`, and `dark: ok()` bare.
 */
type FoldOutcome<V> =
  | OutcomeWithRow<"ok", object, FoldPlace<V>, FoldPlace<V>["returns"]>
  | NotEngineAnswered<Bare<"ok" | "ignored", undefined> | Bare<"rejected">>;

/**
 * The outcomes of a background handler: each is a step of its own, which its row decides as a signal's row does, a
 * call of `Calls` included. One with data and a refusal need a row; without one, ok and ignored change nothing: no
 * row takes the step, which is Ignored as a signal no row takes is (SF064).
 * Example: live's `refused: rejected<{ name: string }>().row((mic, { name }) => microphoneState.failed(...))`.
 */
type StepOutcome<V, Calls extends CallOf> =
  | OutcomeWithRow<OutcomeKind, any, StepPlace<V>, ReducerReturn<Infer<V>, Calls>>
  | Bare<"ok" | "ignored", undefined>;

/** The outcomes of an exit handler: it folds nothing, so it answers no data, and may refuse. */
type ExitOutcome = NotEngineAnswered<Bare<"ok" | "ignored", undefined> | Bare<"rejected">>;

/** The outcomes of a commit handler: its step has committed, so it neither carries data nor refuses. */
type CommitOutcome = Bare<"ok" | "ignored", undefined>;

/** The outcomes of a call: they carry no data, so they fold nowhere. */
type CallOutcome = NotEngineAnswered<Bare<OutcomeKind, undefined>>;

/** An outcome written bare, without a row. */
type Bare<K extends OutcomeKind, D = unknown> = OutcomeSpec<K, D> & { readonly [ROW]?: never };

/** Where a fold's row stands: it folds the outcome's data into its node inside the step, so it returns props or an
 * instance. That the instance is of the node's own variant is checked when it runs (SF061). */
type FoldPlace<V> = RowPlace<Infer<V>, DefsOf<V>, Infer<V> | StateInstance<Infer<V>>>;

/** Where a background outcome's row stands: it decides a step, so it returns what a signal's row returns, a call by
 * any name here; the names are checked once the flow's handlers are known (see StepOutcome). */
type StepPlace<V> = RowPlace<Infer<V>, DefsOf<V>, ReducerReturn<Infer<V>, CallOf>>;

/** A builder of a handler's arguments from the node's instance and a row's ctx. */
type Builder<V> = (state: Infer<V>, ctx: ReducerContext<DefsOf<V>>) => object;

/**
 * The handlers `H` as written, held to their variant's types (see HandlerOf). `H` alone types no builder's parameters:
 * inference leaves out a function whose parameters are untyped. The intersection types them.
 */
type TypedHandlers<V, H> = H & { readonly [N in keyof H]: HandlerOf<V, CallsOf<H>> };

/**
 * The calls the rows of a flow whose handlers are `H` may ask for: one per call handler, by its name, with its
 * declared arguments made readonly (ReadonlyDeep, below). TypeScript checks defineFlow's argument twice: first with
 * every function whose parameters are untyped left out and `H` not inferred yet (it is then its constraint, keyed by
 * any string), then whole, with `H` inferred. A row written as a typed function, as a move function above the flow
 * is, takes part in the first check; there any call fits, and the second check holds it to the names and arguments `H`
 * declares.
 */
type CallsOf<H> = string extends keyof H
  ? CallOf
  : {
      [N in keyof H]: H[N] extends { readonly on: "call"; readonly args: PassedByCaller<infer A> }
        ? CallOf<N & string, ReadonlyDeep<A>>
        : never;
    }[keyof H];

/**
 * The declared arguments `A` of a call, as a call by name is held to them: readonly at every depth. A call by name
 * keeps its arguments' types as written (see StateResult.call), and an array written in it is a readonly tuple, which
 * fits a readonly array and not `number[]`. A function or a constructor stays whole, since a mapped type would drop its
 * signatures; anything else that is no object (a primitive, null, unknown) stays as it is. An instance of a class is
 * compared by its public members, since a mapped type drops private ones.
 */
type ReadonlyDeep<A> = A extends ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown)
  ? A
  : A extends object
    ? { readonly [K in keyof A]: ReadonlyDeep<A[K]> }
    : A;

/** An outcome as its ref declares it: without its row, with the mark of an outcome the engine answers, a timedOut's
 * `timeoutMs` or a threw's `threw`, which keeps its name out of the implementation's answers (see Answers). */
type Declared<O> = O extends { readonly kind: infer K extends OutcomeKind }
  ? OutcomeSpec<K, DataOf<O>> & { readonly [M in Extract<keyof O, "timeoutMs" | "threw">]: O[M] }
  : never;

/** The declaration the ref of a handler written as `X` carries: its moment, its builder or passedByCaller, and its
 * outcomes without their rows. */
type DeclarationOf<X> = X extends { readonly on: infer M; readonly args: infer A; readonly outcomes: infer O }
  ? { readonly on: M; readonly args: A; readonly outcomes: { readonly [K in keyof O]: Declared<O[K]> } }
  : never;

/** The id of the handler `N` of the variant `V`: `<state>.<variant>.<name>`. */
type HandlerIdOf<V, N> =
  V extends StateVariant<any, any, any, infer TName, infer TVariant> ? `${TName}.${TVariant}.${N & string}` : never;

/**
 * The ref of the handler written as `X` under the name `N` in the defineFlow of the variant `V`: a HandlerRef of its id
 * and its declaration (see DeclarationOf), which types its implementation and its records.
 */
export type RefOf<V, N, X> =
  DeclarationOf<X> extends infer S extends HandlerSpec ? HandlerRef<HandlerIdOf<V, N>, S> : never;

//#endregion

//#region Other states' outcomes

/**
 * The refs one entry of `takes` lists: at least one, as an array literal written in place or a tuple written
 * `as const`. A list typed `HandlerRef[]` does not fit: an empty one would admit any name.
 */
export type RefsInPlaceOrAsConst = readonly [HandlerRef, ...HandlerRef[]];

/**
 * What the variant `V` takes from other states' handlers: per entry, `from` returns the refs of the handlers that
 * declare the outcomes, and `rows` has one row per outcome taken. `from` is a function so that it is read once every
 * module has loaded. Example: a meter that takes live's gotStream:
 * `takes: [{ from: () => [microphoneLive.openStream], rows: { gotStream: (meter, { stream }) => ... } }]`.
 */
type Takes<V, T extends readonly RefsInPlaceOrAsConst[]> = {
  readonly [I in keyof T]: { readonly from: () => T[I]; readonly rows: TakenRows<V, T[I][number]> };
};

/**
 * The rows by which the variant `V` takes outcomes of the handlers `R`: one per outcome name that each of them declares
 * and hands on (see HandsOn), its data the union of theirs. Such a row answers a next only (SF056 when it runs). When
 * they hand on nothing, every name is refused: TypeScript checks no name against an object type with no properties.
 */
type TakenRows<V, R extends HandlerRef> = [keyof RowsTaken<V, R>] extends [never]
  ? { readonly [name: string]: never }
  : RowsTaken<V, R>;

type RowsTaken<V, R extends HandlerRef> = {
  readonly [N in keyof SpecOf<R>["outcomes"] & string as false extends HandsOn<R, N> ? never : N]?: (
    state: Infer<V>,
    data: OutcomeData<R, N>,
    ctx: ReducerContext<DefsOf<V>>,
  ) => ReducerReturn<Infer<V>>;
};

/**
 * Whether the handler `R` hands its outcome `N` on to other states, `true` or `false` (both, a union, for handlers
 * that differ). The engine hands on what other states' rows may take:
 * - every outcome of a background handler, each a step of its own;
 * - the ok outcome with data of an enter, update or transition handler, inside the step that folds it;
 * - nothing else: a refusal reaches the failed state's `failure` row, and the rest carry nothing.
 */
type HandsOn<R, N> =
  R extends HandlerRef<string, infer S>
    ? S["on"] extends "background"
      ? true
      : S["outcomes"][N & keyof S["outcomes"]] extends OutcomeSpec<"ok", infer D>
        ? [D] extends [undefined]
          ? false
          : true
        : false
    : false;

//#endregion

/** The row of a failure for the variant `V`, under `failure`: it folds what led to a failed step into props, when
 * that step enters or updates the variant. `next` is typed as its props, as a signal row's state is, and it returns
 * props or an instance of the same variant. */
type FailureRow<V> = (
  next: Infer<V>,
  failure: FailureData,
  ctx: ReducerContext<DefsOf<V>>,
) => Infer<V> | StateInstance<Infer<V>>;

/** The flow's definitions a variant's rows read siblings by (`ctx.read`); `any` when the state declared none, as the
 * microphone does. */
type DefsOf<V> = V extends StateVariant<any, any, any, any, any, any, infer D> ? D : any;

/** The facts the state of the variant `V` takes, by name (see `.facts()`). Example: for live, `{ streamEnded }`. */
type FactsOf<V> = V extends { readonly [DEF]: { readonly [FACTS]: infer F } } ? F : unknown;

/** The signals the state of the variant `V` takes, by name (see `.signals()`). Example: for live, microphoneSignals:
 * open, close, setEnabled and resetEcho. */
type ExtractSignals<V> = V extends StateVariant<any, any, infer TSignals, any, any> ? TSignals : never;
