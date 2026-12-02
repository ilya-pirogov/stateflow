/**
 * The types that decide which rows and handlers defineFlow takes for a variant, the type of each, and the refs it
 * returns. Types only. A variant's rows:
 * - the rows of its signals and facts;
 * - the rows that fold its handlers' outcomes with data;
 * - the rows of its background handlers' outcomes;
 * - the rows by which it takes other states' outcomes;
 * - its row of a failure.
 * The types also say which rows are required, and where a row may not be. A handler defineFlow declares carries the
 * rows of its outcomes on their declarations; the variant's options' handlers have theirs under `outcomes`.
 *
 * Its words, defined at the top of index.ts: a row, fold, a step, a background handler. FAILURE is in symbols.ts,
 * BackgroundSpec in outcomes.ts.
 *
 * The examples below use the microphone of examples/microphone. Its variant live declares a background handler,
 * openStream (gotStream and gotFallbackStream with data, nothingAsked ignored, refused rejected with data), an update
 * handler, applyEnabled (applied, noStream and ended, none of them with data), and a call, resetCanceller.
 */
import type {
  ArgsOf,
  CallSpec,
  DataOf,
  HandlerRef,
  HandlerSpec,
  KeyContext,
  NotTimedOut,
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
import type { FailureData, NoHandlers, ReducerReturn, StateInstance, StateVariant } from "./state";
import type { DEF, FACTS, FAILURE, ROW } from "./symbols";
import type { Infer } from "./utils";

/**
 * The rows of the variant `V`, by who sends what:
 * - `signals`, the rows of the signals its state takes;
 * - `facts`, the rows of the facts it takes;
 * - `handlers`, the handlers it declares, `H` as written: each with its moment, its arguments' builder and its
 *   outcomes, each outcome with its row where it has one (see HandlerOf);
 * - `takes`, the outcomes it takes from other states' handlers, from the refs each entry's `from` returns, `T` (see
 *   Takes);
 * - `failure`, what it keeps of a failed step (see FailureRow);
 * - `outcomes`, its rows of outcomes by name (see OutcomeRows), required when handlers its variant's options declare
 *   need one. A variant whose handlers defineFlow declares writes its outcomes' rows with them, and takes other
 *   states' outcomes under `takes` and its failure under `failure`.
 * The rows of signals, facts and background outcomes may ask for a call by the name of a call handler `handlers`
 * declares, or one the variant's options declare. Example: for live, `outcomes` is required, since openStream's
 * gotStream carries data.
 */
export type Rows<V, H = NoHandlers, T extends readonly RefsInPlaceOrAsConst[] = []> = {
  readonly signals?: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallsOfVariant<V> | CallsOf<H>>;
  readonly facts?: SignalReducers<Infer<V>, FactsOf<V>, DefsOf<V>, CallsOfVariant<V> | CallsOf<H>>;
  readonly handlers?: TypedHandlers<V, H>;
  readonly takes?: Takes<V, T>;
  readonly failure?: FailureRow<V>;
} & ([RequiredOutcomeRows<V>] extends [never]
  ? { readonly outcomes?: OutcomeRows<V> }
  : { readonly outcomes: OutcomeRows<V> });

//#region Handlers declared in defineFlow

/**
 * One handler as defineFlow takes it under `handlers`, by its moment: what its builder gets, and its outcomes' rule.
 * Written with the variant `V`, so each builder's and each row's parameters are typed with no annotation. A transition
 * handler only on an asynchronous variant. `Calls` are the calls a background outcome's row may ask for.
 * Example: for live, `openStream: { on: "background", args: (mic) => ..., outcomes: { gotStream: ok<D>("...").row(...)
 * } }` is the background member.
 */
type HandlerOf<V, Calls extends CallOf> =
  | { readonly on: "enter"; readonly args: Builder<V>; readonly outcomes: Outcomes<FoldOutcome<V>> }
  | { readonly on: "update"; readonly args: KeyBuilder<V>; readonly outcomes: Outcomes<FoldOutcome<V>> }
  | { readonly on: "exit"; readonly args: Builder<V>; readonly outcomes: Outcomes<ExitOutcome> }
  | { readonly on: "commit"; readonly args: Builder<V>; readonly outcomes: Outcomes<CommitOutcome> }
  | { readonly on: "call"; readonly args: PassedByCaller<object>; readonly outcomes: Outcomes<CallOutcome> }
  | { readonly on: "background"; readonly args: KeyBuilder<V>; readonly outcomes: Outcomes<StepOutcome<V, Calls>> }
  | (V extends StateVariant<any, any, any, any, any, true>
      ? { readonly on: "transition"; readonly args: Builder<V>; readonly outcomes: Outcomes<FoldOutcome<V>> }
      : never)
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
 * refusal reaches the failed state's `failure` row. Example: a lamp's `lit: ok<{ watts: number }>().row((l, { watts })
 * => ({ ...l, watts }))`, and `dark: ok()` bare.
 */
type FoldOutcome<V> =
  | OutcomeWithRow<"ok", object, FoldPlace<V>, FoldPlace<V>["returns"]>
  | NotTimedOut<Bare<"ok" | "ignored", undefined> | Bare<"rejected">>;

/**
 * The outcomes of a background handler: each is a step of its own, which its row decides as a signal's row does, a
 * call of `Calls` included. One with data and a refusal need a row; without one, ok and ignored change nothing: no
 * row takes the step, which is Ignored as a signal no row takes is (SF064).
 * Example: live's `refused: rejected<{ name: string }>("...").row((mic, { name }) => microphoneState.failed(...))`.
 */
type StepOutcome<V, Calls extends CallOf> =
  | OutcomeWithRow<OutcomeKind, any, StepPlace<V>, ReducerReturn<Infer<V>, Calls>>
  | Bare<"ok" | "ignored", undefined>;

/** The outcomes of an exit handler: it folds nothing, so it answers no data, and may refuse. */
type ExitOutcome = NotTimedOut<Bare<"ok" | "ignored", undefined> | Bare<"rejected">>;

/** The outcomes of a commit handler: its step has committed, so it neither carries data nor refuses. */
type CommitOutcome = Bare<"ok" | "ignored", undefined>;

/** The outcomes of a call: they carry no data, so they fold nowhere. */
type CallOutcome = NotTimedOut<Bare<OutcomeKind, undefined>>;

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

/** The builder of an update or a background handler, which reads the node alone: its instance and its key. */
type KeyBuilder<V> = (state: Infer<V>, ctx: KeyContext) => object;

/**
 * The handlers `H` as written, held to their variant's types (see HandlerOf). `H` alone types no builder's parameters:
 * inference leaves out a function whose parameters are untyped. The intersection types them, as the variant options'
 * handlers are typed (StateTypedHandlers in state.ts).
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

/** An outcome as its ref declares it: without its row. */
type Declared<O> = O extends { readonly timeoutMs: number }
  ? TimedOutSpec
  : O extends { readonly kind: infer K extends OutcomeKind }
    ? OutcomeSpec<K, DataOf<O>>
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
 * declare the outcomes, and `rows` has one row per outcome taken. `from` is a function so that it is read after every
 * module has loaded: a state file may import another that imports it back. Example: a meter that takes live's
 * gotStream: `takes: [{ from: () => [microphoneLive.openStream], rows: { gotStream: (meter, { stream }) => ... } }]`.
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

/**
 * The rows under `outcomes` (see Rows):
 * - one for FAILURE, if the variant takes it;
 * - one for each outcome with data of its enter, update and transition handlers (see FoldRows); a missing one does not
 *   compile;
 * - one for each outcome of its background handlers (see BackgroundRows);
 * - one for each other state's outcome it takes (see OtherOutcomeRows).
 */
type OutcomeRows<V> = { readonly [FAILURE]?: FailureRow<V> } & FoldRows<V> & BackgroundRows<V> & OtherOutcomeRows<V>;

/** The names of the outcome rows the variant `V` must define: the outcomes to fold (see FoldRows) and the background
 * handlers' outcomes that need a row (see BackgroundRows). */
type RequiredOutcomeRows<V> = Folded<StepOutcomesOf<V>> | RowRequired<BackgroundOutcomesOf<V>>;

/** The row of a failure for the variant `V`, under `failure` or FAILURE: it folds what led to a failed step into
 * props, when that step enters or updates the variant. */
type FailureRow<V> = FoldRow<Infer<V>, FailureData, DefsOf<V>>;

/**
 * A row that folds an outcome's data into `next`, the instance being entered or updated, and returns props or an
 * instance of the same variant. `next` is typed as its props, as a signal row's state is. A nested element's key is
 * `ctx.key`.
 */
type FoldRow<TProps, TData, TDefs = any> = (
  next: TProps,
  data: TData,
  ctx: ReducerContext<TDefs>,
) => TProps | StateInstance<TProps>;

/**
 * The rows by which the variant `V` folds the outcomes of its enter, update and transition handlers that carry data
 * (see Folded), each a row of the outcome's data (see FoldRow). Example: for a lamp whose enter handler declares
 * `lit: ok<{ watts: number }>()`, `{ lit: FoldRow<LampProps, { watts: number }> }`; for live, none, since
 * applyEnabled's outcomes carry no data.
 */
type FoldRows<V, O = StepOutcomesOf<V>> = {
  readonly [K in keyof O as K extends Folded<O> ? K : never]: FoldRow<Infer<V>, DataOf<O[K]>, DefsOf<V>>;
};

/** The names among the outcomes `O` of an enter, update or transition handler that fold into the node: those of kind ok
 * that carry data, which only a row takes into props. Example: of `{ lit: ok<{ watts: number }>(), dark: ok(), broken:
 * rejected<{ code: number }>() }`, "lit". */
type Folded<O> = {
  [K in keyof O]: O[K] extends { readonly kind: "ok" } ? ([DataOf<O[K]>] extends [undefined] ? never : K) : never;
}[keyof O];

/**
 * The row of the variant `V` for an outcome of one of its background handlers, which takes the outcome's data. The
 * outcome is a step of its own, which the row decides as a signal's row decides (see {@link ReducerReturn}), so it may
 * move the node, a transition included. `state` is the node's instance when the outcome's step runs. Example: live's
 * row of refused is `(mic, { name }: { name: string }, ctx) => ReducerReturn<MicrophoneProps, ...>`.
 */
type BackgroundRow<V, TData> = (
  state: Infer<V>,
  data: TData,
  ctx: ReducerContext<DefsOf<V>>,
) => ReducerReturn<Infer<V>, CallsOfVariant<V>>;

/** The rows of the outcomes of the variant's background handlers: required for an outcome that carries data or
 * refuses (see RowRequired), optional for any other, which changes nothing without one. Example: for live, gotStream,
 * gotFallbackStream and refused required, nothingAsked optional. */
type BackgroundRows<V, O = BackgroundOutcomesOf<V>> = {
  readonly [K in keyof O as K extends RowRequired<O> ? K : never]: BackgroundRow<V, DataOf<O[K]>>;
} & { readonly [K in keyof O as K extends RowRequired<O> ? never : K]?: BackgroundRow<V, DataOf<O[K]>> };

/** The names among the outcomes `O` that need a row: one that carries data, which only a row takes into props, and a
 * refusal, whose meaning for the state only a row can say. Example: of openStream's outcomes, "gotStream" |
 * "gotFallbackStream" | "refused". */
type RowRequired<O> = {
  [K in keyof O]: O[K] extends { readonly kind: "rejected" } ? K : [DataOf<O[K]>] extends [undefined] ? never : K;
}[keyof O];

/**
 * The rows by which the variant `V` takes other states' outcomes, by outcome name. Under a name its state does not
 * declare, a row takes another state's outcome of that name, in the step that takes the outcome. In a state that
 * declares the name, the row takes only its own node's outcome (takeOutcome in reducers.ts).
 * - `state` is the node's instance before that step, typed as its props.
 * - The row answers as a signal's row does, except that a transition, a failed state or a call is an Error (SF056, see
 *   asNextOnly in reducers.ts).
 * Example: a level meter that shows whether the microphone has a stream takes its gotStream. It names the data's type
 * itself, since nothing ties the name to the state that declares it; OutcomeData (outcomes.ts) reads that type from the
 * handler's declaration:
 * `gotStream: (meter, data: OutcomeData<typeof microphone.live.handlers.openStream, "gotStream">) => ...`
 */
type OtherOutcomeRows<V> = {
  // The index also covers the names of the variant's background rows (see BackgroundRows), so it is typed as one, which
  // may answer a call. Its data is never: any annotation of the data fits, and without one there is nothing to read.
  // Any name may be another state's outcome, so a mistyped name compiles here. Examples:
  // - `lti` for the lamp's `lit` is still caught: lit's row is then missing, and FoldRows requires it.
  // - `nothingAskd` for live's `nothingAsked` is not: that row is optional (see RowRequired).
  readonly [name: string]: BackgroundRow<V, never>;
};

/** The outcomes the background handlers of the variant `V` declare, by outcome name, of all of them together.
 * Example: for live, openStream's four. */
type BackgroundOutcomesOf<V> = OutcomesOn<V, "background">;

/** The outcomes the enter, update and transition handlers of the variant `V` declare, by outcome name. Example: for
 * live, applyEnabled's applied, noStream and ended. */
type StepOutcomesOf<V> = OutcomesOn<V, "enter" | "update" | "transition">;

/** The outcomes the handlers of the variant `V` declared `on` one of the moments `M` declare, by outcome name, of all
 * those handlers together. Example: `OutcomesOn<live, "background">` is openStream's outcomes. */
type OutcomesOn<V, M> = UnionToIntersection<
  {
    [N in keyof HandlersOfVariant<V>]: HandlersOfVariant<V>[N] extends { readonly on: M; readonly outcomes: infer O }
      ? O
      : never;
  }[keyof HandlersOfVariant<V>]
>;

/**
 * The intersection of the members of the union `U`: `{ a: 1 } | { b: 2 }` gives `{ a: 1 } & { b: 2 }`. Each member
 * becomes the parameter of a function. Inferring one parameter type from the union of those functions gives the
 * intersection, since a parameter is contravariant.
 */
type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** The handlers the options of the variant `V` declare, by name, read from their refs. Example: for live,
 * openStream, applyEnabled and resetCanceller. */
type HandlersOfVariant<V> = V extends { readonly handlers: infer Refs }
  ? { readonly [K in keyof Refs]: SpecOf<Refs[K]> }
  : NoHandlers;

/** The calls the rows of the variant `V` may answer (see StateResult.call): each call handler it declares, by its name
 * or by its ref, with its declared arguments: by ref as declared, since the ref types the arguments at the call; by
 * name made readonly (ReadonlyDeep), since a call by name keeps them as written. Example: for live, resetCanceller as
 * "resetCanceller" and as `microphone.live.handlers.resetCanceller`, each with `{ stream }`. */
type CallsOfVariant<V> = V extends { readonly handlers: infer Refs }
  ? {
      [K in keyof Refs]: Refs[K] extends HandlerRef<string, CallSpec>
        ? CallOf<Refs[K], ArgsOf<Refs[K]>> | CallOf<K & string, ReadonlyDeep<ArgsOf<Refs[K]>>>
        : never;
    }[keyof Refs]
  : never;

/** The flow's definitions a variant's rows read siblings by (`ctx.read`); `any` when the state declared none, as the
 * microphone does. */
type DefsOf<V> = V extends StateVariant<any, any, any, any, any, any, infer D> ? D : any;

/** The facts the state of the variant `V` takes, by name (see `.facts()`). Example: for live, `{ streamEnded }`. */
type FactsOf<V> = V extends { readonly [DEF]: { readonly [FACTS]: infer F } } ? F : unknown;

/** The signals the state of the variant `V` takes, by name (see `.signals()`). Example: for live, microphoneSignals:
 * open, close, setEnabled and resetEcho. */
type ExtractSignals<V> = V extends StateVariant<any, any, infer TSignals, any, any> ? TSignals : never;
