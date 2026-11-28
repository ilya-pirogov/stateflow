/**
 * Contains tools for defining states
 *
 * @example ```ts
 *
 * const audio = defineState<{volume: number}>()
 *   .name("audio")
 *   .signals(signals)
 *   .variant("unmuted", { initial: true })
 *   .variant("muted")
 *   .variant("forbidden")
 *   .stringRepr(s => `vol=${s.volume}`)
 *   .build();
 *
 * defineFlow(audio.unmuted, {
 *   mute: (s) => audio.muted(s),
 *   volume: (s, args) => audio.unmuted({ volume: args.volume }),
 * });
 *
 * defineFlow(audio.muted, {
 *   unmute: (s) => audio.unmuted(s),
 * });
 *
 * defineFlow(audio.forbidden, {
 *   unmute: (s) => StateResult.rejected("not allowed"),
 *   mute: (s) => StateResult.rejected("not allowed"),
 *   userInteraction: (s) => s.volume > 0 ? audio.unmuted(s) : audio.muted(s),
 * });
 *
 * ```
 */

import { definitionOf, emptyItems, type Items, isItems } from "./collections";
import type { DataOf, HandlerRef, HandlerSpec, HandlerSpecs, TimedOutSpec } from "./outcomes";
import { type HandlerResult, namedResult, type StateResult } from "./result";
import { sealProps } from "./seal-props";
import type { ReducerContext, SignalReducers } from "./signal";
import {
  DEF,
  EVENTS,
  FACTS,
  type FAILURE,
  HANDLERS,
  HOLDS,
  IS_ASYNC,
  IS_INITIAL,
  IS_TRANSITIONAL,
  PARSER,
  RESULT_REDUCERS,
  SIGNAL_REDUCERS,
  SIGNALS,
  SNAPSHOT,
  STRING_REPR,
  VARIANT,
  type VARIANT_ID,
} from "./symbols";
import { declaredTree } from "./tree";
import { type Infer, isPlainObject, StateFlowError, serializeDebug } from "./utils";

//#region Helper Types

type ExtractSignals<T> =
  T extends StateDefinition<any, "", infer TSignals, any, any>
    ? TSignals
    : T extends StateVariant<any, "", infer TSignals, any, any, any>
      ? TSignals
      : never;

type ExtractName<T> =
  T extends StateDefinition<infer _TProps, infer _TVariants, infer _TSignals, infer TName, infer _TResults>
    ? [TName] extends [""]
      ? never
      : TName
    : T extends StateVariant<
          infer _TProps,
          infer _TVariants,
          infer _TSignals,
          infer TName,
          infer _TVariant,
          infer _TResults
        >
      ? [TName] extends [""]
        ? never
        : TName
      : never;

export type ArrayToRecord<T extends readonly unknown[]> = {
  [K in T[number] as ExtractName<K>]: Readonly<Infer<K>>;
};

/** What a signal reducer may return: props or an instance of its own state bare, or a StateResult; `TCallId`, the ids
 * of the call handlers of the reducer's variant, admits a StateResult.call of one of them. */
export type ReducerReturn<TProps, TCallId extends string = never> =
  | TProps
  | StateInstance<TProps>
  | StateResult<TCallId>;

type Parser<T> = (val: object) => T;

type StringRepr<TProps, TVariants extends PropertyKey, TSignals> = (
  val: StateInstance<TProps, TVariants, TSignals>,
) => string;

/** A flow's state instances by state name: a handler's `snapshot` argument, and what a reducer's ctx carries. */
export type FlowSnapshot = Readonly<Record<string, StateInstance>>;

/** A variant's named results: result name -> the type of its data, which its parser returns. */
type ResultTypes = Record<string, unknown>;

/** The named results of a variant that declares none. */
type NoResults = Record<never, never>;

/** The named results the definition's results map `TResults` declares for the variant `TVariant`. */
type ResultTypesOf<TResults, TVariant> = TVariant extends keyof TResults
  ? TResults[TVariant] extends ResultTypes
    ? TResults[TVariant]
    : NoResults
  : NoResults;

/**
 * A result reducer: folds a named result's data into `next`, the instance being entered or updated (typed as its
 * props, as a signal reducer's state is), and returns props or an instance of the same variant. A nested element's key
 * is `ctx.key`.
 */
export type ResultReducer<TProps, TData, TDefs = any> = (
  next: TProps,
  data: TData,
  ctx: ReducerContext<TDefs>,
) => TProps | StateInstance<TProps>;

/**
 * The result reducers by which the variant `V` takes other states' named results, by result name: under a name the
 * variant does not declare, a reducer by which it takes another state's named result of that name, in the step the
 * result folds in. `state` is the node's instance before that step, typed as its props, and the reducer answers as a
 * signal reducer does, but with no transition and no failed. The data is typed never: the reducer annotates the type
 * the declaring state's parser returns (any annotation fits, and without one there is nothing to read), since nothing
 * ties a name to the state that declares it.
 */
type OtherResultReducers<V> = {
  // The index also covers the variant's work rows (see WorkRows), which may answer a call, so a call of the variant
  // types here too; a row of another state's result that answers one is an Error (SF056).
  readonly [name: string]: (
    state: Infer<V>,
    data: never,
    ctx: ReducerContext<DefsOf<V>>,
  ) => ReducerReturn<Infer<V>, CallIdsOf<V>>;
};

/** The flow's definitions a variant's reducers read siblings by (`ctx.read`); `any` when the state declared none. */
type DefsOf<V> = V extends StateVariant<any, any, any, any, any, any, any, infer D> ? D : any;

/**
 * The data of the FAILURE result: what led to the failed step. `kind` says how the failure came about:
 * - `rejected`: the refusal of the step, of a transition's work or of its end step was a Rejected, which a handler
 *   returned; `reason` is its message, and there is no `error`. When a declared handler answered it, `outcome` is the
 *   name of that outcome.
 * - `error`: that refusal was an Error: a handler threw or returned one, or a named result did not fold; `reason` is
 *   the error's message, and `error` the Error, an AggregateError when two Errors merged.
 * - `timeout`: a transition's work outlasted its timeoutMs; `error` is the TransitionAborted of kind timeout, which is
 *   also the reason of the transition's signal, and `reason` its message.
 * - `aborted`: an accepted abort's own step was refused, and the failed step ends the transition it aborted in that
 *   transition's failed; `reason` and `error` are the refusal's, as for `rejected` and `error`.
 *
 * `data` is a frozen shallow copy of the record a handler gave with its Rejected (see HandlerResult.rejected), or of a
 * declared rejected outcome's data, when the refusal is one that carries data: of kind `rejected`, or `aborted` when the
 * abort's step was refused that way. Of two refusals that merged, the earlier Rejected's, and its `outcome`; none when an
 * Error won. The keys `outcome` and `data` are absent, not undefined, when there is none, so the object's keys are then
 * kind, reason and error.
 */
export type FailureData = {
  kind: "rejected" | "error" | "timeout" | "aborted";
  reason?: string;
  error?: unknown;
  outcome?: string;
  data?: Readonly<Record<string, unknown>>;
};

/** The handlers of a variant that declares none. */
type NoHandlers = Record<never, never>;

/**
 * What `.holds()` names for a prop: the held state's definition, or a function that returns it, for a definition that
 * does not exist yet where `.holds()` is called: the state itself, or a state that holds it.
 */
type Held = AnyDefinition | (() => AnyDefinition);

/**
 * Whether a state whose props are `TProps` may declare that its prop `K` holds the definition `D`: when `K` is one of
 * its props, typed as an instance of `D`, its Items, null or undefined. `unknown` when it may; otherwise an object type
 * whose member no definition has, so the argument of `.holds()` fails to type-check and the member's string shows in
 * the compiler's message.
 */
type HoldsFits<TProps, K, D> = K extends keyof TProps
  ? [TProps[K]] extends [InstanceOf<D> | Items<D, any> | null | undefined]
    ? unknown
    : { readonly heldType: "this prop's type is not the held state, its Items or null" }
  : { readonly heldProp: "this state has no such prop" };

/** Type-only: the key of the payload in an {@link EventRef}'s type. No object holds it at run time. */
declare const PAYLOAD: unique symbol;

/**
 * A declared event as code names it, `state.events.<name>`, which `listen()` takes; its id, `<state>.<name>`, names it
 * in the log. `P` is the payload its builder returns.
 */
export interface EventRef<P = unknown> {
  readonly id: string;
  readonly [PAYLOAD]?: P;
}

/**
 * The builder of a declared event (see `.events()`): from a node of the state as the last delivery point found it and
 * as this one finds it, each undefined where the node held no instance of the state, and the same instance where the
 * node did not change, the payload to deliver, or undefined for none. A payload is never null, so that null is not
 * mistaken for none.
 */
type EventBuilder<TInstance, TDefs = any> = (
  before: TInstance | undefined,
  after: TInstance | undefined,
  ctx: EventContext<TDefs>,
) => NonNullable<unknown> | undefined;

/** What an event's builder reads besides its node. */
export interface EventContext<TDefs = any> {
  /** The node's key in its parent's Items; undefined at the top level and for a single nested state. */
  readonly key: unknown;
  /** A top-level state of the flow by its name, as the last delivery point found it and as this one finds it; typed as
   * a reducer's `ctx.read` is. */
  read<K extends keyof TDefs & string>(
    name: K,
  ): {
    readonly before: 0 extends 1 & TDefs ? StateInstance : InstanceOf<TDefs[K]>;
    readonly after: 0 extends 1 & TDefs ? StateInstance : InstanceOf<TDefs[K]>;
  };
}

/** The handlers the definition's handlers map `THandlers` declares for the variant `TVariant`. */
type HandlersOf<THandlers, TVariant extends PropertyKey> = THandlers extends {
  readonly [P in TVariant]: infer H extends HandlerSpecs;
}
  ? H
  : NoHandlers;

//#endregion

//#region State Types

/**
 * Whether the variant `TVariant` of a definition whose asynchronous variants are `TAsync` is asynchronous. A
 * definition type that names no set of them (`TAsync` is `string`, the default) leaves it `boolean`, so every built
 * definition fits such a type.
 */
type IsAsync<TAsync extends string, TVariant> = string extends TAsync
  ? boolean
  : TVariant extends TAsync
    ? true
    : false;

/**
 * Represents a state type. Contains all possible
 * state values as a hashmap
 */
export type StateDefinition<
  TProps = any,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
  TName extends string = "",
  TResults = NoResults,
  // The names of the variants declared with { async: true }.
  TAsync extends string = string,
  // The flow's definitions by state name, which the reducers read siblings by (defineState<Props, Defs>()).
  TDefs = any,
  // The declared handlers of each variant, by variant name.
  THandlers = NoHandlers,
  // The facts the state takes, by name (see .facts()).
  TFacts = unknown,
  // The builders of the state's declared events, by name (see .events()).
  TEvents = Record<never, never>,
> = {
  /** This state's instance in a snapshot, or in the snapshot a reducer's ctx carries: `power(ctx)`. */
  (snapshotOrCtx: unknown): StateInstance<TProps, TVariants, TSignals, TName>;
  /**
   * An empty {@link Items} of this state's instances: a map, or with `key` a set keyed by each element. A prop
   * that holds it holds nested states.
   */
  items<K = string>(options?: {
    key: (item: StateInstance<TProps, TVariants, TSignals>) => K;
  }): Items<StateDefinition<TProps, TVariants, TSignals, TName, TResults, TAsync, TDefs, THandlers, TFacts>, K>;
  readonly [Symbol.toStringTag]: TName;
  readonly [SIGNALS]: TSignals;
  readonly [FACTS]: TFacts;
  /** By prop, a function that returns the definition whose nested states the prop holds (see `.holds()`); absent when
   * the state declares nothing it holds. */
  // AnyDefinition written out: the alias names this type, and TypeScript reports a definition type of ten parameters
  // that refers to it through that alias as circular.
  readonly [HOLDS]?: Readonly<Record<string, () => StateDefinition<any, never, any, any>>>;
  readonly [PARSER]: Parser<TProps>;
  readonly [STRING_REPR]: StringRepr<TProps, TVariants, TSignals>;
  /** The builders of its declared events, by name (see `.events()`). */
  readonly [EVENTS]: Readonly<Record<string, EventBuilder<StateInstance>>>;
  /** One ref per declared event, by name: what `listen()` takes, typed by the payload its builder returns. */
  readonly events: {
    readonly [K in keyof TEvents]: TEvents[K] extends (...args: never[]) => infer P
      ? EventRef<Exclude<P, undefined>>
      : never;
  };
} & {
  readonly [K in TVariants]: StateVariant<
    TProps,
    TVariants,
    TSignals,
    TName,
    K & string,
    ResultTypesOf<TResults, K>,
    IsAsync<TAsync, K>,
    TDefs,
    HandlersOf<THandlers, K>,
    TFacts
  >;
};

/**
 * Represents one of possible value for the state
 * Can be constructed by calling it as a function
 */
export type StateVariant<
  TProps = any,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
  // `string`, not "", by default: the variant id below is then any "<state>.<variant>", which every variant's is.
  TName extends string = string,
  TVariant extends string = string,
  TResults extends ResultTypes = NoResults,
  // true for a variant declared with { async: true }, false for any other; `boolean` for a variant of any kind.
  TAsync extends boolean = boolean,
  // The flow's definitions by state name, which the reducers read siblings by (defineState<Props, Defs>()).
  TDefs = any,
  // The handlers the variant declares, by name.
  THandlers extends HandlerSpecs = NoHandlers,
  // The facts its state takes, by name.
  TFacts = unknown,
> = {
  readonly [Symbol.toStringTag]: string;
  // StateDefinition's defaults up to its last parameter, the facts.
  readonly [DEF]: StateDefinition<TProps, "", TSignals, TName, NoResults, string, any, NoHandlers, TFacts>;
  readonly [SIGNAL_REDUCERS]: SignalReducers<TProps, TSignals, TDefs>;
  readonly [RESULT_REDUCERS]: Partial<
    { readonly [K in keyof TResults]: ResultReducer<TProps, TResults[K], TDefs> } & {
      readonly [FAILURE]: ResultReducer<TProps, FailureData, TDefs>;
    }
  >;
  readonly [IS_INITIAL]: boolean;
  readonly [IS_TRANSITIONAL]: boolean;
  readonly [IS_ASYNC]: TAsync;
  /**
   * One factory per named result the variant declares: it runs the result's parser on `data` now, so invalid
   * data throws (inside a handler, as that handler's throw), and returns a named result that only this variant's
   * handlers may return.
   */
  readonly results: { readonly [K in keyof TResults]: (data: TResults[K]) => HandlerResult<`${TName}.${TVariant}`> };
  /** Type-only: "<state>.<variant>", which ties the named results above to this variant's handlers. */
  readonly [VARIANT_ID]?: `${TName}.${TVariant}`;
  /** The declarations of the handlers the variant declares, by name. */
  readonly [HANDLERS]: THandlers;
  /** One ref per handler the variant declares, by name: what code registers its implementation by and names it by. */
  readonly handlers: {
    readonly [K in keyof THandlers & string]: HandlerRef<`${TName}.${TVariant}.${K}`, THandlers[K]>;
  };

  (props: TProps): StateInstance<TProps, TVariants, TSignals, TName>;
};

/** Any built variant: the type parameter of every function that takes one and types its handlers by it. */
export type AnyVariant = StateVariant;

/** Any built variant declared with `{ async: true }`: the variant a transition handler takes. */
export type AsyncVariant = StateVariant<any, string, unknown, string, string, NoResults, true>;

/** The instance type of a variant: what calling it returns. */
export type InstanceOfVariant<V> = V extends (props: any) => infer I ? I : never;

/** The id "<state>.<variant>" of a variant; a named result of that variant carries it in its type. */
export type VariantId<V> = V extends { readonly [VARIANT_ID]?: infer I } ? Extract<I, string> : never;

/**
 * Represents an instance of specific state.
 * Contains all required props. The state's name, `TName`, is part of the type, through the variant, so instances of
 * two states with the same props are not of one type.
 */
export type StateInstance<
  TProps = unknown,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
  // `string`, as for StateVariant: the variant below then has an id that any concrete variant's overlaps.
  TName extends string = string,
> = {
  readonly [Symbol.toStringTag]: string;
  readonly [VARIANT]: StateVariant<TProps, TVariants, TSignals, TName>;
} & {
  readonly [K in keyof TProps]: TProps[K];
};

/** Any state definition: `never` variants leave the per-variant members out of the type, so every built
 * definition fits it; with `any` they would form a string index signature that no built definition has. */
export type AnyDefinition = StateDefinition<any, never, any, any>;

/** The instance type of a definition: `type Transport = InstanceOf<typeof transport>`. */
export type InstanceOf<TDef> = TDef extends (snapshotOrCtx: unknown) => infer I ? I : never;

//#endregion

//#region Helper Functions

export function isState(state: unknown): state is StateInstance {
  return typeof state === "object" && state != null && VARIANT in state;
}

/** Tells a state variant, a function one of a definition's variants is, from any other value. */
export function isVariant(value: unknown): value is StateVariant {
  return typeof value === "function" && DEF in value;
}

export function isStateDef(obj: unknown): obj is StateDefinition {
  return obj != null && typeof obj === "function" && SIGNALS in obj;
}

export function stateVar<T>(obj: StateInstance<T> | T): StateVariant<T> {
  if (obj == null || typeof obj !== "object" || !(VARIANT in obj)) {
    throw new StateFlowError("SF080", "Not a state");
  }

  return obj[VARIANT] as StateVariant<T>;
}

export function getInitialState<TProps>(def: StateDefinition<TProps>): StateVariant<TProps> {
  const svar = Object.values(def).find((x) => x[IS_INITIAL]);
  if (svar == null) {
    throw new StateFlowError("SF081", "Initial state variant not found");
  }
  return svar;
}

export function getName<T extends StateDefinition>(def: T): ExtractName<T> {
  return def[Symbol.toStringTag] as ExtractName<T>;
}

//#endregion

/**
 * Builds a new immutable state instance of `value` from `props`: the parser, sealProps, then {@link instantiate}.
 *
 * @throws StateFlowError when the parser returns anything but a plain object (prototype Object.prototype or null):
 *   the engine rebuilds a node by copying its props without running a constructor, so a class instance would lose
 *   its private fields there.
 */
function factory<TProps, TVariants extends PropertyKey, TSignals>(
  value: StateVariant<TProps, TVariants, TSignals>,
  props: TProps | StateInstance<TProps, TVariants, TSignals>,
): StateInstance<TProps, TVariants, TSignals> {
  const inst: unknown = value[DEF][PARSER](props as object);
  if (!isPlainObject(inst)) {
    throw new StateFlowError(
      "SF082",
      `${String(value)}: the parser returned something other than a plain object (prototype Object.prototype or null); ` +
        "the engine copies props without a constructor when it rebuilds a node",
    );
  }
  sealProps(inst); // deep-freeze plain data / accept immutable-value-like / skip Boxes / verdict on live instances
  checkHolds(value, inst);
  return instantiate(value, inst) as StateInstance<TProps, TVariants, TSignals>;
}

/**
 * Throws when `props`, which `variant`'s parser returned, hold a nested state or an Items where the definition's
 * `.holds()` does not declare its definition: in a prop it leaves out, or of another definition than the one it names
 * there. A definition that declares nothing it holds is not checked. An Items is checked by its definition, not item by
 * item, since with() takes only instances of that definition.
 */
function checkHolds(variant: AnyVariant, props: object): void {
  const holds = variant[DEF][HOLDS];
  if (holds === undefined) {
    return;
  }
  for (const prop of Object.keys(props)) {
    // A getter is a value the parser derived; the engine never calls it, so it holds no node.
    const value: unknown = Object.getOwnPropertyDescriptor(props, prop)?.value;
    const held = isState(value) ? value[VARIANT][DEF] : isItems(value) ? definitionOf(value) : undefined;
    // Called only here: it may return a definition not built yet when the instance is.
    if (held !== undefined && held !== holds[prop]?.()) {
      const declared = holds[prop];
      throw new StateFlowError(
        "SF102",
        `${String(variant)}: ${prop} holds ${String(held)}; ` +
          `${String(variant[DEF])} declares ${declared === undefined ? "none" : String(declared())} there`,
      );
    }
  }
}

/**
 * Makes `props`, which passed the parser and sealProps, an instance of `variant`: gives it the variant and its
 * string form, and freezes it. The factory ends with it, and the engine's rebuild of a node whose nested states
 * changed calls it directly, so a rebuild runs no user code: no parser, which could throw where a step has no
 * branch for it.
 */
export function instantiate(variant: StateVariant, props: object): StateInstance {
  const name = String(variant);
  Object.defineProperties(props, {
    [Symbol.toStringTag]: { value: name, writable: false, configurable: false, enumerable: false },
    [Symbol.toPrimitive]: {
      value: () => `${name}(${variant[DEF][STRING_REPR](props as StateInstance)})`,
      writable: false,
      configurable: false,
      enumerable: false,
    },
    [VARIANT]: { value: variant, writable: false, configurable: false, enumerable: false },
  });
  return Object.freeze(props) as StateInstance;
}

/** What a state definition does when called: its instance in a snapshot, or in the snapshot a reducer's ctx carries. */
function extract(def: AnyDefinition, snapshotOrCtx: unknown): StateInstance {
  const name = def[Symbol.toStringTag];
  // A reducer's ctx carries its snapshot under a symbol rather than holding the states itself, so no state name
  // clashes with ctx's own keys.
  const snapshot =
    typeof snapshotOrCtx === "object" && snapshotOrCtx != null && SNAPSHOT in snapshotOrCtx
      ? snapshotOrCtx[SNAPSHOT]
      : snapshotOrCtx;
  if (snapshot == null || typeof snapshot !== "object" || !(name in snapshot)) {
    throw new StateFlowError("SF083", "State Flow object not found");
  }
  const state: unknown = Reflect.get(snapshot, name);
  // Two definitions may share a name; only an instance of this one is its state.
  if (!isState(state) || state[VARIANT][DEF] !== def) {
    throw new StateFlowError("SF084", `State not found: ${name}`);
  }

  return state;
}

/** A variant's named results by name: each the parser of its data. */
type ResultParsers<TResults extends ResultTypes> = { readonly [K in keyof TResults]: (data: unknown) => TResults[K] };

/** Options of a variant (see `variant()` of the state builder). */
interface VariantOptions<TResults extends ResultTypes, TAsync extends boolean, THandlers> {
  /** The variant applyFlow starts the state in; one per state. */
  initial?: boolean;
  /**
   * A variant the engine commits only as the temp of a declared transition, at the top level or nested: a reducer's
   * answer that would leave a node in it is an Error, so the node leaves it when the transition ends, to next, to
   * failed, or by an abort reducer; only a string form that throws while the failed end is logged stops that commit
   * and leaves it there. Its reducers are the abort reducers of the transitions that pass through it. Its entry is
   * synchronous. Not with `initial`.
   */
  transitional?: boolean;
  /**
   * A variant whose entry waits for the world: a node enters it only as the next of a declared transition, whose
   * work is the variant's transition handlers. An ok answer, a temp or a failed that enters it, and an initial
   * snapshot that holds it, are Errors. Only an asynchronous variant takes transition handlers. Not with `initial`
   * or `transitional`.
   */
  async?: TAsync;
  /**
   * Named results: name -> the parser of its data, `(data: unknown) => T`. build() puts a factory per name on
   * the variant's `results`, and defineFlow takes a result reducer per name that folds the data into props. Every
   * other state with a result reducer of a name takes the result too, so applyFlow throws when another definition of
   * the flow declares the same name.
   */
  results?: ResultParsers<TResults>;
  /**
   * The handlers the variant declares, by name, each `{ on, args, outcomes }`: when it runs, how its arguments are
   * built, and what it may answer (see HandlerSpec). The engine calls the implementation registered for it (see
   * StateManager.addHandler) with what `args(instance, ctx)` builds, in reducer scope, from the node's instance and a
   * reducer's ctx, so a builder reads the instance and the snapshot and nothing else, and a Box.deref there throws.
   *
   * `on: "enter"`, `"update"` and `"exit"` run in the step's phase of that name, before the handlers of that kind an
   * adder registered, with the instance such a handler gets (the one left, for an exit) and the snapshot the step
   * prepared. A declared update handler runs only when its arguments changed (see HandlerSpec). An ok outcome with
   * data is a named result of the variant under the outcome's name, which the variant's row of that name folds (see
   * defineFlow) and which every other state with a row of that name takes; a rejected outcome refuses the step, and the
   * failed step's FAILURE gets its name and its data (see FailureData); an ignored outcome, or an ok one without data,
   * changes nothing. `on: "commit"` runs where a commit handler runs, before those,
   * with the committed instance and snapshot; its outcome is logged.
   *
   * `on: "transition"`, only on an asynchronous variant, is part of a declared transition's work (see HandlerSpec).
   *
   * `{ on: "background", args, outcomes }` declares a background handler, which runs while the target's lock is free.
   * It starts once a step that enters the variant at a node has committed, still inside that step, so its synchronous
   * part may not dispatch to or dispose the target: `args(instance, ctx)` builds its arguments from the committed
   * instance, in reducer scope, and the implementation registered for it (see StateManager.addHandler) gets them with
   * its AbortSignal. A background handler with no implementation does not start, and nothing starts for an initial or
   * a start instance, which no step entered. The node stays in the variant and takes signals meanwhile. A step that
   * gives the node another instance of the variant keeps the handler running while the builder makes the same
   * arguments from the instance before, on the snapshot the step started from, and from the new one, on what it
   * committed (compared as an update handler's are); when they differ, the run is aborted and the handler starts again
   * with the new arguments, and when the builder throws, the run is aborted and the new start records the throw. It
   * runs once per entry: once it answered or threw, another instance of the variant does not start it again. A step
   * that leaves the variant at the node aborts the run, and so does disposeFlow; an answer after an abort is dropped.
   * A `timedOut(ms)` among the outcomes is answered by the engine when the handler has not answered within `ms`, and
   * its signal then aborts; the implementation's answer after that is dropped. Otherwise the answer is a step of its
   * own, decided by the variant's row of the outcome's name and by other states' rows of that name (see defineFlow),
   * and the `done()` of the send whose step started the handler waits for it. The DisposableBoxes of an answer's data
   * that no committed state holds afterwards are disposed.
   *
   * `{ on: "call", args: passedByCaller<A>(), outcomes }` declares a call, which runs only when a row of the variant
   * answers `StateResult.call(ref, args)` with arguments of type `A` (see StateResult.call).
   */
  handlers?: THandlers;
}

/** One `.variant()` call: the variant's name, its flags, the parsers of its named results, and its handlers. */
type VariantSpec<TVariants> = {
  name: TVariants;
  isInitial: boolean;
  isTransitional: boolean;
  isAsync: boolean;
  results: ResultParsers<ResultTypes>;
  handlers: HandlerSpecs;
};

class StateBuilder<
  TProps,
  TVariants extends PropertyKey,
  TSignals,
  TName extends string,
  TResults,
  // The names of the variants added with { async: true }.
  TAsync extends string,
  // The flow's definitions by state name, which the reducers read siblings by (see defineState).
  TDefs = any,
  // The declared handlers of each variant, by variant name.
  THandlers = NoHandlers,
  // The facts the state takes, by name.
  TFacts = unknown,
  // The builders of the state's declared events, by name.
  TEvents = Record<never, never>,
> {
  #signals?: TSignals;

  #facts?: TFacts;

  readonly #variants: Array<VariantSpec<TVariants>> = [];

  #holds?: Readonly<Record<string, () => AnyDefinition>>;

  #events: Readonly<Record<string, EventBuilder<any>>> = {};

  #parser: Parser<TProps> = (v: object) => ({ ...v }) as TProps;

  #stringRepr: StringRepr<TProps, TVariants, TSignals> = (v) => serializeDebug(v);

  #name: TName = "" as TName;

  name<TNewName extends string>(
    name: TNewName,
  ): StateBuilder<TProps, TVariants, TSignals, TNewName, TResults, TAsync, TDefs, THandlers, TFacts, TEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TSignals,
      TNewName,
      TResults,
      TAsync,
      TDefs,
      THandlers,
      TFacts,
      TEvents
    >;
    self.#name = name;
    return self;
  }

  /**
   * The signals the state takes, each keyed by its name: a variant's reducer keyed by a signal's name runs for it.
   * Optional: a state without signals has no signal reducers. No name may be one of its facts' (see `.facts()`).
   */
  signals<TArgSignals>(
    signals: TArgSignals & { readonly [K in keyof TFacts]?: never },
  ): StateBuilder<TProps, TVariants, TArgSignals, TName, TResults, TAsync, TDefs, THandlers, TFacts, TEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TArgSignals,
      TName,
      TResults,
      TAsync,
      TDefs,
      THandlers,
      TFacts,
      TEvents
    >;
    self.#signals = signals;
    return self;
  }

  /**
   * The facts the state takes (see defineFact), each keyed by its name: a variant's reducer under `facts` keyed by a
   * fact's name runs for it (see defineFlow). Optional: a state without facts has no fact reducers. A variant keeps the
   * reducers of its signals and of its facts in one record by name, so no name may be one of its signals'. The kind
   * a log entry names comes from the message's factory, defineFact or defineSignal, not from this list.
   */
  facts<TArgFacts>(
    facts: TArgFacts & { readonly [K in keyof TSignals]?: never },
  ): StateBuilder<TProps, TVariants, TSignals, TName, TResults, TAsync, TDefs, THandlers, TArgFacts, TEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TSignals,
      TName,
      TResults,
      TAsync,
      TDefs,
      THandlers,
      TArgFacts,
      TEvents
    >;
    self.#facts = facts;
    return self;
  }

  /**
   * Adds a variant. `options.results` declares its named results; each data type is its parser's return type, so
   * a parser takes `unknown`. `options.async`, written as the literal `true`, marks it asynchronous in its type too,
   * so only an asynchronous variant's transition handlers compile. `options.handlers` declares its handlers, typed:
   * each handler's arguments are what its builder returns, and its outcomes' data the types `ok<D>()` and
   * `rejected<D>()` name; an exit handler declares no ok outcome with data, and a commit handler no data and no
   * refusal.
   *
   * @throws StateFlowError when `options.initial` is set and another variant is initial already, or together with
   *   `options.transitional` or `options.async`: applyFlow commits the initial variant with no transition. Also when
   *   `options.transitional` and `options.async` are both set: a temp is entered synchronously, an asynchronous
   *   variant only as a transition's next. Also when one name is given twice among `options.results` and the
   *   outcomes of `options.handlers`: the variant has one row per name.
   */
  variant<
    TVariant extends string,
    TVariantResults extends ResultTypes = NoResults,
    TIsAsync extends boolean = false,
    TVariantHandlers extends Readonly<Record<string, HandlerSpec<TProps, TDefs>>> = NoHandlers,
  >(
    // A definition carries its declared events under `events`, so no variant can take that name.
    variant: TVariant extends "events" ? never : TVariant,
    // The mapped type types each handler's `args` by the state while TVariantHandlers is inferred from the object
    // given: inference leaves out a function whose parameters are untyped, so TVariantHandlers alone would type it by
    // nothing. Off an asynchronous variant it also leaves "transition" out of `on`.
    options: VariantOptions<
      TVariantResults,
      TIsAsync,
      TVariantHandlers & {
        readonly [K in keyof TVariantHandlers]: HandlerSpec<TProps, TDefs> &
          ([TIsAsync] extends [true] ? unknown : { readonly on: Exclude<HandlerSpec["on"], "transition"> });
      }
    > = {},
  ): StateBuilder<
    TProps,
    TVariants | TVariant,
    TSignals,
    TName,
    TResults & { [P in TVariant]: TVariantResults },
    // Brackets keep the check from distributing over `boolean`: only a literal true marks the variant, since a
    // boolean flag may be false when the code runs.
    TAsync | ([TIsAsync] extends [true] ? TVariant : never),
    TDefs,
    THandlers & { [P in TVariant]: TVariantHandlers },
    TFacts,
    TEvents
  > {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants | TVariant,
      TSignals,
      TName,
      TResults & { [P in TVariant]: TVariantResults },
      TAsync | ([TIsAsync] extends [true] ? TVariant : never),
      TDefs,
      THandlers & { [P in TVariant]: TVariantHandlers },
      TFacts,
      TEvents
    >;
    const isInitial = options.initial === true;
    const isTransitional = options.transitional === true;
    const isAsync = options.async === true;
    if (isInitial && self.#variants.some((spec) => spec.isInitial)) {
      throw new StateFlowError("SF085", "Only one initial state variant is allowed");
    }
    if (isInitial && isTransitional) {
      throw new StateFlowError("SF086", `${variant}: an initial variant cannot be transitional`);
    }
    if (isInitial && isAsync) {
      throw new StateFlowError("SF087", `${variant}: an initial variant cannot be asynchronous`);
    }
    if (isTransitional && isAsync) {
      throw new StateFlowError("SF088", `${variant}: a transitional variant cannot be asynchronous`);
    }
    const results = options.results ?? {};
    const handlers = options.handlers ?? {};
    // The variant's result reducers are keyed by name alone, so one name takes one row.
    const names = [
      ...Object.keys(results),
      ...Object.values(handlers as HandlerSpecs).flatMap((spec) => Object.keys(spec.outcomes)),
    ];
    const repeated = names.find((name, i) => names.indexOf(name) !== i);
    if (repeated !== undefined) {
      throw new StateFlowError(
        "SF097",
        `${variant}: ${repeated} is declared twice among its named results and its handlers' outcomes`,
      );
    }
    self.#variants.push({ name: variant, isInitial, isTransitional, isAsync, results, handlers });
    return self;
  }

  /**
   * The props that hold nested states, each with the state it holds: an instance of that state, null, or its Items
   * (`state.items()`). A prop names the state, or a function that returns it where the state is not built yet, as
   * for a state that holds itself, directly or through other states (`.holds({ children: () => folder })`). It
   * compiles only when each key is a prop typed as that state's instance, its Items, null or undefined. Building an
   * instance checks it: a prop holds a nested state or an Items only where it is declared here, of the definition
   * named, and an Items is checked by its definition, not item by item. A state that declares nothing it holds may
   * hold nested states in any prop.
   */
  holds<THolds extends Readonly<Record<string, Held>>>(
    // A definition is a function too, of the snapshot: the type tells the function form by its taking no argument, the
    // code by its lacking the signals every definition carries.
    holds: THolds & {
      readonly [K in keyof THolds]: HoldsFits<TProps, K, THolds[K] extends () => infer D ? D : THolds[K]>;
    },
  ): this {
    // Each as a function, called only when the definition is read, once every definition is built.
    const entries = Object.entries(holds as Readonly<Record<string, Held>>);
    this.#holds = Object.fromEntries(entries.map(([prop, held]) => [prop, SIGNALS in held ? () => held : held]));
    return this;
  }

  /**
   * The state's events, each a builder by name; `state.events.<name>` is what `listen()` takes. The engine decides
   * events at its delivery points: a commit made while no lock is held or being taken, at once after it; a declared
   * transition's temp step, as its wait starts; and a lock's release, for every other commit made while the lock was
   * held or being taken. Each compares the states of the last delivery point with the committed ones, so a temp step
   * also tells what the lock's earlier sends committed, which its release then does not. An event runs for every
   * node of the state that differs between the two, a nested state's once per such node, so Items tell one per item
   * that changed, and a top-level state's at every point that found anything changed, which lets it read other states
   * through `ctx.read`. A builder returns the payload, delivered to the event's listeners on a later turn of the flow's
   * timers, or undefined for none.
   */
  events<
    TArgEvents extends Readonly<Record<string, EventBuilder<StateInstance<TProps, TVariants, TSignals, TName>, TDefs>>>,
  >(
    events: TArgEvents,
  ): StateBuilder<TProps, TVariants, TSignals, TName, TResults, TAsync, TDefs, THandlers, TFacts, TArgEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TSignals,
      TName,
      TResults,
      TAsync,
      TDefs,
      THandlers,
      TFacts,
      TArgEvents
    >;
    self.#events = events;
    return self;
  }

  parser(func: (val: object) => TProps): this {
    this.#parser = func;
    return this;
  }

  stringRepr(func: (val: StateInstance<TProps, TVariants, TSignals>) => string): this {
    this.#stringRepr = func;
    return this;
  }

  /**
   * @throws StateFlowError when the state has no name or no variant, a variant is named "items" (the definition's
   *   own method), or a key of the signals or the facts is not the name of the signal or fact listed under it: a
   *   reducer is keyed by the name of the message it takes, so a reducer keyed by that key would never run.
   */
  build(): StateDefinition<TProps, TVariants, TSignals, TName, TResults, TAsync, TDefs, THandlers, TFacts, TEvents> {
    // A state built without .signals() or .facts() takes none; its rows for them stay empty.
    const signals = this.#signals ?? (Object.freeze({}) as TSignals);
    const facts = this.#facts ?? (Object.freeze({}) as TFacts);
    const name = this.#name;

    if (name === "") {
      throw new StateFlowError("SF089", "Name was not provided");
    }

    if (this.#variants.length === 0) {
      throw new StateFlowError("SF090", "No state variants are defined");
    }

    if (this.#variants.some((spec) => spec.name === "items")) {
      throw new StateFlowError(
        "SF091",
        `${name}: a variant cannot be named items, which is the definition's items() method`,
      );
    }

    checkKeys(name, "signal", signals);
    checkKeys(name, "fact", facts);

    const def = ((snapshotOrCtx: unknown) => extract(def, snapshotOrCtx)) as unknown as StateDefinition<
      TProps,
      TVariants,
      TSignals,
      TName,
      TResults,
      TAsync,
      TDefs,
      THandlers,
      TFacts,
      TEvents
    >;
    Object.assign(def, Object.fromEntries(this.#variants.map((spec) => this.buildFactories(def, spec))));

    Object.defineProperties(def, {
      [Symbol.toStringTag]: { value: this.#name, enumerable: false, configurable: false, writable: false },
      [Symbol.toPrimitive]: { value: () => this.#name, enumerable: false, configurable: false, writable: false },
      [SIGNALS]: { value: signals, enumerable: false, configurable: false, writable: false },
      [FACTS]: { value: facts, enumerable: false, configurable: false, writable: false },
      [PARSER]: { value: this.#parser, enumerable: false, configurable: false, writable: false },
      [STRING_REPR]: { value: this.#stringRepr, enumerable: false, configurable: false, writable: false },
      // Not enumerable, so the definition's values are its variants only.
      items: {
        value: (options?: { key: (item: StateInstance<TProps, TVariants, TSignals>) => unknown }) =>
          emptyItems(def, options?.key),
        enumerable: false,
        configurable: false,
        writable: false,
      },
      [EVENTS]: { value: Object.freeze({ ...this.#events }), enumerable: false, configurable: false, writable: false },
      events: {
        value: Object.freeze(
          Object.fromEntries(
            Object.keys(this.#events).map((event) => [event, Object.freeze({ id: `${name}.${event}` })]),
          ),
        ),
        enumerable: false,
        configurable: false,
        writable: false,
      },
    });
    if (this.#holds !== undefined) {
      // checkHolds reads `holds[prop]` for every prop: without a prototype, a prop named like an Object.prototype
      // member (toString) finds no inherited member there.
      Object.defineProperty(def, HOLDS, { value: Object.freeze(Object.assign(Object.create(null), this.#holds)) });
    }

    return Object.freeze(def);
  }

  private buildFactories(
    def: StateDefinition<TProps, TVariants, TSignals, TName, TResults, TAsync, TDefs, THandlers, TFacts, TEvents>,
    { name: variant, isInitial, isTransitional, isAsync, results, handlers }: VariantSpec<TVariants>,
  ): [PropertyKey, StateVariant<TProps, TVariants, TSignals>] {
    const fn = Object.defineProperties(
      function stateFactory(props) {
        return factory<TProps, TVariants, TSignals>(fn, props);
      } as StateVariant<TProps, TVariants, TSignals>,
      {
        [Symbol.toStringTag]: { value: variant, enumerable: false, writable: false, configurable: false },
        [Symbol.toPrimitive]: {
          value: () => `${String(def)}.${String(variant)}`,
          enumerable: false,
          writable: false,
          configurable: false,
        },
        [DEF]: { value: def, enumerable: false, writable: false, configurable: false },
        // Reducers are looked up by a signal's or a result's name; without a prototype, a name like toString or
        // constructor finds only a reducer defined under it, never an Object.prototype member.
        [SIGNAL_REDUCERS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [RESULT_REDUCERS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [IS_INITIAL]: { value: isInitial, enumerable: false, writable: false, configurable: false },
        [IS_TRANSITIONAL]: { value: isTransitional, enumerable: false, writable: false, configurable: false },
        [IS_ASYNC]: { value: isAsync, enumerable: false, writable: false, configurable: false },
        results: {
          value: Object.freeze(
            Object.fromEntries(
              Object.entries(results).map(([result, parse]) => [
                result,
                (data: unknown) => namedResult({ variant: fn, name: result, data: parse(data) }),
              ]),
            ),
          ),
          enumerable: false,
          writable: false,
          configurable: false,
        },
        [HANDLERS]: { value: Object.freeze({ ...handlers }), enumerable: false, writable: false, configurable: false },
        handlers: {
          value: Object.freeze(
            Object.fromEntries(
              Object.keys(handlers).map((handler) => [
                handler,
                Object.freeze({ id: `${this.#name}.${String(variant)}.${handler}` }),
              ]),
            ),
          ),
          enumerable: false,
          writable: false,
          configurable: false,
        },
      },
    );

    return [variant, fn];
  }
}

/**
 * Throws when a key of `messages`, the signals or the facts (`kind`) the state `state` takes, is not the name of the
 * message listed under it: a reducer is keyed by the name of the message it takes, so a reducer keyed by that key
 * would never run.
 */
function checkKeys(state: string, kind: "signal" | "fact", messages: unknown): void {
  for (const [key, message] of Object.entries(messages as object)) {
    // A signal's or a fact's definition carries its name as its string tag; anything else listed here has none.
    const messageName: unknown = (message as { [Symbol.toStringTag]?: unknown } | null)?.[Symbol.toStringTag];
    if (messageName !== key) {
      throw new StateFlowError(
        "SF092",
        `${state}: the ${kind} ${String(messageName)} is listed under the key ${key}; a reducer keyed ${key} would never run`,
      );
    }
  }
}

/**
 * Defines a new state type with associated variants and properties.
 *
 * @returns StateBuilder instance for fluent configuration of the state
 *
 * @example
 * ```ts
 * const audioState = defineState<{volume: number}>()
 *   .name("audio")
 *   .signals(audioSignals)
 *   .variant("playing", { initial: true })
 *   .variant("paused")
 *   .stringRepr(s => `vol=${s.volume}`)
 *   .build();
 * ```
 */
/**
 * Starts a state definition: `defineState<Props>().name("audio").signals(signals).variant("muted").build()`. A second
 * type argument names the flow's definitions by state name (`defineState<Props, PlayerStates>()`, a type-only import),
 * so the state's reducers read siblings by name through `ctx.read` with full types and import no other definition.
 */
export function defineState<TProps, TDefs = any>(): StateBuilder<TProps, "", unknown, "", NoResults, never, TDefs> {
  return new StateBuilder<TProps, "", unknown, "", NoResults, never, TDefs>();
}

/**
 * What the definitions `states` are made of, with those their `.holds()` declare at any depth, as plain data a report,
 * a table or a diagram is built from (JSON.stringify writes it as it is). Per definition, in pre-order from the
 * caller's order, each once: its name; the names of the signals and of the facts it takes; `holds`, the name of the
 * state each prop holds by its `.holds()` (empty when it declares none); its declared events, in the order of
 * `.events()`; and its variants. Per variant, in the order of the definition's own keys: its name; its marks as
 * `initial`, `transitional` and `async` (the options of `variant()`); its rows, by the groups of defineFlow, in the
 * order of the object given to it (none before defineFlow, and none mapped to undefined there): `signals`, `facts` and
 * `outcomeRows`, the names of the results and outcomes it has a row for, its own and other states' (FAILURE, a
 * symbol, is not listed); `results`, the named results it declares, in the order of their object; and `handlers`, its
 * declared handlers, in the order of their object, each with its id (`<state>.<variant>.<name>`), its moment and its
 * outcomes' names and kinds, a timedOut's with its deadline as `timeoutMs`. The definition's keys are its variants as
 * the engine itself walks them: in the order of the variant() calls, except that names that are integers come first,
 * as JavaScript orders an object's keys.
 *
 * A nested definition that no `.holds()` declares is listed only when the caller names it too. It does not list
 * transitions, which exist only as what a reducer returns.
 */
export function listStates(states: readonly AnyDefinition[]) {
  return [...declaredTree(states)].map((def) => {
    const facts = Object.keys(def[FACTS] as object);
    return {
      name: String(def),
      signals: Object.keys(def[SIGNALS] as object),
      facts,
      holds: Object.fromEntries(Object.entries(def[HOLDS] ?? {}).map(([prop, held]) => [prop, String(held())])),
      events: Object.keys(def[EVENTS]),
      variants: Object.entries(def).map(([name, variant]) => {
        // Both groups' rows are kept in one record by message name, since the engine reduces a fact as a signal.
        const rows = Object.keys(variant[SIGNAL_REDUCERS]);
        const refs = variant.handlers as Readonly<Record<string, HandlerRef>>;
        return {
          name,
          initial: variant[IS_INITIAL],
          transitional: variant[IS_TRANSITIONAL],
          async: variant[IS_ASYNC],
          signals: rows.filter((row) => !facts.includes(row)),
          facts: rows.filter((row) => facts.includes(row)),
          outcomeRows: Object.keys(variant[RESULT_REDUCERS]),
          results: Object.keys(variant.results),
          handlers: Object.entries(variant[HANDLERS] as HandlerSpecs).map(([handler, { on, outcomes }]) => ({
            name: handler,
            id: refs[handler].id,
            on,
            outcomes: Object.entries(outcomes).map(([outcome, spec]) => ({
              name: outcome,
              kind: spec.kind,
              // Only a timedOut's spec has the key, which its type here does not say, hence the cast; an entry of
              // another outcome has no key, rather than one set to undefined.
              ...("timeoutMs" in spec && { timeoutMs: (spec as TimedOutSpec).timeoutMs }),
            })),
          })),
        };
      }),
    };
  });
}

/** The names of an instance's variants, from its definition's type. */
type VariantNamesOf<I> = I extends StateInstance<any, infer V, any, any> ? Exclude<V & string, ""> : never;

// Type-only key: no object holds it at run time. It carries the names isIn checked, so that isIn's predicate is never
// the type the instance has already, which would narrow the false branch to what is left: `if (!isIn(before, "failed"))`
// would leave `before` undefined there, and `isIn(x, "a")` inside `isIn(x, "a", "b")` would leave `x` never.
declare const CHECKED_BY_IS_IN: unique symbol;

/**
 * Whether `instance` is in one of the named variants: `isIn(ctx.read("driver"), "registering")`; false for undefined,
 * so an event's builder reads `isIn(after, "failed") ? after.error : null` of a node that may hold no instance. The
 * names are typed by the instance's definition, so a reducer that read a sibling by name checks its variant with no
 * definition import. Where it answers true, the instance's type is narrowed to a defined one; elsewhere it stays as it
 * was (see CHECKED_BY_IS_IN).
 */
export function isIn<I extends StateInstance<any, any, any, any>, N extends VariantNamesOf<I>>(
  instance: I | undefined,
  ...names: N[]
): instance is I & { readonly [CHECKED_BY_IS_IN]: N } {
  return instance !== undefined && (names as string[]).includes(stateVar(instance)[Symbol.toStringTag]);
}

/** The factories of a variant's named results, by result name. */
type ResultFactoriesOf<V> = V extends { readonly results: infer R } ? R : never;

/** The reducer of the FAILURE result for the variant `V`: it folds what led to a failure into props. */
type FailureReducer<V> = ResultReducer<Infer<V>, FailureData, DefsOf<V>>;

/** The handlers the variant `V` declares, by name. */
type HandlersOfVariant<V> = V extends { readonly [HANDLERS]: infer H } ? H : NoHandlers;

/** The ids of the call handlers the variant `V` declares: the calls its rows may answer (see StateResult.call). */
type CallIdsOf<V> = {
  [K in keyof HandlersOfVariant<V>]: HandlersOfVariant<V>[K] extends { readonly on: "call" }
    ? `${VariantId<V>}.${K & string}`
    : never;
}[keyof HandlersOfVariant<V>];

/** The intersection of the members of the union `U`. */
type Intersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** The outcomes the handlers of the variant `V` declared `on` one of the moments `M` declare, by outcome name, of all
 * those handlers together. */
type OutcomesOn<V, M> = Intersection<
  {
    [N in keyof HandlersOfVariant<V>]: HandlersOfVariant<V>[N] extends { readonly on: M; readonly outcomes: infer O }
      ? O
      : never;
  }[keyof HandlersOfVariant<V>]
>;

/** The outcomes the works of the variant `V` declare, by outcome name, of all its works together. */
type WorkOutcomesOf<V> = OutcomesOn<V, "background">;

/** The outcomes the enter, update and transition handlers of the variant `V` declare, by outcome name. */
type StepOutcomesOf<V> = OutcomesOn<V, "enter" | "update" | "transition">;

/** The names among the outcomes `O` of an enter, update or transition handler that fold into the node: those of kind ok
 * that carry data, which only a row takes into props. */
type Folded<O> = {
  [K in keyof O]: O[K] extends { readonly kind: "ok" } ? ([DataOf<O[K]>] extends [undefined] ? never : K) : never;
}[keyof O];

/** The rows by which the variant `V` folds the outcomes of its enter, update and transition handlers that carry data
 * (see Folded), each a result reducer of the outcome's data, as for a named result. */
type FoldRows<V, O = StepOutcomesOf<V>> = {
  readonly [K in keyof O as K extends Folded<O> ? K : never]: ResultReducer<Infer<V>, DataOf<O[K]>, DefsOf<V>>;
};

/** The names among the outcomes `O` that need a row: one that carries data, which only a row takes into props, and a
 * refusal, whose meaning for the state only a row can say. */
type RowRequired<O> = {
  [K in keyof O]: O[K] extends { readonly kind: "rejected" } ? K : [DataOf<O[K]>] extends [undefined] ? never : K;
}[keyof O];

/**
 * The row of the variant `V` for an outcome of one of its works, which takes the outcome's data: the outcome is a step
 * of its own, which the row decides as a signal's reducer decides (see {@link ReducerReturn}), so it may move the node,
 * a transition included. `state` is the node's instance when the outcome's step runs.
 */
type WorkRow<V, TData> = (
  state: Infer<V>,
  data: TData,
  ctx: ReducerContext<DefsOf<V>>,
) => ReducerReturn<Infer<V>, CallIdsOf<V>>;

/** The rows of the outcomes of the variant's works: required for an outcome that carries data or refuses (see
 * RowRequired), optional for any other, which changes nothing without one. */
type WorkRows<V, O = WorkOutcomesOf<V>> = {
  readonly [K in keyof O as K extends RowRequired<O> ? K : never]: WorkRow<V, DataOf<O[K]>>;
} & { readonly [K in keyof O as K extends RowRequired<O> ? never : K]?: WorkRow<V, DataOf<O[K]>> };

/** A reducer for every named result the variant declares, a missing one does not compile; one for FAILURE if the
 * variant takes it; one for each outcome with data of its enter, update and transition handlers (see FoldRows); one for
 * each outcome of its works (see WorkRows); and one for each other state's result it takes. */
type ResultReducers<V> = {
  readonly [K in keyof ResultFactoriesOf<V>]: ResultReducer<
    Infer<V>,
    ResultFactoriesOf<V>[K] extends (data: infer TData) => unknown ? TData : never,
    DefsOf<V>
  >;
} & { readonly [FAILURE]?: FailureReducer<V> } & FoldRows<V> &
  WorkRows<V> &
  OtherResultReducers<V>;

/**
 * What defineFlow takes after the variant, chosen by its definition: signal reducers when the state takes signals,
 * then result reducers, required when the variant declares named results, outcomes to fold (see FoldRows) or work
 * outcomes that need a row, optional otherwise. A variant with neither signals nor named results nor outcomes to fold
 * nor work outcomes defines FAILURE's reducer, and beside it any other state's result it takes.
 */
type FlowReducers<V> = 0 extends 1 & V
  ? // V is `any` (only `any` makes `1 & V` a type that 0 extends): it names no definition to choose by.
    unknown[]
  : [keyof ExtractSignals<V>] extends [never]
    ? [keyof ResultFactoriesOf<V> | Folded<StepOutcomesOf<V>> | keyof WorkOutcomesOf<V>] extends [never]
      ? [results: { readonly [FAILURE]: FailureReducer<V> } & OtherResultReducers<V>]
      : [results: ResultReducers<V>]
    : [RequiredResultRows<V>] extends [never]
      ? [signals: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallIdsOf<V>>, results?: ResultReducers<V>]
      : [signals: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallIdsOf<V>>, results: ResultReducers<V>];

/** The names of the result rows the variant `V` must define: its named results, the outcomes to fold (see FoldRows) and
 * the work outcomes that need a row (see WorkRows). */
type RequiredResultRows<V> = keyof ResultFactoriesOf<V> | Folded<StepOutcomesOf<V>> | RowRequired<WorkOutcomesOf<V>>;

/** The facts the state of the variant `V` takes, by name (see `.facts()`). */
type FactsOf<V> = V extends { readonly [DEF]: { readonly [FACTS]: infer F } } ? F : unknown;

/**
 * The rows of the variant `V` in defineFlow's grouped form, by who sends what: `signals`, the reducers of the signals
 * its state takes; `facts`, of the facts it takes; `outcomes`, every result reducer (see ResultReducers): its named
 * results, its handlers' outcomes, FAILURE and other states' results, required when the variant must define one. A variant whose state takes neither signals nor facts, and which has no result of its own to
 * take, defines FAILURE's reducer, as in the positional form.
 */
type Rows<V> = [
  | keyof ExtractSignals<V>
  | keyof FactsOf<V>
  | keyof ResultFactoriesOf<V>
  | Folded<StepOutcomesOf<V>>
  | keyof WorkOutcomesOf<V>,
] extends [never]
  ? { readonly outcomes: { readonly [FAILURE]: FailureReducer<V> } & OtherResultReducers<V> }
  : {
      readonly signals?: SignalReducers<Infer<V>, ExtractSignals<V>, DefsOf<V>, CallIdsOf<V>>;
      readonly facts?: SignalReducers<Infer<V>, FactsOf<V>, DefsOf<V>, CallIdsOf<V>>;
    } & ([RequiredResultRows<V>] extends [never]
      ? { readonly outcomes?: ResultReducers<V> }
      : { readonly outcomes: ResultReducers<V> });

/**
 * Defines the reducers of a variant, once. Signal reducers: for each signal its state takes, a pure function from the
 * instance the signal reaches to what it becomes (see {@link ReducerReturn}); they come first, and a state that takes
 * no signals has none. Result reducers: for each named result the variant declares, a pure function that folds the
 * result's data into the instance being entered or updated (see {@link ResultReducer}); they come after the signal
 * reducers, or alone, and every declared result needs one.
 *
 * A named result is the whole flow's: a result reducer under a name the variant does not declare takes another
 * state's result of that name (see OtherResultReducers); one under a name the variant declares folds only the
 * variant's own result. When a handler returns one, its node folds it first; then, in the same step, every node of
 * another state whose variant has such a reducer of that name answers on the snapshot the step started from, and the
 * answers commit with the step, as a signal's do. A refusal among them refuses the step, an Ignored answers nothing,
 * and a transition or a failed is an Error. applyFlow throws when two definitions it sees declare results of one name.
 *
 * The row of an outcome with data of an enter, update or transition handler (see `handlers` in the options of a
 * variant) is the result reducer of a named result of that name, and folds as one does. The row of a background
 * handler's outcome decides the outcome's step at the node whose handler answered, as a signal's reducer decides, so it
 * may move the node.
 * Other states take the outcome, whatever its kind, by their result reducers of its name, in the same step, as they
 * take a named result: next only, a transition, a failed or a call being an Error; the other nodes of the answering
 * node's state do not. With no row taking it, that step is Ignored.
 *
 * Any variant may also take the FAILURE result, without declaring it, with a result reducer keyed by that symbol. A
 * refused step, or the failure of a declared transition, takes nodes to the failed their reducers declared
 * (`StateResult.ok(next, failed)`, `StateResult.transition(next, temp, failed)`); every node that failed step enters or
 * updates, a nested state inside a failed included, gets `{ kind, reason, error, data }` folded in through that
 * reducer, in the same fold as the named results the update and enter handlers return and before them. `kind` is
 * `rejected`, `error`, `timeout` or `aborted` (see {@link FailureData}); `reason` is the failure's message for a
 * Rejected, its error's message for an Error; `data` is the record a handler gave with its Rejected, if it gave one. A
 * variant without that reducer folds nothing, and a node the failed step keeps as the same instance gets nothing.
 *
 * The grouped form takes the rows as one object, `{ signals, facts, outcomes }`: the signal reducers under `signals`,
 * the reducers of the facts the state takes (see `.facts()`) under `facts`, which decide a fact's step as a signal
 * reducer decides a signal's, and every result reducer under `outcomes`: named results, handlers' outcomes, FAILURE
 * and other states' results. Each group is optional
 * but `outcomes` when the variant must define a result reducer.
 *
 * @param variant - State variant to define reducers for
 * @param reducers - The rows grouped, or the signal reducers, the result reducers, or both, as the variant's definition
 *   takes them
 * @throws StateFlowError if reducers are already defined for the state variant
 *
 * @example
 * ```ts
 * defineFlow(microphone.live, {
 *   signals: { close: (m) => microphone.off(m) },
 *   facts: { trackEnded: (m) => microphone.failed({ ...m, error: "the track ended" }) },
 *   outcomes: { gotTrack: (m, { track }) => microphone.streaming({ ...m, track }) },
 * });
 * // the positional form
 * defineFlow(driver.active, {
 *   stop: (s) => driver.idle({ ...s, manifest: null }),
 * }, {
 *   loaded: (s, data) => ({ ...s, manifest: data.manifest }),
 * });
 * // a state without signals takes its result reducers as the second argument
 * defineFlow(transport.open, { opened: (t, data) => ({ ...t, socket: data.socket }) });
 * // the reason of a failure that took the driver to failed
 * defineFlow(driver.failed, { play }, { [FAILURE]: (s, { reason }) => ({ ...s, reason }) });
 * // another state that takes the driver's loaded result, in the step it folds in, with its data's type written out
 * const source = defineState<{ url: string | null }>()
 *   .name("source")
 *   .signals(driverSignals)
 *   .variant("known", { initial: true })
 *   .build();
 * defineFlow(source.known, {}, { loaded: (k, { manifest }: { manifest: Manifest }) => ({ ...k, url: manifest.url }) });
 * ```
 */
export function defineFlow<V extends AnyVariant>(variant: V, rows: Rows<V>): void;
export function defineFlow<V extends AnyVariant>(variant: V, ...reducers: FlowReducers<V>): void;
export function defineFlow(variant: AnyVariant, ...reducers: unknown[]): void {
  if (Object.isFrozen(variant[SIGNAL_REDUCERS])) {
    throw new StateFlowError("SF093", `Flow is already defined: ${String(variant)}`);
  }
  const [signalReducers, resultReducers] = rowsOf(variant, reducers);
  // defineFlow takes undefined under a signal's name without a cast; it means no reducer, so it is not kept.
  Object.assign(
    variant[SIGNAL_REDUCERS],
    Object.fromEntries(Object.entries(signalReducers ?? {}).filter(([, reducer]) => reducer !== undefined)),
  );
  Object.freeze(variant[SIGNAL_REDUCERS]);
  Object.assign(variant[RESULT_REDUCERS], resultReducers);
  Object.freeze(variant[RESULT_REDUCERS]);
}

/**
 * The signal reducers and the result reducers among what defineFlow got after `variant`, in either form. A fact's
 * reducer joins the signal reducers by its name, since the engine reduces a fact as a signal.
 */
function rowsOf(variant: AnyVariant, reducers: unknown[]): [signalReducers: unknown, resultReducers: unknown] {
  // A variant typed `any` may be given no reducers at all (see FlowReducers); it then defines none.
  const first = (reducers[0] ?? {}) as { signals?: object; facts?: object; outcomes?: object };
  // The grouped form's values are groups of reducers, objects; the positional form's are reducers, functions.
  if (Object.values(first).some((value) => typeof value === "object")) {
    return [{ ...first.signals, ...first.facts }, first.outcomes];
  }
  // The positional form follows the definition, as its type does: a state that takes signals takes its signal reducers
  // first.
  const takesSignals = Object.keys(variant[DEF][SIGNALS] as object).length > 0;
  return takesSignals ? [reducers[0], reducers[1]] : [undefined, reducers[0]];
}
