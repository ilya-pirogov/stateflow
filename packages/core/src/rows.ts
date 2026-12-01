/**
 * The types that decide which rows defineFlow takes for a variant, and the type of each. Types only. A variant's
 * rows:
 * - the rows of its signals and facts;
 * - the rows that fold its handlers' outcomes with data;
 * - the rows of its background handlers' outcomes;
 * - the rows by which it takes other states' outcomes;
 * - its row of FAILURE.
 * The types also say which rows are required.
 *
 * Its words, defined at the top of index.ts: a row, fold, a step, a background handler. FAILURE is in symbols.ts,
 * BackgroundSpec in outcomes.ts.
 *
 * The examples below use the microphone of examples/microphone. Its variant live declares a background handler,
 * openStream (gotStream and gotFallbackStream with data, nothingAsked ignored, refused rejected with data), an update
 * handler, applyEnabled (applied, noStream and ended, none of them with data), and a call, resetCanceller.
 */
import type { ArgsOf, CallSpec, DataOf, HandlerRef } from "./outcomes";
import type { CallOf } from "./result";
import type { ReducerContext, SignalReducers } from "./signal";
import type { FailureData, NoHandlers, ReducerReturn, StateInstance, StateVariant } from "./state";
import type { DEF, FACTS, FAILURE, HANDLERS } from "./symbols";
import type { Infer } from "./utils";

/**
 * The rows of the variant `V`, by who sends what:
 * - `signals`, the rows of the signals its state takes;
 * - `facts`, the rows of the facts it takes;
 * - `outcomes`, its rows of outcomes (see OutcomeRows), required when the variant must define one.
 * Example: for live, `outcomes` is required, since openStream's gotStream carries data.
 */
export type Rows<V> = {
  readonly signals?: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallsOfVariant<V>>;
  readonly facts?: SignalReducers<Infer<V>, FactsOf<V>, DefsOf<V>, CallsOfVariant<V>>;
} & ([RequiredOutcomeRows<V>] extends [never]
  ? { readonly outcomes?: OutcomeRows<V> }
  : { readonly outcomes: OutcomeRows<V> });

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

/** The row of FAILURE for the variant `V`: it folds what led to a failure into props. */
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

/** The handlers the variant `V` declares, by name. Example: for live, openStream, applyEnabled and resetCanceller. */
type HandlersOfVariant<V> = V extends { readonly [HANDLERS]: infer H } ? H : NoHandlers;

/** The calls the rows of the variant `V` may answer (see StateResult.call): each call handler it declares, by its name
 * or by its ref, with its declared arguments. Example: for live, resetCanceller as "resetCanceller" and as
 * `microphone.live.handlers.resetCanceller`, each with `{ stream }`. */
type CallsOfVariant<V> = V extends { readonly handlers: infer Refs }
  ? {
      [K in keyof Refs]: Refs[K] extends HandlerRef<string, CallSpec>
        ? CallOf<Refs[K], ArgsOf<Refs[K]>> | CallOf<K & string, ArgsOf<Refs[K]>>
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
