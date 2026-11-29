/**
 * Defining states: defineState builds a state's definition, whose variants make its instances, and defineFlow gives
 * each variant its rows.
 *
 * @example ```ts
 * const audio = defineState<{ volume: number }>().name("audio").signals({ mute, unmute })
 *   .variant("unmuted", { initial: true }).variant("muted").build();
 * defineFlow(audio.unmuted, { signals: { mute: (s) => audio.muted(s) } });
 * defineFlow(audio.muted, { signals: { unmute: (s) => audio.unmuted(s) } });
 * ```
 */

import { emptyItems, type Items } from "./collections";
import type { HandlerRef, HandlerSpec, HandlerSpecs, Moment, TimedOutSpec } from "./outcomes";
import type { StateResult } from "./result";
import type { Rows } from "./rows";
import { sealProps } from "./seal-props";
import type { Message, ReducerContext, SignalReducers } from "./signal";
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
  OUTCOME_ROWS,
  PARSER,
  SIGNAL_REDUCERS,
  SIGNALS,
  SNAPSHOT,
  STRING_REPR,
  VARIANT,
} from "./symbols";
import { declaredTree } from "./tree";
import { type Infer, isPlainObject, StateFlowError, serializeDebug } from "./utils";

//#region Helper Types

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

/** A flow's state instances by state name: what a reducer's ctx carries. */
export type FlowSnapshot = Readonly<Record<string, StateInstance>>;

/**
 * What led to a failed step, as a row keyed FAILURE gets it: one record for every kind, which the failed step builds
 * from the refusal (runFailedStep in step.ts). Which fields hold what, by `kind`:
 *
 * | kind | the failure | reason | error | outcome, data |
 * |---|---|---|---|---|
 * | rejected | the refusal of the step, or of a transition's work or end step, was a Rejected | its message, if any | undefined | the name of the rejected outcome that refused and its data |
 * | error | that refusal was an Error: a handler threw, or an outcome did not fold | the error's message | the Error; an AggregateError when two merged | none |
 * | timeout | a transition's work outlasted its timeoutMs | the error's message | the TransitionAborted of kind timeout | none |
 * | aborted | an accepted abort's own step was refused; the failed step ends the aborted transition in its failed | as for rejected or error, by the refusal | as for rejected or error | as for rejected |
 *
 * `outcome` and `data` are keys the object does not have, not keys set to undefined, when there is none. `data` is a
 * frozen shallow copy; deeper, it is the handler's own object. Of two refusals that merged, the earlier Rejected's.
 */
export type FailureData = {
  kind: "rejected" | "error" | "timeout" | "aborted";
  reason?: string;
  error?: unknown;
  outcome?: string;
  data?: Readonly<Record<string, unknown>>;
};

/** The handlers of a variant that declares none. */
export type NoHandlers = Record<never, never>;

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
 * A state's definition: a function that returns the state's instance in a snapshot, whose members are its variants by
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
  /** This state's instance in a snapshot, or in the snapshot a reducer's ctx carries: `power(ctx)`. */
  (snapshotOrCtx: unknown): StateInstance<TProps, TVariants, TSignals, TName>;
  /**
   * An empty {@link Items} of this state's instances: a map, or with `key` a set keyed by each element. A prop
   * that holds it holds nested states.
   */
  items<K = string>(options?: {
    key: (item: StateInstance<TProps, TVariants, TSignals>) => K;
  }): Items<StateDefinition<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts>, K>;
  readonly [Symbol.toStringTag]: TName;
  readonly [SIGNALS]: TSignals;
  readonly [FACTS]: TFacts;
  /** By prop, a function that returns the definition whose nested states the prop holds (see `.holds()`); empty when
   * the state declares nothing it holds. */
  // AnyDefinition written out: the alias names this type, and TypeScript reports a definition type of nine parameters
  // that refers to it through that alias as circular.
  readonly [HOLDS]: Readonly<Record<string, () => StateDefinition<any, never, any, any>>>;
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
  // Its definition, typed by the props, signals, name and facts it shares with the variant.
  readonly [DEF]: StateDefinition<TProps, "", TSignals, TName, string, any, NoHandlers, TFacts>;
  readonly [SIGNAL_REDUCERS]: SignalReducers<TProps, TSignals, TDefs>;
  /** Its rows of outcomes by outcome name, and its row of FAILURE, as defineFlow gave them: fold rows (see FoldRow in
   * rows.ts), which return props, and rows of a background handler's or another state's outcome, which answer as a
   * signal's reducer does. */
  readonly [OUTCOME_ROWS]: Readonly<
    Partial<Record<string | typeof FAILURE, (state: TProps, data: unknown, ctx: ReducerContext<TDefs>) => unknown>>
  >;
  readonly [IS_INITIAL]: boolean;
  readonly [IS_TRANSITIONAL]: boolean;
  readonly [IS_ASYNC]: TAsync;
  /** The declarations of the handlers the variant declares, by name. */
  readonly [HANDLERS]: THandlers;
  /** One ref per handler the variant declares, by name: what code registers its implementation by and names it by. */
  readonly handlers: {
    readonly [K in keyof THandlers & string]: HandlerRef<`${TName}.${TVariant}.${K}`, THandlers[K]>;
  };

  (props: TProps): StateInstance<TProps, TVariants, TSignals, TName>;
};

/**
 * An instance of a state: its props, frozen, and its variant. The state's name, `TName`, is part of the type, through
 * the variant, so instances of two states with the same props are not of one type. Its type parameters: see
 * StateDefinition.
 */
export type StateInstance<
  TProps = unknown,
  TVariants extends PropertyKey = string,
  TSignals = unknown,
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
 * @throws StateFlowError when the parser returns anything except a plain object (prototype Object.prototype or null):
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
  sealProps(value, inst); // freezes the props' data and checks the nested states they hold against `.holds()`
  return instantiate(value, inst) as StateInstance<TProps, TVariants, TSignals>;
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

/** Options of a variant (see `variant()` of the state builder). */
interface VariantOptions<TAsync extends boolean, THandlers> {
  /** The variant applyFlow starts the state in; one per state. */
  initial?: boolean;
  /**
   * A variant a node holds only between a declared transition's temp step and its end: it is that transition's temp,
   * and its rows are the abort rows of the transitions that pass through it. A row's answer that would leave a node
   * in it otherwise is an Error. Not with `initial` or `async`.
   */
  transitional?: boolean;
  /**
   * A variant whose entry waits for the world: a node enters it only as the next of a declared transition, whose
   * work is its transition handlers, which only such a variant declares. Any other entry into it is an Error: an ok
   * answer, a temp or a failed, an initial snapshot. Not with `initial` or `transitional`.
   */
  async?: TAsync;
  /**
   * The handlers the variant declares, by name, each `{ on, args, outcomes }`: when it runs (see each member of
   * HandlerSpec), how its arguments are built, and what it may answer; StateManager.addHandler registers each one's
   * implementation.
   */
  handlers?: THandlers;
}

/**
 * The handlers `.variant()` takes, `H`, inferred from the object given, intersected with the same handlers typed by
 * the state: each a HandlerSpec of `TProps` and `TDefs`, and off an asynchronous variant one whose `on` is no
 * "transition". Inference leaves out a function whose parameters are untyped, so `H` alone would type each `args`
 * builder's parameters by nothing; the intersection types them by the state.
 */
type StateTypedHandlers<H, TProps, TDefs, TIsAsync extends boolean> = H & {
  readonly [K in keyof H]: HandlerSpec<TProps, TDefs> &
    ([TIsAsync] extends [true] ? unknown : { readonly on: Exclude<Moment, "transition"> });
};

/** The definition's own members, which no variant can be named: the definition is a function, which has a name, a
 * length, a caller and arguments, and it carries its `items` and its declared `events`. */
const MEMBER_NAMES = ["items", "name", "length", "caller", "arguments", "events"] as const;

/** One `.variant()` call: the variant's name, its flags, and its handlers. */
type VariantSpec<TVariants> = {
  name: TVariants;
  isInitial: boolean;
  isTransitional: boolean;
  isAsync: boolean;
  handlers: HandlerSpecs;
};

/** Builds a state's definition (see defineState); each method returns the builder. Its type parameters, those of the
 * definition it builds: see StateDefinition. */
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
  #signals?: TSignals;

  #facts?: TFacts;

  readonly #variants: Array<VariantSpec<TVariants>> = [];

  #holds: Readonly<Record<string, () => AnyDefinition>> = {};

  #events: Readonly<Record<string, EventBuilder<any>>> = {};

  #parser: Parser<TProps> = (v: object) => ({ ...v }) as TProps;

  #stringRepr: StringRepr<TProps, TVariants, TSignals> = (v) => serializeDebug(v);

  #name: TName = "" as TName;

  name<TNewName extends string>(
    name: TNewName,
  ): StateBuilder<TProps, TVariants, TSignals, TNewName, TAsync, TDefs, THandlers, TFacts, TEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TSignals,
      TNewName,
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
   * The signals the state takes, what defineSignal makes, each keyed by its name: a variant's reducer keyed by a
   * signal's name runs for it. Optional: a state without signals has no signal reducers. No name may be one of its
   * facts' (see `.facts()`).
   */
  signals<TArgSignals extends { readonly [K in keyof TArgSignals]: (...args: never[]) => Message<"signal"> }>(
    signals: TArgSignals & { readonly [K in keyof TFacts]?: never },
  ): StateBuilder<TProps, TVariants, TArgSignals, TName, TAsync, TDefs, THandlers, TFacts, TEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TArgSignals,
      TName,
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
   * The facts the state takes, what defineFact makes, each keyed by its name: a variant's reducer under `facts` keyed
   * by a fact's name runs for it (see defineFlow). Optional: a state without facts has no fact reducers. A variant
   * keeps the reducers of its signals and of its facts in one record by name, so no name may be one of its signals'.
   * The kind a log entry names is the message's factory's.
   */
  facts<TArgFacts extends { readonly [K in keyof TArgFacts]: (...args: never[]) => Message<"fact"> }>(
    facts: TArgFacts & { readonly [K in keyof TSignals]?: never },
  ): StateBuilder<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TArgFacts, TEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TSignals,
      TName,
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
   * Adds a variant. `options.async`, written as the literal `true`, marks it asynchronous in its type too, so only an
   * asynchronous variant's transition handlers compile. `options.handlers` declares its handlers, typed: each handler's
   * arguments are what its builder returns, and its outcomes' data the types `ok<D>()` and `rejected<D>()` name; an
   * exit handler declares no ok outcome with data, and a commit handler no data and no refusal.
   *
   * @throws StateFlowError when `options.initial` is set and another variant is initial already, or together with
   *   `options.transitional` or `options.async`: applyFlow commits the initial variant with no transition. Also when
   *   `options.transitional` and `options.async` are both set: a temp is entered synchronously, an asynchronous variant
   *   only as a transition's next. Also when two handlers of `options.handlers` declare one outcome name: the variant
   *   has one row per name.
   */
  variant<
    TVariant extends string,
    TIsAsync extends boolean = false,
    TVariantHandlers extends Readonly<Record<string, HandlerSpec<TProps, TDefs>>> = NoHandlers,
  >(
    // One of the definition's own members does not compile here; a name typed as a string build() refuses.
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
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants | TVariant,
      TSignals,
      TName,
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
    const handlers = options.handlers ?? {};
    // The variant's rows are keyed by name alone, so one name takes one row.
    const names = Object.values(handlers as HandlerSpecs).flatMap((spec) => Object.keys(spec.outcomes));
    const repeated = names.find((name, i) => names.indexOf(name) !== i);
    if (repeated !== undefined) {
      throw new StateFlowError("SF097", `${variant}: ${repeated} is declared twice among its handlers' outcomes`);
    }
    self.#variants.push({ name: variant, isInitial, isTransitional, isAsync, handlers });
    return self;
  }

  /**
   * The props that hold nested states, each with the state it holds: an instance of that state, null, or its Items
   * (`state.items()`). A prop names the state, or a function that returns it where the state is not built yet, as for a
   * state that holds itself, directly or through other states (`.holds({ children: () => folder })`). It compiles only
   * when each key is a prop typed as that state's instance, its Items, null or undefined. Building an instance checks
   * it: a prop holds a nested state or an Items only where it is declared here, of the definition named, and an Items
   * is checked by its definition, not item by item. A state that declares nothing it holds holds no nested state.
   * Only string-keyed props are looked at: a nested state under a symbol-keyed prop is neither checked nor a node.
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
   * The state's events, each a builder by name; `state.events.<name>` is what `listen()` takes. At each delivery point
   * (a lock's release, a commit made with no lock, a declared transition's temp step; see events.ts) a builder gets
   * each node of the state that changed since the last one, as it was and as it is, and a top-level state also when
   * only other states changed. What it returns is delivered to the event's listeners on a later turn of the flow's
   * timers; undefined delivers nothing.
   */
  events<
    TArgEvents extends Readonly<Record<string, EventBuilder<StateInstance<TProps, TVariants, TSignals, TName>, TDefs>>>,
  >(
    events: TArgEvents,
  ): StateBuilder<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts, TArgEvents> {
    const self = this as unknown as StateBuilder<
      TProps,
      TVariants,
      TSignals,
      TName,
      TAsync,
      TDefs,
      THandlers,
      TFacts,
      TArgEvents
    >;
    self.#events = events;
    return self;
  }

  /**
   * The function every variant's factory gives its input to, which returns the instance's props as a plain object;
   * by default a shallow copy. The props it returns are frozen in place (see defineState), so it copies whatever it
   * keeps of an object the caller still owns.
   */
  parser(func: (val: object) => TProps): this {
    this.#parser = func;
    return this;
  }

  stringRepr(func: (val: StateInstance<TProps, TVariants, TSignals>) => string): this {
    this.#stringRepr = func;
    return this;
  }

  /**
   * @throws StateFlowError when the state has no name or no variant, a variant takes the name of one of the
   *   definition's own members (see MEMBER_NAMES), or a key of the signals or the facts is not the name of the signal
   *   or fact listed under it: a reducer is keyed by the name of the message it takes, so a reducer keyed by that key
   *   would never run.
   */
  build(): StateDefinition<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts, TEvents> {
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

    const taken = this.#variants.find((spec) => (MEMBER_NAMES as readonly string[]).includes(String(spec.name)));
    if (taken !== undefined) {
      throw new StateFlowError(
        "SF091",
        `${name}: a variant cannot be named ${String(taken.name)}: the definition has a member of that name`,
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

  private buildFactories(
    def: StateDefinition<TProps, TVariants, TSignals, TName, TAsync, TDefs, THandlers, TFacts, TEvents>,
    { name: variant, isInitial, isTransitional, isAsync, handlers }: VariantSpec<TVariants>,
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
        // Reducers are looked up by a signal's or an outcome's name; without a prototype, a name like toString or
        // constructor finds only a reducer defined under it, never an Object.prototype member.
        [SIGNAL_REDUCERS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [OUTCOME_ROWS]: { value: Object.create(null), enumerable: false, writable: false, configurable: false },
        [IS_INITIAL]: { value: isInitial, enumerable: false, writable: false, configurable: false },
        [IS_TRANSITIONAL]: { value: isTransitional, enumerable: false, writable: false, configurable: false },
        [IS_ASYNC]: { value: isAsync, enumerable: false, writable: false, configurable: false },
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
 * Starts a state definition: `defineState<Props>().name("audio").signals(signals).variant("muted").build()`. A second
 * type argument names the flow's definitions by state name (`defineState<Props, PlayerStates>()`, a type-only import),
 * so the state's reducers read siblings by name through `ctx.read` with full types and import no other definition.
 * An instance's props are frozen in place, deep except under a value that is frozen already, which is trusted as
 * immutable: code that gives a variant an object its own caller still owns freezes that object, so it gives a copy.
 */
export function defineState<TProps, TDefs = any>(): StateBuilder<TProps, "", unknown, "", never, TDefs> {
  return new StateBuilder<TProps, "", unknown, "", never, TDefs>();
}

/**
 * The definitions `states`, with those their `.holds()` declare at any depth, each once in pre-order, as plain data a
 * report or a diagram is built from: per definition its name, signals, facts, `holds` (prop to held state's name),
 * events and variants; per variant its name, its `initial`, `transitional` and `async` marks, the names its rows take
 * by defineFlow's groups (`signals`, `facts`, `outcomeRows`, which leaves FAILURE out), and its declared handlers,
 * each with its id, its moment and its outcomes' names and kinds (a timedOut's with `timeoutMs`). Everything is listed
 * in the order it was declared, variants as JavaScript orders an object's keys (integer names first). Transitions are
 * not listed: they exist only as what a row returns.
 */
export function listStates(states: readonly AnyDefinition[]) {
  return [...declaredTree(states)].map((def) => {
    const facts = Object.keys(def[FACTS] as object);
    return {
      name: String(def),
      signals: Object.keys(def[SIGNALS] as object),
      facts,
      holds: Object.fromEntries(Object.entries(def[HOLDS]).map(([prop, held]) => [prop, String(held())])),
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
          outcomeRows: Object.keys(variant[OUTCOME_ROWS]),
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

// Type-only key, which no object holds at run time. isIn narrows to a type that carries the names it checked, so the
// narrowed type always differs from the instance's own: were it the same, TypeScript would narrow a false answer to
// undefined or never, where it should leave the type as it was.
declare const CHECKED_BY_IS_IN: unique symbol;

/**
 * Whether `instance` is in one of the named variants, typed by its definition: `isIn(ctx.read("driver"),
 * "registering")`; false for undefined, so an event's builder reads `isIn(after, "failed") ? after.error : null`.
 * Where it answers true, `instance` is narrowed to a defined instance.
 */
export function isIn<I extends StateInstance<any, any, any, any>, N extends VariantNamesOf<I>>(
  instance: I | undefined,
  ...names: N[]
): instance is I & { readonly [CHECKED_BY_IS_IN]: N } {
  return instance !== undefined && (names as string[]).includes(stateVar(instance)[Symbol.toStringTag]);
}

/**
 * Gives `variant` its rows, once, as one object of three optional groups. Under `signals` and `facts`, a row per
 * signal or fact its state takes, which decides what the node becomes (see {@link ReducerReturn}). Under `outcomes`, a
 * row per outcome name: a row of an outcome with data that the variant's enter, update or transition handler answers
 * folds that data into the node, and each such outcome needs one (see FoldRow in rows.ts); a row of its background
 * handler's outcome decides that outcome's step as a signal's row does; a row under a name the variant does not
 * declare takes another state's outcome of that name; a row keyed FAILURE takes what led to a failed step (see
 * {@link FailureData}). A row given as undefined is no row.
 *
 * @throws StateFlowError when the variant has its rows already
 */
export function defineFlow<V extends StateVariant>(variant: V, rows: Rows<V>): void {
  if (Object.isFrozen(variant[SIGNAL_REDUCERS])) {
    throw new StateFlowError("SF093", `Flow is already defined: ${String(variant)}`);
  }
  // The engine reduces a fact as a signal, so a fact's reducer joins the signal reducers by its name.
  Object.assign(variant[SIGNAL_REDUCERS], definedRows({ ...rows.signals, ...rows.facts }));
  Object.freeze(variant[SIGNAL_REDUCERS]);
  Object.assign(variant[OUTCOME_ROWS], definedRows(rows.outcomes ?? {}));
  Object.freeze(variant[OUTCOME_ROWS]);
}

/**
 * `rows` without the names whose row is undefined: defineFlow takes undefined under a name without a cast, and it
 * means no row, as a name left out does. Reflect.ownKeys, unlike Object.entries, lists symbol keys, so FAILURE's row
 * is kept, or dropped when undefined.
 */
function definedRows(rows: object): object {
  const byName = rows as Readonly<Record<PropertyKey, unknown>>;
  return Object.fromEntries(
    Reflect.ownKeys(byName)
      .filter((name) => byName[name] !== undefined)
      .map((name) => [name, byName[name]]),
  );
}
