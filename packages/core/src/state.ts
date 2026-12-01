/**
 * Defining states. defineState builds a state's definition, whose variants make its instances. defineFlow gives each
 * variant its rows.
 *
 * Its words, defined at the top of index.ts: a state, a variant, an instance, a node, a row, fold, to refuse, the
 * world, a step, an answer's next, temp and failed states, a declared transition and its work, a delivery point.
 *
 * @example ```ts
 * const audio = defineState<{ volume: number }>().name("audio").signals({ mute, unmute })
 *   .variant("unmuted", { initial: true }).variant("muted").build();
 * defineFlow(audio.unmuted, { signals: { mute: (s) => audio.muted(s) } });
 * defineFlow(audio.muted, { signals: { unmute: (s) => audio.unmuted(s) } });
 * ```
 */

import { emptyItems, type Items } from "./collections";
import type { HandlerRef, HandlerSpec, HandlerSpecs, Moment, Row } from "./outcomes";
import type { CallOf, StateResult } from "./result";
import type { RefOf, RefsInPlaceOrAsConst, Rows } from "./rows";
import { sealProps } from "./seal-props";
import type { Message, ReducerContext, SignalReducers } from "./signal";
import {
  ANSWER_ROWS,
  DEF,
  EVENTS,
  FACT_REDUCERS,
  FACTS,
  FAILURE,
  FAILURE_ROW,
  FOLD_ROWS,
  HANDLERS,
  HOLDS,
  IS_ASYNC,
  IS_INITIAL,
  IS_TRANSITIONAL,
  PARSER,
  SIGNAL_REDUCERS,
  SIGNALS,
  SNAPSHOT,
  STRING_REPR,
  TAKES,
  VARIANT,
} from "./symbols";
import { type Infer, isPlainObject, StateFlowError, serializeDebug } from "./utils";

//#region The type model

type ExtractName<T> =
  T extends StateDefinition<infer _TProps, infer _TVariants, infer _TSignals, infer TName>
    ? [TName] extends [""]
      ? never
      : TName
    : T extends StateVariant<infer _TProps, infer _TVariants, infer _TSignals, infer TName, infer _TVariant>
      ? [TName] extends [""]
        ? never
        : TName
      : never;

export type ArrayToRecord<T extends readonly unknown[]> = {
  [K in T[number] as ExtractName<K>]: Readonly<Infer<K>>;
};

/**
 * What a signal's row may return: its state's props or an instance of its state, bare, or a StateResult. `TCall`, the
 * calls of the call handlers of the row's variant, admits a StateResult.call of one of them.
 */
export type ReducerReturn<TProps, TCall extends CallOf = never> = TProps | StateInstance<TProps> | StateResult<TCall>;

type Parser<T> = (val: object) => T;

type StringRepr<TProps, TVariants extends PropertyKey, TSignals> = (
  val: StateInstance<TProps, TVariants, TSignals>,
) => string;

/** A flow's top-level instances by state name, frozen: what a row's ctx carries. */
export type FlowSnapshot = Readonly<Record<string, StateInstance>>;

/**
 * What led to a failed step, as a variant's `failure` row, or its row keyed FAILURE, gets it. One record serves every
 * kind; the failed step builds it from the refusal (runFailedStep in failed-step.ts). Which fields hold what, by
 * `kind`:
 *
 * | kind | the failure | reason | error | handler | outcome, data |
 * |---|---|---|---|---|---|
 * | rejected | the refusal of the step, or of a transition's work or end step, was a Rejected | the rejected outcome's reason, if it declares one | undefined | the id of the handler whose outcome refused | the name of the rejected outcome that refused and its data |
 * | error | that refusal was an Error: a handler threw, or an outcome did not fold | the error's message | the Error; an AggregateError when two merged | the id of the handler that threw, if a handler did | none |
 * | timeout | a transition's work outlasted its timeoutMs | the error's message | the TransitionAborted of kind timeout | none | none |
 * | aborted | an accepted abort's own step was refused; the failed step ends the aborted transition in its failed state | as for rejected or error, by the refusal | as for rejected or error | as for rejected or error | as for rejected |
 *
 * - Where there is no handler or no outcome, the object has no `handler`, `outcome` or `data` key, rather than keys set
 *   to undefined.
 * - `handler` tells apart two handlers that declare one outcome name. A row keyed FAILURE gets none: the outcome names
 *   of the handlers a variant's options declare are unique in a flow.
 * - `data` is a frozen shallow copy; deeper, it is the handler's own object.
 * - Of two refusals that merged, `handler`, `outcome` and `data` are the earlier Rejected's.
 */
export type FailureData = {
  kind: "rejected" | "error" | "timeout" | "aborted";
  reason?: string;
  error?: unknown;
  handler?: string;
  outcome?: string;
  data?: Readonly<Record<string, unknown>>;
};

/** A declared handler as its variant keeps it (see HANDLERS in symbols.ts): its ref and its declaration, whose outcomes
 * carry their rows when defineFlow declared it. */
type HandlerDeclaration = { readonly ref: HandlerRef; readonly spec: HandlerSpec };

/** One entry of `takes` as a variant keeps it (see TAKES in symbols.ts): the refs `from` returns, and the rows by
 * outcome name, those given as undefined left out. */
type TakesEntry = { readonly from: () => readonly HandlerRef[]; readonly rows: Readonly<Record<string, Row>> };

/** The handlers of a variant that declares none. */
export type NoHandlers = Record<never, never>;

/**
 * What `.holds()` names for a prop: the held state's definition, a list of the definitions it may hold, or a function
 * that returns either. The function form names a definition that does not exist yet where `.holds()` is called: the
 * state itself, or a state that holds it.
 */
type Held = AnyDefinition | readonly AnyDefinition[] | (() => AnyDefinition | readonly AnyDefinition[]);

/**
 * A function that returns the definitions `held` names, a list always, of one for a single definition: what `[HOLDS]`
 * keeps by prop. For the forms that are no function the list is made here once, so the check at every build of an
 * instance (checkHeld in seal-props.ts) makes none. `flat()` opens a list and keeps a definition as it is.
 */
function heldList(held: Held): () => readonly AnyDefinition[] {
  // A definition is a function too, which carries the signals every definition does.
  if (typeof held === "function" && !(SIGNALS in held)) {
    return () => [held()].flat();
  }
  const list = [held].flat();
  return () => list;
}

/**
 * What a prop may hold where `.holds()` names `D` for it: an instance of a listed definition for a list; an instance of
 * the definition or its Items for one; null or undefined for both.
 */
type HeldValue<D> =
  | (D extends readonly (infer Listed)[] ? InstanceOf<Listed> : InstanceOf<D> | Items<D, any>)
  | null
  | undefined;

/**
 * Whether a state whose props are `TProps` may declare that its prop `K` holds `D`, a definition or a list of them. It
 * may when `K` is one of its props, typed as what `D` lets it hold (see HeldValue).
 * - Yields `unknown` when it may.
 * - Otherwise yields an object type whose member no definition has. The argument of `.holds()` then fails to
 *   type-check, and the member's string shows in the compiler's message.
 * Example: for a session with `transport: InstanceOf<typeof transport>`, `HoldsFits<SessionProps, "transport", typeof
 * transport>` is `unknown`, and with `typeof producer` it is `{ heldType: ... }`.
 */
type HoldsFits<TProps, K, D> = K extends keyof TProps
  ? [TProps[K]] extends [HeldValue<D>]
    ? unknown
    : { readonly heldType: "this prop's type is not what .holds() names for it, or null" }
  : { readonly heldProp: "this state has no such prop" };

/** Type-only: the key of the payload in an {@link EventRef}'s type. No object holds it at run time. */
declare const PAYLOAD: unique symbol;

/**
 * A declared event as code names it, `state.events.<name>`: what `listen()` takes. Its id, `<state>.<name>`, names it
 * in the log. `P` is the payload its builder returns.
 */
export interface EventRef<P = unknown> {
  readonly id: string;
  readonly [PAYLOAD]?: P;
}

/**
 * The builder of a declared event (see `.events()`). It gets a node of the state as the last delivery point found it
 * (`before`) and as this one finds it (`after`), and returns the payload to deliver, or undefined for none.
 * - Each side is undefined where the node held no instance of the state.
 * - Both are the same instance where the node did not change.
 * - A payload is never null, so that null is not mistaken for none.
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
  /** A top-level state of the flow by its name, as the last delivery point found it and as this one finds it. Typed as
   * a row's `ctx.read` is. */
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

/**
 * Whether the variant `TVariant` of a definition whose asynchronous variants are `TAsync` is asynchronous. A
 * definition type that names no set of them (`TAsync` is `string`, the default) leaves it `boolean`, so every built
 * definition fits such a type. Example: `IsAsync<"opening", "opening">` is true, `IsAsync<"opening", "off">` false,
 * `IsAsync<string, "off">` boolean.
 */
type IsAsync<TAsync extends string, TVariant> = string extends TAsync
  ? boolean
  : TVariant extends TAsync
    ? true
    : false;

/**
 * A state's definition: a function that returns the state's instance in a snapshot. Its members are its variants, by
 * name. Its type parameters, which StateVariant, StateInstance and the state builder share:
 *
 * | parameter | of a definition | of a variant | default |
 * |---|---|---|---|
 * | TProps | the props every instance holds | the same | any; unknown for an instance |
 * | TVariants | the names of its variants; "" in the builder until the first `.variant()` | the same | string |
 * | TSignals | its signals by name (`.signals()`) | the same | unknown |
 * | TName | its name; "" in the builder until `.name()` | the same | "" for a definition; string for a variant and an instance, so a variant's handler ids are any `<state>.<variant>.<name>` |
 * | TVariant | | the variant's own name | string |
 * | TAsync | the names of the variants declared `{ async: true }`, never in the builder until one is; the wide string leaves them unknown, so each variant's is boolean (see IsAsync) | whether this variant is one | string; boolean |
 * | TDefs | the flow's definitions by state name, which its rows read siblings by (`defineState<Props, Defs>()`) | the same | any |
 * | THandlers | the declared handlers of each variant, by variant name | the variant's, by handler name | NoHandlers |
 * | TFacts | its facts by name (`.facts()`) | the same | unknown |
 * | TEvents | the builders of its events by name (`.events()`) | | Record<never, never> |
 */
export type StateDefinition<
  TProps = any,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
  TName extends string = "",
  TAsync extends string = string,
  TDefs = any,
  THandlers = NoHandlers,
  TFacts = unknown,
  TEvents = Record<never, never>,
> = {
  /** This state's instance in a snapshot, or in the snapshot a row's ctx carries: `power(ctx)`. */
  (snapshotOrCtx: unknown): StateInstance<TProps, TVariants, TSignals, TName>;
  /** An empty {@link Items} of this state's instances: a map, or with `key` a set keyed by each element. A prop that
   * holds it holds nested states. */
  items<K = string>(options?: {
    key: (item: StateInstance<TProps, TVariants, TSignals>) => K;
  }): Items<StateDefinition<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts>, K>;
  readonly [Symbol.toStringTag]: TName;
  readonly [SIGNALS]: TSignals;
  readonly [FACTS]: TFacts;
  /** By prop, a function that returns the definitions whose nested states the prop may hold (see `.holds()`): a list
   * always, of one where `.holds()` names one. Empty when the state declares nothing it holds. */
  // AnyDefinition written out: the alias names this type, and TypeScript reports a definition type of nine parameters
  // that refers to it through that alias as circular.
  readonly [HOLDS]: Readonly<Record<string, () => readonly StateDefinition<any, never, any, any>[]>>;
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
    IsAsync<TAsync, K>,
    TDefs,
    HandlersOf<THandlers, K>,
    TFacts
  >;
};

/** One variant of a state: a function from props to an instance of it. Its type parameters: see StateDefinition. */
export type StateVariant<
  TProps = any,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
  TName extends string = string,
  TVariant extends string = string,
  TAsync extends boolean = boolean,
  TDefs = any,
  THandlers extends HandlerSpecs = NoHandlers,
  TFacts = unknown,
> = {
  readonly [Symbol.toStringTag]: string;
  // Its definition, typed by the parts every variant of it shares: props, signals, name and facts. The rest is fixed
  // (no variant names, as in the builder before its first `.variant()`; NoHandlers; the wide TAsync and TDefs), so
  // every variant fits StateVariant with its defaults, as defineFlow and isVariant take it. Typed by its own variant
  // names, it would not: the default `string` makes them a string index signature that no built definition has (see
  // AnyDefinition).
  readonly [DEF]: StateDefinition<TProps, "", TSignals, TName, string, any, NoHandlers, TFacts>;
  readonly [SIGNAL_REDUCERS]: SignalReducers<TProps, TSignals, TDefs>;
  // Typed as a signal's rows: the engine reduces a fact as a signal.
  readonly [FACT_REDUCERS]: SignalReducers<TProps, TFacts, TDefs>;
  readonly [FOLD_ROWS]: Readonly<
    Partial<
      Record<
        string | typeof FAILURE,
        (next: TProps, data: unknown, ctx: ReducerContext<TDefs>) => TProps | StateInstance<TProps>
      >
    >
  >;
  readonly [ANSWER_ROWS]: Readonly<
    Partial<Record<string, (state: TProps, data: unknown, ctx: ReducerContext<TDefs>) => ReducerReturn<TProps, CallOf>>>
  >;
  /** The rows by which it takes other states' outcomes, the entries of `takes` as defineFlow gave them. */
  readonly [TAKES]: readonly TakesEntry[];
  /** Its `failure` row, which defineFlow gives; absent when it has none. */
  readonly [FAILURE_ROW]?: (next: TProps, failure: FailureData, ctx: ReducerContext<TDefs>) => unknown;
  readonly [IS_INITIAL]: boolean;
  readonly [IS_TRANSITIONAL]: boolean;
  readonly [IS_ASYNC]: TAsync;
  /** Its declared handlers by name, each with its ref and its declaration: those of its options, then those its
   * defineFlow declares. */
  readonly [HANDLERS]: Readonly<Record<string, HandlerDeclaration>>;
  /** One ref per handler the variant's options declare, by name: what code registers the handler's implementation by,
   * and names the handler by. The refs of the handlers defineFlow declares are what it returns. */
  readonly handlers: {
    readonly [K in keyof THandlers & string]: HandlerRef<`${TName}.${TVariant}.${K}`, THandlers[K]>;
  };

  (props: TProps): StateInstance<TProps, TVariants, TSignals, TName>;
};

/**
 * What an instance has besides its props: its variant, `TVariant`. A type of its own so that a product's declarations
 * write this part by its name where they write an instance's type out as an intersection, as for an instance with more
 * members. Its key they write only in a file that imports VARIANT, which a type computed from an instance's members,
 * as a spread's is, still needs.
 */
export type InstanceBase<TVariant> = {
  readonly [Symbol.toStringTag]: string;
  readonly [VARIANT]: TVariant;
};

/**
 * An instance of a state: its props, frozen, and its variant. The state's name, `TName`, is part of the type through
 * the variant, so instances of two states with the same props are not of one type. Its type parameters: see
 * StateDefinition.
 */
export type StateInstance<
  TProps = unknown,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
  TName extends string = string,
> = InstanceBase<StateVariant<TProps, TVariants, TSignals, TName>> & {
  readonly [K in keyof TProps]: TProps[K];
};

/** Any state definition. Its `never` variants leave the per-variant members out of the type, so every built
 * definition fits it. With `any` they would form a string index signature that no built definition has. */
export type AnyDefinition = StateDefinition<any, never, any, any>;

/** The instance type of a definition: `type Transport = InstanceOf<typeof transport>`. */
export type InstanceOf<TDef> = TDef extends (snapshotOrCtx: unknown) => infer I ? I : never;

//#endregion

//#region The builder

/** Options of a variant (see `variant()` of the state builder). */
interface VariantOptions<TAsync extends boolean, THandlers> {
  /** The variant applyFlow starts the state in; one per state. */
  initial?: boolean;
  /**
   * A variant a node holds only between a declared transition's temp step and its end: that transition's temp state.
   * Its rows are the abort rows of the transitions that pass through it. A row's answer that would leave a node in it
   * otherwise is an Error. Not with `initial` or `async`.
   */
  transitional?: boolean;
  /**
   * A variant whose entry waits for the world. A node enters it only as the next state of a declared transition, whose
   * work is the variant's transition handlers; only such a variant declares them. Any other entry into it is an Error:
   * an ok answer, a temp or failed state, an initial snapshot. Not with `initial` or `transitional`.
   */
  async?: TAsync;
  /**
   * The handlers the variant declares, by name, each `{ on, args, outcomes }`: when it runs (see each member of
   * HandlerSpec), how its arguments are built, and what it may answer. StateManager.addHandler registers each one's
   * implementation.
   */
  handlers?: THandlers;
}

/**
 * The handlers `.variant()` takes: `H`, inferred from the object given, intersected with the same handlers typed by the
 * state. Each is a HandlerSpec of `TProps` and `TDefs`; off an asynchronous variant, its `on` is not "transition".
 * Inference leaves out a function whose parameters are untyped, so `H` alone would type each `args` builder's
 * parameters by nothing. The intersection types them by the state.
 * Example: for the microphone's live, `{ applyEnabled: { on: "update", args: (mic) => ... } }` types `mic` as the
 * microphone's props, and `on: "transition"` there does not compile, since live is not asynchronous.
 */
type StateTypedHandlers<H, TProps, TDefs, TIsAsync extends boolean> = H & {
  readonly [K in keyof H]: HandlerSpec<TProps, TDefs> &
    ([TIsAsync] extends [true] ? unknown : { readonly on: Exclude<Moment, "transition"> });
};

/** The definition's own members, which no variant can be named. The definition is a function, which has a name, a
 * length, a caller and arguments; it also carries its `items` and its declared `events`. */
const MEMBER_NAMES = ["items", "name", "length", "caller", "arguments", "events"] as const;

/** One `.variant()` call: the variant's name, its flags, and its handlers. */
type VariantSpec = {
  name: string;
  isInitial: boolean;
  isTransitional: boolean;
  isAsync: boolean;
  handlers: HandlerSpecs;
};

/**
 * Builds a state's definition (see defineState). Each method returns the builder. Its type parameters are those of
 * the definition it builds: see StateDefinition.
 */
class StateBuilder<
  TProps,
  TVariants extends PropertyKey,
  TSignals,
  TName extends string,
  TAsync extends string,
  TDefs = any,
  THandlers = NoHandlers,
  TFacts = unknown,
  TEvents = Record<never, never>,
> {
  // The fields a method sets are typed without the builder's type parameters. So a method that changes a parameter
  // sets its field and returns this builder retyped (see #retyped).
  #signals?: object;

  #facts?: object;

  readonly #variants: VariantSpec[] = [];

  #holds: Readonly<Record<string, () => readonly AnyDefinition[]>> = {};

  #events: Readonly<Record<string, EventBuilder<any>>> = {};

  #parser: Parser<TProps> = (v: object) => ({ ...v }) as TProps;

  #stringRepr: StringRepr<TProps, TVariants, TSignals> = (v) => serializeDebug(v);

  #name = "";

  /**
   * This builder, typed as the builder its caller returns. TypeScript infers `TBuilder` from the caller's return type.
   * The cast changes the type parameters only: the builder is the same object.
   */
  #retyped<TBuilder>(): TBuilder {
    return this as unknown as TBuilder;
  }

  /** The state's name, which logs, paths and handler ids start with. Required. */
  name<TNewName extends string>(
    name: TNewName,
  ): StateBuilder<TProps, TVariants, TSignals, TNewName, TAsync, TDefs, THandlers, TFacts, TEvents> {
    this.#name = name;
    return this.#retyped();
  }

  /**
   * The signals the state takes, as defineSignal makes them, each keyed by its name. A variant's row keyed by a
   * signal's name runs for it. Optional: a state without signals has no rows for them. No name may be one of its
   * facts' (see `.facts()`).
   */
  signals<TArgSignals extends { readonly [K in keyof TArgSignals]: (...args: never[]) => Message<"signal"> }>(
    signals: TArgSignals & { readonly [K in keyof TFacts]?: never },
  ): StateBuilder<TProps, TVariants, TArgSignals, TName, TAsync, TDefs, THandlers, TFacts, TEvents> {
    this.#signals = signals;
    return this.#retyped();
  }

  /**
   * The facts the state takes, as defineFact makes them, each keyed by its name. A variant's row under `facts` keyed by
   * a fact's name runs for it (see defineFlow). Optional: a state without facts has no rows for them.
   * - A message reaches a variant's rows by its name alone, a signal's and a fact's alike, so no name may be one of
   *   its signals'.
   * - A log entry names the kind the message's factory gave it.
   */
  facts<TArgFacts extends { readonly [K in keyof TArgFacts]: (...args: never[]) => Message<"fact"> }>(
    facts: TArgFacts & { readonly [K in keyof TSignals]?: never },
  ): StateBuilder<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TArgFacts, TEvents> {
    this.#facts = facts;
    return this.#retyped();
  }

  /**
   * Adds a variant. It records the options and the handlers' declarations; build() makes the handler refs
   * (`variant.handlers.<name>`).
   * - `options.async`, written as the literal `true`, marks the variant asynchronous in its type too, so only an
   *   asynchronous variant's transition handlers compile.
   * - `options.handlers` declares its handlers, typed. Each handler's arguments are what its builder returns. Its
   *   outcomes' data are the types `ok<D>()` and `rejected<D>()` name.
   * - An exit handler declares no ok outcome with data. A commit handler declares no data and no refusal.
   *
   * @throws StateFlowError
   *   - when `options.initial` is set and another variant is initial already (SF085);
   *   - when `options.initial` is set with `options.transitional` (SF086) or `options.async` (SF087): applyFlow commits
   *     the initial variant with no transition;
   *   - when `options.transitional` and `options.async` are both set (SF088): a temp state is entered synchronously, an
   *     asynchronous variant only as a transition's next state;
   *   - when two handlers of `options.handlers` declare one outcome name (SF097): the variant has one row per name.
   */
  variant<
    TVariant extends string,
    TIsAsync extends boolean = false,
    TVariantHandlers extends Readonly<Record<string, HandlerSpec<TProps, TDefs>>> = NoHandlers,
  >(
    // The name of one of the definition's own members (MEMBER_NAMES):
    // - written as a literal, it does not compile;
    // - typed `string`, it passes the compiler, and build() refuses it (SF091).
    variant: TVariant extends (typeof MEMBER_NAMES)[number] ? never : TVariant,
    options: VariantOptions<TIsAsync, StateTypedHandlers<TVariantHandlers, TProps, TDefs, TIsAsync>> = {},
  ): StateBuilder<
    TProps,
    TVariants | TVariant,
    TSignals,
    TName,
    // Brackets keep the check from distributing over `boolean`: only a literal true marks the variant, since a
    // boolean flag may be false when the code runs.
    TAsync | ([TIsAsync] extends [true] ? TVariant : never),
    TDefs,
    THandlers & { [P in TVariant]: TVariantHandlers },
    TFacts,
    TEvents
  > {
    const isInitial = options.initial === true;
    const isTransitional = options.transitional === true;
    const isAsync = options.async === true;
    if (isInitial && this.#variants.some((spec) => spec.isInitial)) {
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
    const handlers = options.handlers ?? {};
    // The variant's rows are keyed by name alone, so one name takes one row.
    const names = Object.values(handlers as HandlerSpecs).flatMap((spec) => Object.keys(spec.outcomes));
    const repeated = names.find((name, i) => names.indexOf(name) !== i);
    if (repeated !== undefined) {
      throw new StateFlowError("SF097", `${variant}: ${repeated} is declared twice among its handlers' outcomes`);
    }
    this.#variants.push({ name: variant, isInitial, isTransitional, isAsync, handlers });
    return this.#retyped();
  }

  /**
   * The props that hold nested states, each with the state it holds: an instance of that state, null, or its Items
   * (`state.items()`).
   * - A prop names the state, or a function that returns it where the state is not built yet: a state that holds
   *   itself, directly or through other states (`.holds({ children: () => folder })`).
   * - A prop may name a list of states instead, and holds an instance of one of them or null:
   *   `.holds({ driver: [webrtcDriver, hlsDriver] })`, or `() => [...]` for states not built yet. A list holds no Items.
   * - It compiles only when each key is a prop typed as what it names: that state's instance, its Items, an instance
   *   of a listed state, null or undefined.
   * - Building an instance checks it (checkHeld in seal-props.ts). A prop holds a nested state or an Items only where
   *   it is declared here, of a definition named. An Items is checked by its definition, not item by item.
   * - A state that declares nothing it holds holds no nested state.
   * - Only string-keyed props are looked at: a nested state under a symbol-keyed prop is neither checked nor a node.
   */
  holds<THolds extends Readonly<Record<string, Held>>>(
    // A definition is a function too, of the snapshot: the type tells the function form by its taking no argument.
    holds: THolds & {
      readonly [K in keyof THolds]: HoldsFits<TProps, K, THolds[K] extends () => infer D ? D : THolds[K]>;
    },
  ): this {
    // Each as a function, called only when the definition is read, once every definition is built.
    const entries = Object.entries(holds as Readonly<Record<string, Held>>);
    this.#holds = Object.fromEntries(entries.map(([prop, held]) => [prop, heldList(held)]));
    return this;
  }

  /**
   * The state's events, each a builder by name. `state.events.<name>` is what `listen()` takes.
   * - At each delivery point a builder gets each node of the state that changed since the last one, as it was and as
   *   it is. It gets a top-level state also when only other states changed.
   * - What it returns is delivered to the event's listeners on a later turn of the flow's timers. Undefined delivers
   *   nothing.
   */
  events<
    TArgEvents extends Readonly<Record<string, EventBuilder<StateInstance<TProps, TVariants, TSignals, TName>, TDefs>>>,
  >(
    events: TArgEvents,
  ): StateBuilder<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts, TArgEvents> {
    this.#events = events;
    return this.#retyped();
  }

  /**
   * The function every variant's factory gives its input to. It returns the instance's props as a plain object; by
   * default a shallow copy. The props it returns are frozen in place (see defineState), so it copies whatever it keeps
   * of an object the caller still owns.
   */
  parser(func: (val: object) => TProps): this {
    this.#parser = func;
    return this;
  }

  /** The function that prints an instance's props in logs and in its string form; by default serializeDebug. */
  stringRepr(func: (val: StateInstance<TProps, TVariants, TSignals>) => string): this {
    this.#stringRepr = func;
    return this;
  }

  /**
   * The definition: one factory per variant, with its handler refs, and the state's members.
   *
   * @throws StateFlowError
   *   - when the state has no name (SF089) or no variant (SF090);
   *   - when a variant takes the name of one of the definition's own members, MEMBER_NAMES (SF091);
   *   - when a key of the signals or the facts is not the name of the signal or fact listed under it (SF092): a row is
   *     keyed by the name of the message it takes, so a row keyed by that key would never run.
   */
  build(): StateDefinition<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts, TEvents> {
    // A state built without .signals() or .facts() takes none; its rows for them stay empty.
    const signals = this.#signals ?? Object.freeze({});
    const facts = this.#facts ?? Object.freeze({});
    const name = this.#name;

    if (name === "") {
      throw new StateFlowError("SF089", "Name was not provided");
    }

    if (this.#variants.length === 0) {
      throw new StateFlowError("SF090", "No state variants are defined");
    }

    const taken = this.#variants.find((spec) => (MEMBER_NAMES as readonly string[]).includes(spec.name));
    if (taken !== undefined) {
      throw new StateFlowError(
        "SF091",
        `${name}: a variant cannot be named ${taken.name}: the definition has a member of that name`,
      );
    }

    checkKeys(name, "signal", signals);
    checkKeys(name, "fact", facts);

    const def = ((snapshotOrCtx: unknown) => extract(def, snapshotOrCtx)) as unknown as StateDefinition<
      TProps,
      TVariants,
      TSignals,
      TName,
      TAsync,
      TDefs,
      THandlers,
      TFacts,
      TEvents
    >;
    Object.assign(def, Object.fromEntries(this.#variants.map((spec) => this.buildVariant(def, spec))));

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
      // checkHeld in seal-props.ts reads `holds[prop]` for any prop: without a prototype, a prop named like an
      // Object.prototype member (toString) finds no inherited member there.
      [HOLDS]: {
        value: Object.freeze(Object.assign(Object.create(null), this.#holds)),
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

    return Object.freeze(def);
  }

  /** The variant `spec` declares, keyed by its name: its factory, which makes its instances, with its marks, its empty
   * records of rows, its handlers' declarations and their refs. defineFlow fills the records of rows later, adds the
   * handlers it declares, and freezes them all. */
  private buildVariant(
    def: StateDefinition<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts, TEvents>,
    { name: variant, isInitial, isTransitional, isAsync, handlers }: VariantSpec,
  ): [string, StateVariant<TProps, TVariants, TSignals>] {
    // A ref's declaration is in its type only (see HandlerRef), hence the cast.
    const refs = Object.fromEntries(
      Object.keys(handlers).map((handler) => [
        handler,
        Object.freeze({ id: `${this.#name}.${variant}.${handler}` }) as HandlerRef,
      ]),
    );
    // No prototype, as the records of rows: a handler named like an Object.prototype member finds only itself.
    const declarations: Record<string, HandlerDeclaration> = Object.create(null);
    for (const [handler, spec] of Object.entries(handlers)) {
      declarations[handler] = Object.freeze({ ref: refs[handler], spec });
    }
    const fn = Object.defineProperties(
      function stateFactory(props) {
        return makeInstance<TProps, TVariants, TSignals>(fn, props);
      } as StateVariant<TProps, TVariants, TSignals>,
      {
        [Symbol.toStringTag]: { value: variant, enumerable: false, writable: false, configurable: false },
        [Symbol.toPrimitive]: {
          value: () => `${String(def)}.${variant}`,
          enumerable: false,
          writable: false,
          configurable: false,
        },
        [DEF]: { value: def, enumerable: false, writable: false, configurable: false },
        // Rows are looked up by a signal's or an outcome's name. Without a prototype, a name like toString or
        // constructor finds only a row defined under it, never an Object.prototype member.
        [SIGNAL_REDUCERS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [FACT_REDUCERS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [FOLD_ROWS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [ANSWER_ROWS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [TAKES]: { value: [], enumerable: false, writable: false, configurable: false },
        [IS_INITIAL]: { value: isInitial, enumerable: false, writable: false, configurable: false },
        [IS_TRANSITIONAL]: { value: isTransitional, enumerable: false, writable: false, configurable: false },
        [IS_ASYNC]: { value: isAsync, enumerable: false, writable: false, configurable: false },
        [HANDLERS]: { value: declarations, enumerable: false, writable: false, configurable: false },
        handlers: { value: Object.freeze(refs), enumerable: false, writable: false, configurable: false },
      },
    );

    return [variant, fn];
  }
}

/**
 * Throws SF092 when a key of `messages`, the signals or the facts (`kind`) the state `state` takes, is not the name of
 * the message listed under it. A row is keyed by the name of the message it takes, so a row keyed by that key would
 * never run.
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
 * Starts a state definition: `defineState<Props>().name("audio").signals(signals).variant("muted").build()`.
 * - A second type argument names the flow's definitions by state name (`defineState<Props, PlayerStates>()`, a
 *   type-only import). The state's rows then read siblings by name through `ctx.read`, fully typed, and import no
 *   other definition.
 * - An instance's props are frozen in place, deep except under a value that is frozen already, which is trusted as
 *   immutable. So code that gives a variant an object its own caller still owns gives a copy.
 */
export function defineState<TProps, TDefs = any>(): StateBuilder<TProps, "", unknown, "", never, TDefs> {
  return new StateBuilder<TProps, "", unknown, "", never, TDefs>();
}

//#endregion

//#region Instances

/** Whether `state` is an instance of any state. */
export function isState(state: unknown): state is StateInstance {
  return typeof state === "object" && state != null && VARIANT in state;
}

/** Whether `value` is a state variant: one of a definition's variants, a function that makes instances. */
export function isVariant(value: unknown): value is StateVariant {
  return typeof value === "function" && DEF in value;
}

/** Whether `obj` is a state's definition. */
export function isStateDef(obj: unknown): obj is StateDefinition {
  return obj != null && typeof obj === "function" && SIGNALS in obj;
}

/**
 * The variant `obj`, an instance, is in. `String(stateVar(instance))` is the variant's full name, `<state>.<variant>`.
 * @throws StateFlowError SF080 when `obj` is no instance
 */
export function stateVar<T>(obj: StateInstance<T> | T): StateVariant<T> {
  if (obj == null || typeof obj !== "object" || !(VARIANT in obj)) {
    throw new StateFlowError("SF080", "Not a state");
  }

  return obj[VARIANT] as StateVariant<T>;
}

/**
 * The variant of `def` declared `{ initial: true }`.
 * @throws StateFlowError SF081 when there is none
 */
export function getInitialState<TProps>(def: StateDefinition<TProps>): StateVariant<TProps> {
  const svar = Object.values(def).find((x) => x[IS_INITIAL]);
  if (svar == null) {
    throw new StateFlowError("SF081", "Initial state variant not found");
  }
  return svar;
}

/** The name of `def`, typed by its definition. */
export function getName<T extends StateDefinition>(def: T): ExtractName<T> {
  return def[Symbol.toStringTag] as ExtractName<T>;
}

/**
 * The outcome names of each definition asked about (see declaredOutcomeNames). A definition is frozen once built, so
 * they never change. A WeakMap, so it holds no definition alive.
 */
const outcomeNamesOf = new WeakMap<AnyDefinition, ReadonlySet<string>>();

/**
 * The names of the outcomes that the handlers of `def`'s variants' options declare, each once. A node of `def`'s state
 * takes no other node's outcome of these names by a row under `outcomes` (takeOutcome in reducers.ts, which asks for
 * every node that has a row of the name at every answer). A handler defineFlow declares is left out: every row of its
 * outcomes names the handler.
 */
export function declaredOutcomeNames(def: AnyDefinition): ReadonlySet<string> {
  let names = outcomeNamesOf.get(def);
  if (names === undefined) {
    // A definition's own enumerable values are its variants.
    const variants: StateVariant[] = Object.values(def);
    names = new Set(
      variants.flatMap((variant) =>
        Object.keys(variant.handlers).flatMap((name) => Object.keys(variant[HANDLERS][name].spec.outcomes)),
      ),
    );
    outcomeNamesOf.set(def, names);
  }
  return names;
}

/**
 * Builds a new immutable instance of the variant `value` from `props`: the parser, sealProps, then
 * {@link instantiate}. Every variant's factory calls it.
 *
 * @throws StateFlowError SF082 when the parser returns anything but a plain object (prototype Object.prototype or
 *   null). The engine rebuilds a node by copying its props without running a constructor, so a class instance would
 *   lose its private fields there.
 */
function makeInstance<TProps, TVariants extends PropertyKey, TSignals>(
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
  sealProps(value, inst);
  return instantiate(value, inst) as StateInstance<TProps, TVariants, TSignals>;
}

/**
 * Makes `props`, which passed the parser and sealProps, an instance of `variant`: gives it the variant and its string
 * form, and freezes it. makeInstance ends with it. The engine's rebuild of a node whose nested states changed (rebuild
 * in tree.ts) calls it directly, so a rebuild runs no user code:
 * - no parser, which could throw where a step has no branch for it;
 * - no sealProps: the props passed it when the instance rebuilt was made, and only positions that held a nested state
 *   change, each to another nested state.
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

/**
 * What a state definition does when called: its instance in a snapshot, or in the snapshot a row's ctx carries.
 * @throws StateFlowError SF083 when there is no snapshot, or it has no state of the name; SF084 when the state there
 *   is not an instance of `def`
 */
function extract(def: AnyDefinition, snapshotOrCtx: unknown): StateInstance {
  const name = def[Symbol.toStringTag];
  // A row's ctx carries its snapshot under a symbol rather than holding the states itself, so no state name clashes
  // with ctx's own keys.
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

/** The names of an instance's variants, from its definition's type. */
type VariantNamesOf<I> = I extends StateInstance<any, infer V, any, any> ? Exclude<V & string, ""> : never;

// Type-only key, which no object holds at run time. isIn narrows to a type that carries the names it checked, so the
// narrowed type always differs from the instance's own. Were it the same, TypeScript would narrow a false answer to
// undefined or never, where it should leave the type as it was.
declare const CHECKED_BY_IS_IN: unique symbol;

/** What isIn adds to the type of an instance it found in one of the variants `N`. A type of its own, as InstanceBase
 * is, so that a product's declarations write it by its name: the key above no file can import. */
export type InVariant<N> = { readonly [CHECKED_BY_IS_IN]: N };

/**
 * Whether `instance` is in one of the named variants, typed by its definition: `isIn(ctx.read("driver"),
 * "registering")`.
 * - False for undefined, so an event's builder reads `isIn(after, "failed") ? after.error : null`.
 * - Where it answers true, `instance` is narrowed to a defined instance.
 */
export function isIn<I extends StateInstance<any, any, any, any>, N extends VariantNamesOf<I>>(
  instance: I | undefined,
  ...names: N[]
): instance is I & InVariant<N> {
  return instance !== undefined && (names as string[]).includes(stateVar(instance)[Symbol.toStringTag]);
}

//#endregion

//#region Rows

/**
 * How many defineFlow calls have declared handlers so far, in every flow. A target checks again that every declared
 * handler is set at its next send when this has changed since its last check (see checkHandlersSet in stand-ins.ts): a
 * defineFlow may run after the target's first send, and a handler it declares there would otherwise be skipped, with
 * nothing set for it (see declaredFor in handlers.ts). A module that imports it reads the current count: an imported
 * `let` is a live binding.
 */
export let flowsDeclaringHandlers = 0;

/** Whether defineFlow has filled the records of `variant`: it freezes them once filled, and they never change after. */
export function isFlowDefined(variant: StateVariant): boolean {
  return Object.isFrozen(variant[SIGNAL_REDUCERS]);
}

/**
 * Gives `variant` its rows and its handlers, once, as one object of optional groups (the types: Rows in rows.ts), and
 * returns the refs of the handlers it declares, by name.
 * - `signals` and `facts`: a row per signal or fact its state takes, which decides what the node becomes (see
 *   {@link ReducerReturn}).
 * - `handlers`: the variant's handlers, each `{ on, args, outcomes }`: when it runs (see each member of HandlerSpec),
 *   how its arguments are built, and what it may answer, each outcome with its row (`ok<D>("...").row(fn)`) where its
 *   moment gives it one:
 *   - an ok outcome with data of an enter, update or transition handler: the row folds the data into the node. Each
 *     such outcome needs one.
 *   - an outcome of a background handler: the row decides the outcome's step, as a signal's row does. One with data
 *     and a refusal need one.
 *   Each handler's ref, `<state>.<variant>.<name>`, is what StateManager.addHandler registers its implementation by.
 *   A variant whose options declare handlers declares none here: one of the same name would take that one's place.
 * - `takes`: entries `{ from: () => [refs], rows }`, by which the variant takes other states' outcomes: a row per
 *   outcome name, which takes that outcome of each handler `from` returns. A row may name a handler of a state the
 *   flow never holds: it is accepted and never runs.
 * - `failure`: the row that takes what led to a failed step (see {@link FailureData}).
 * - `outcomes`, a row per outcome name, for a variant whose options declare its handlers:
 *   - an ok outcome with data of the variant's enter, update or transition handler: the row folds the data into the
 *     node. Each such outcome needs one.
 *   - an outcome of its background handler: the row decides the outcome's step, as a signal's row does.
 *   - a name the variant does not declare: the row takes another state's outcome of that name.
 *   - FAILURE: the row takes what led to a failed step.
 * - A row given as undefined is no row.
 *
 * @example ```ts
 * export const lampOn = defineFlow(lamp.on, {
 *   signals: { switchOff: (l) => lamp.off(l) },
 *   handlers: {
 *     shine: {
 *       on: "enter",
 *       args: (l) => ({ level: l.level }),
 *       outcomes: { lit: ok<{ watts: number }>("the bulb lit").row((l, { watts }) => ({ ...l, watts })) },
 *     },
 *   },
 * });
 * defineFlow(meter.idle, {
 *   takes: [{ from: () => [lampOn.shine], rows: { lit: (m, { watts }) => ({ ...m, watts }) } }],
 * });
 * ```
 *
 * The return type is written out member by member, so a product's declarations show each ref with its id and its
 * declaration, and no row.
 *
 * @throws StateFlowError SF093 when the variant has its rows already
 */
export function defineFlow<
  V extends StateVariant,
  // Its constraint keeps each `on` its literal; its default, for a flow that declares no handler, leaves its rows no
  // call to ask for.
  H extends Readonly<Record<string, { readonly on: Moment }>> = NoHandlers,
  T extends readonly RefsInPlaceOrAsConst[] = [],
>(variant: V, rows: Rows<V, H, T>): { readonly [N in keyof H & string]: RefOf<V, N, H[N]> } {
  if (isFlowDefined(variant)) {
    throw new StateFlowError("SF093", `Flow is already defined: ${String(variant)}`);
  }
  // A message reaches a variant's rows by its name alone, a signal's and a fact's alike, so a name has one row: one
  // under `facts` takes the place of one under `signals`. The state's facts' names say which record the row goes in.
  const messageRows = definedRows({ ...rows.signals, ...rows.facts });
  const factNames = Object.keys(variant[DEF][FACTS] as object);
  for (const name of Object.keys(messageRows)) {
    const record = factNames.includes(name) ? variant[FACT_REDUCERS] : variant[SIGNAL_REDUCERS];
    Object.assign(record, { [name]: messageRows[name] });
  }
  // Each outcome row goes in the record of what it returns:
  // - FOLD_ROWS: FAILURE's row, and the row of a name the variant's enter, update or transition handlers declare. It
  //   returns the node in its variant, with the outcome's data folded in.
  // - ANSWER_ROWS: every other row. It decides a step, as a signal's row does.
  // No name needs both: a state that declares a name takes no other node's outcome of it (takeOutcome in reducers.ts).
  // The rows under `outcomes` are those of the handlers the variant's options declare, whose refs `handlers` holds.
  const stepOutcomeNames = Object.keys(variant.handlers)
    .map((name) => variant[HANDLERS][name].spec)
    .filter(({ on }) => on === "enter" || on === "update" || on === "transition")
    .flatMap((spec) => Object.keys(spec.outcomes));
  const outcomeRows = definedRows(rows.outcomes ?? {});
  for (const name of Reflect.ownKeys(outcomeRows)) {
    const isFoldRow = name === FAILURE || stepOutcomeNames.includes(name as string);
    Object.assign(isFoldRow ? variant[FOLD_ROWS] : variant[ANSWER_ROWS], { [name]: outcomeRows[name] });
  }

  // The handlers it declares, each with its ref; their outcomes carry their rows (see OutcomeSpec.row).
  const declared = Object.entries((rows.handlers ?? {}) as HandlerSpecs);
  // A ref's declaration is in its type only (see HandlerRef), hence the cast.
  const refs = Object.fromEntries(
    declared.map(([name]) => [name, Object.freeze({ id: `${String(variant)}.${name}` }) as HandlerRef]),
  );
  for (const [name, spec] of declared) {
    Object.assign(variant[HANDLERS], { [name]: Object.freeze({ ref: refs[name], spec }) });
  }
  if (declared.length > 0) {
    flowsDeclaringHandlers += 1;
  }
  const takes = (rows.takes ?? []) as readonly TakesEntry[];
  (variant[TAKES] as TakesEntry[]).push(
    ...takes.map((entry) => ({ from: entry.from, rows: definedRows(entry.rows) as TakesEntry["rows"] })),
  );
  if (rows.failure !== undefined) {
    Object.defineProperty(variant, FAILURE_ROW, { value: rows.failure, enumerable: false, writable: false });
  }

  for (const record of [SIGNAL_REDUCERS, FACT_REDUCERS, FOLD_ROWS, ANSWER_ROWS, HANDLERS, TAKES] as const) {
    Object.freeze(variant[record]);
  }
  return Object.freeze(refs) as { readonly [N in keyof H & string]: RefOf<V, N, H[N]> };
}

/**
 * The rows that `variant` has by its `takes`, one per ref an entry's `from` returns and outcome name it has a row for:
 * `handler` is the ref's id, `name` the outcome's. Each `from` runs here, so every state file has loaded by then.
 * - Kept for a variant whose records defineFlow has filled (see isFlowDefined), so each `from` runs and the check
 *   below scans once per variant, not at each walk of each target's tree (see reducersOf in reducers.ts). applyFlow
 *   asks for every variant its flow holds, so a `from` that throws and SF105 surface there; for a variant whose
 *   defineFlow runs later, at the first send that walks it.
 * - For a variant whose defineFlow has not run, none, and nothing is kept.
 *
 * @throws StateFlowError SF105 when `takes` lists one handler's outcome twice: the type of `takes` checks each entry
 *   alone, and an entry's refs one by one.
 */
export function takenRowsOf(variant: StateVariant): readonly TakenRow[] {
  const kept = takenRows.get(variant);
  if (kept !== undefined) {
    return kept;
  }
  const taken = variant[TAKES].flatMap(({ from, rows }) =>
    from().flatMap((ref) => Object.entries(rows).map(([name, row]) => ({ handler: ref.id, name, row }))),
  );
  const keys = taken.map(({ handler, name }) => `${handler}:${name}`);
  const repeated = keys.find((key, i) => keys.indexOf(key) !== i);
  if (repeated !== undefined) {
    throw new StateFlowError("SF105", `${String(variant)}: takes ${repeated} twice`);
  }
  if (isFlowDefined(variant)) {
    takenRows.set(variant, taken);
  }
  return taken;
}

/** A row by which a variant takes the outcome `name` of the handler whose id is `handler` (see takenRowsOf). */
type TakenRow = { readonly handler: string; readonly name: string; readonly row: Row };

/** The rows each filled variant takes (see takenRowsOf). A WeakMap, so it holds no variant alive. */
const takenRows = new WeakMap<StateVariant, readonly TakenRow[]>();

/**
 * `rows` without the names whose row is undefined. defineFlow takes undefined under a name without a cast, and it
 * means no row, as a name left out does. Reflect.ownKeys, unlike Object.entries, lists symbol keys, so FAILURE's row
 * is kept, or dropped when undefined.
 */
function definedRows(rows: object): Readonly<Record<PropertyKey, unknown>> {
  const byName = rows as Readonly<Record<PropertyKey, unknown>>;
  return Object.fromEntries(
    Reflect.ownKeys(byName)
      .filter((name) => byName[name] !== undefined)
      .map((name) => [name, byName[name]]),
  );
}

//#endregion
