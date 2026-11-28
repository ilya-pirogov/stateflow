/**
 * The types that decide which rows defineFlow takes for a variant, and the type of each: the reducers of its signals
 * and facts, the rows that fold its handlers' outcomes with data, the rows of its background handlers' outcomes, which
 * of them are required, the rows by which it takes other states' outcomes, and its row of FAILURE. Types only.
 */
import type { CallSpec, DataOf, HandlerRef } from "./outcomes";
import type { ReducerContext, SignalReducers } from "./signal";
import type { FailureData, NoHandlers, ReducerReturn, StateInstance, StateVariant } from "./state";
import type { DEF, FACTS, FAILURE, HANDLERS } from "./symbols";
import type { Infer } from "./utils";

/**
 * The rows of the variant `V`, by who sends what: `signals`, the reducers of the signals its state takes; `facts`, of
 * the facts it takes; `outcomes`, its rows of outcomes (see OutcomeRows), required when the variant must define one.
 */
export type Rows<V> = {
  readonly signals?: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallIdsOf<V>>;
  readonly facts?: SignalReducers<Infer<V>, FactsOf<V>, DefsOf<V>, CallIdsOf<V>>;
} & ([RequiredOutcomeRows<V>] extends [never]
  ? { readonly outcomes?: OutcomeRows<V> }
  : { readonly outcomes: OutcomeRows<V> });

/** The rows under `outcomes` (see Rows): one for FAILURE if the variant takes it; one for each outcome with data of its
 * enter, update and transition handlers (see FoldRows), a missing one does not compile; one for each outcome of its
 * background handlers (see BackgroundRows); and one for each other state's outcome it takes. */
type OutcomeRows<V> = { readonly [FAILURE]?: FailureRow<V> } & FoldRows<V> & BackgroundRows<V> & OtherOutcomeRows<V>;

/** The names of the outcome rows the variant `V` must define: the outcomes to fold (see FoldRows) and the background
 * handlers' outcomes that need a row (see BackgroundRows). */
type RequiredOutcomeRows<V> = Folded<StepOutcomesOf<V>> | RowRequired<BackgroundOutcomesOf<V>>;

/** The row of FAILURE for the variant `V`: it folds what led to a failure into props. */
type FailureRow<V> = FoldRow<Infer<V>, FailureData, DefsOf<V>>;

/**
 * A row that folds an outcome's data into `next`, the instance being entered or updated (typed as its props, as a
 * signal reducer's state is), and returns props or an instance of the same variant. A nested element's key is
 * `ctx.key`.
 */
type FoldRow<TProps, TData, TDefs = any> = (
  next: TProps,
  data: TData,
  ctx: ReducerContext<TDefs>,
) => TProps | StateInstance<TProps>;

/** The rows by which the variant `V` folds the outcomes of its enter, update and transition handlers that carry data
 * (see Folded), each a row of the outcome's data (see FoldRow). */
type FoldRows<V, O = StepOutcomesOf<V>> = {
  readonly [K in keyof O as K extends Folded<O> ? K : never]: FoldRow<Infer<V>, DataOf<O[K]>, DefsOf<V>>;
};

/** The names among the outcomes `O` of an enter, update or transition handler that fold into the node: those of kind ok
 * that carry data, which only a row takes into props. */
type Folded<O> = {
  [K in keyof O]: O[K] extends { readonly kind: "ok" } ? ([DataOf<O[K]>] extends [undefined] ? never : K) : never;
}[keyof O];

/**
 * The row of the variant `V` for an outcome of one of its background handlers, which takes the outcome's data: the
 * outcome is a step of its own, which the row decides as a signal's reducer decides (see {@link ReducerReturn}), so it
 * may move the node, a transition included. `state` is the node's instance when the outcome's step runs.
 */
type BackgroundRow<V, TData> = (
  state: Infer<V>,
  data: TData,
  ctx: ReducerContext<DefsOf<V>>,
) => ReducerReturn<Infer<V>, CallIdsOf<V>>;

/** The rows of the outcomes of the variant's background handlers: required for an outcome that carries data or
 * refuses (see RowRequired), optional for any other, which changes nothing without one. */
type BackgroundRows<V, O = BackgroundOutcomesOf<V>> = {
  readonly [K in keyof O as K extends RowRequired<O> ? K : never]: BackgroundRow<V, DataOf<O[K]>>;
} & { readonly [K in keyof O as K extends RowRequired<O> ? never : K]?: BackgroundRow<V, DataOf<O[K]>> };

/** The names among the outcomes `O` that need a row: one that carries data, which only a row takes into props, and a
 * refusal, whose meaning for the state only a row can say. */
type RowRequired<O> = {
  [K in keyof O]: O[K] extends { readonly kind: "rejected" } ? K : [DataOf<O[K]>] extends [undefined] ? never : K;
}[keyof O];

/**
 * The rows by which the variant `V` takes other states' outcomes, by outcome name: under a name the variant does not
 * declare, a row that takes another state's outcome of that name, in the step the outcome folds in. `state` is the
 * node's instance before that step, typed as its props, and the row answers as a signal reducer does, except that a
 * transition, a failed or a call is an Error (SF056, see asNextOnly in reducers.ts).
 */
type OtherOutcomeRows<V> = {
  // The index also covers the names of the variant's background rows (see BackgroundRows), so it is typed as one, which
  // may answer a call. The data is never, since nothing ties a name to the state that declares it: the row annotates
  // the type the declaring handler's outcome carries (any annotation fits, and without one there is nothing to read).
  readonly [name: string]: BackgroundRow<V, never>;
};

/** The outcomes the background handlers of the variant `V` declare, by outcome name, of all of them together. */
type BackgroundOutcomesOf<V> = OutcomesOn<V, "background">;

/** The outcomes the enter, update and transition handlers of the variant `V` declare, by outcome name. */
type StepOutcomesOf<V> = OutcomesOn<V, "enter" | "update" | "transition">;

/** The outcomes the handlers of the variant `V` declared `on` one of the moments `M` declare, by outcome name, of all
 * those handlers together. */
type OutcomesOn<V, M> = UnionToIntersection<
  {
    [N in keyof HandlersOfVariant<V>]: HandlersOfVariant<V>[N] extends { readonly on: M; readonly outcomes: infer O }
      ? O
      : never;
  }[keyof HandlersOfVariant<V>]
>;

/**
 * The intersection of the members of the union `U`. Each member becomes the parameter of a function, and inferring one
 * parameter type from the union of those functions gives the intersection, since a parameter is contravariant.
 */
type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** The handlers the variant `V` declares, by name. */
type HandlersOfVariant<V> = V extends { readonly [HANDLERS]: infer H } ? H : NoHandlers;

/** The ids of the call handlers the variant `V` declares: the calls its rows may answer (see StateResult.call). Each
 * is read from the type of the handler's ref, `<state>.<variant>.<name>`. */
type CallIdsOf<V> = V extends { readonly handlers: infer Refs }
  ? {
      [K in keyof Refs]: Refs[K] extends HandlerRef<infer Id, CallSpec> ? Id : never;
    }[keyof Refs]
  : never;

/** The flow's definitions a variant's reducers read siblings by (`ctx.read`); `any` when the state declared none. */
type DefsOf<V> = V extends StateVariant<any, any, any, any, any, any, infer D> ? D : any;

/** The facts the state of the variant `V` takes, by name (see `.facts()`). */
type FactsOf<V> = V extends { readonly [DEF]: { readonly [FACTS]: infer F } } ? F : unknown;

/** The signals the state of the variant `V` takes, by name (see `.signals()`). */
type ExtractSignals<V> = V extends StateVariant<any, any, infer TSignals, any, any> ? TSignals : never;
