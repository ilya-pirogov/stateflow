/**
 * Signals and facts: what a caller sends to a flow's target, and what its reducers take. A signal is what the
 * application asks for, a fact what the world reports; the engine reduces both alike.
 *
 * @example ```ts
 *   const signals = {
 *     mute: defineSignal("mute"),
 *     unmute: defineSignal("unmute"),
 *     volume: defineSignal<{ volume: number }>("volume"),
 *   };
 *
 *   await using send = await lock(target);
 *   // the result at once: OK, Ignored, Rejected or Error, or InTransition while a declared transition runs
 *   const res1 = send(signals.unmute());
 *   // the outcome, after a declared transition's end
 *   const res2 = await send(signals.volume({ volume: 0.7 })).done();
 * ```
 */

import type { InstanceOf, ReducerReturn, StateInstance } from "./state";
import { MESSAGE_KIND, SIGNAL } from "./symbols";
import { type Infer, serializeDebug } from "./utils";

/**
 * What sent a message: `signal`, the application asking for something (defineSignal); `fact`, the world reporting
 * what happened (defineFact); `outcome`, a background handler answering, which only the engine sends, so no Message
 * has it; `release`, a lock's release, whose log entry records the declared events it decided, and which no one sends.
 * The log entry of the message's step names it (see StateFlowLogEntry).
 */
export type MessageKind = "signal" | "fact" | "outcome" | "release";

/**
 * A message the engine dispatches, with its payload `TArgs` as its own props: a signal or a fact a caller sends (see
 * Message), a background handler's outcome (see OutcomeMessage), or the release of a lock, which names the log entry of
 * the events it decided. Its string tag is its name.
 */
export type Signal<TArgs = unknown> = {
  [SIGNAL]: true;
  readonly [MESSAGE_KIND]: MessageKind;
  [Symbol.toStringTag]: string;
} & TArgs;

/** A message defineSignal or defineFact makes, one a caller sends: a signal or a fact (`K` says which), never a
 * background handler's outcome. */
export interface Message<K extends "signal" | "fact" = "signal" | "fact"> extends Signal {
  readonly [MESSAGE_KIND]: K;
}

/**
 * A background handler's answer as the engine sends it, through its queues, its taps and its log: a message of kind
 * outcome, named `<handler id>:<outcome>` (see `handlers` in the options of a variant).
 */
export interface OutcomeMessage extends Signal {
  readonly [MESSAGE_KIND]: "outcome";
  /** The id of the background handler that answered, `<state>.<variant>.<name>`. */
  readonly handler: string;
  /** The path of the node it ran on, as the log names it. */
  readonly path: string;
  /** The name of the outcome it answered. */
  readonly outcome: string;
  /** The outcome's data, undefined for one without. */
  readonly data: unknown;
}

/**
 * What defineSignal and defineFact return: the factory of the message of kind `K`, a signal or a fact, named by its
 * toStringTag, which takes the payload `TArgs` when the message has one and nothing otherwise. The kind is in the type
 * so that `.signals()` takes signals only and `.facts()` facts only; `K` defaults to a signal, what defineSignal makes,
 * where a `Message` with no `K` is either kind. The check wraps `TArgs` in a one-element tuple so
 * that it does not distribute over a union: a union payload gives one factory that takes any member of the union,
 * where a bare `TArgs extends ...` would give a union of factories, one per member, which no argument can call.
 */
export type SignalDefinition<TArgs = void, K extends "signal" | "fact" = "signal"> = [TArgs] extends [
  Record<string, unknown>,
]
  ? { [Symbol.toStringTag]: string } & ((props: TArgs) => Message<K> & TArgs)
  : { [Symbol.toStringTag]: string } & (() => Message<K>);

/**
 * Creates a new signal definition that can trigger state transitions.
 *
 * @param name - The signal's name: a variant's reducer keyed by it runs for the signal
 * @param stringRepr - The payload's string form in a signal's own string form, `name{payload}`; serializeDebug by
 *   default
 * @returns Function to create signal instances, optionally with parameters
 *
 * @example
 * ```ts
 * const signals = {
 *   play: defineSignal("play"),
 *   seek: defineSignal<{time: number}>("seek"),
 *   volume: defineSignal<{level: number}>("volume")
 * };
 * ```
 */
// biome-ignore lint/suspicious/noConfusingVoidType: `void` is the intended "no payload" marker for parameterless signals.
export function defineSignal<TArgs extends Record<string, unknown> | void = void>(
  name: string,
  stringRepr?: (args: TArgs) => string,
): SignalDefinition<TArgs> {
  return defineMessage("signal", name, stringRepr);
}

/**
 * Creates a fact definition: what the world reports, as a WebSocket's frame or a track that ended, where a signal is
 * what the application asks for. A fact is made, sent and reduced as a signal is; a state lists the facts it takes
 * with `.facts()`, and a variant's rows for them go under `facts` in defineFlow. The log entry of its step has
 * `messageKind` fact.
 *
 * @param name - The fact's name: a variant's row keyed by it runs for the fact
 * @param stringRepr - The payload's string form in the fact's own string form, `name{payload}`; serializeDebug by
 *   default
 *
 * @example
 * ```ts
 * const facts = {
 *   trackEnded: defineFact("trackEnded"),
 *   frame: defineFact<{ data: string }>("frame"),
 * };
 * ```
 */
// biome-ignore lint/suspicious/noConfusingVoidType: `void` is the intended "no payload" marker for parameterless facts.
export function defineFact<TArgs extends Record<string, unknown> | void = void>(
  name: string,
  stringRepr?: (args: TArgs) => string,
): SignalDefinition<TArgs, "fact"> {
  return defineMessage("fact", name, stringRepr);
}

/** The factory of the messages of kind `kind` named `name` (see defineSignal and defineFact). */
// biome-ignore lint/suspicious/noConfusingVoidType: `void` is the intended "no payload" marker for parameterless messages.
function defineMessage<TArgs extends Record<string, unknown> | void, K extends "signal" | "fact">(
  kind: K,
  name: string,
  stringRepr = (args: TArgs) => serializeDebug(args),
): SignalDefinition<TArgs, K> {
  const fn = (p?: Record<string, unknown>) => {
    return Object.freeze({
      ...p,
      [SIGNAL]: true,
      [MESSAGE_KIND]: kind,
      [Symbol.toStringTag]: name,
      [Symbol.toPrimitive]: () => `${name}{${stringRepr(p as TArgs)}}`,
    });
  };
  Reflect.defineProperty(fn, Symbol.toStringTag, {
    value: name,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  return fn as unknown as SignalDefinition<TArgs, K>;
}

/**
 * A reducer's third argument. A top-level state's definition called on it reads that state in the snapshot the reducer
 * runs on: `power(ctx).on`. A signal reducer runs on the snapshot from before the signal; a row that folds its own
 * node's outcome on the step's target as folded so far, and one that takes another state's outcome on the snapshot the
 * step started from. A nested state reads its parent through `parent`. It is frozen, so a write to it fails: in
 * strict-mode code, which modules and classes are, it throws, and the throw is the reducer's Error.
 */
export interface ReducerContext<TDefs = any> {
  /** The parent's instance in the reducer's snapshot; undefined at the top level, and for an exit handler's builder
   * when the parent left in the same step. */
  readonly parent: StateInstance | undefined;
  /** This state's key in its parent's Items; undefined at the top level and for a single nested state. */
  readonly key: unknown;
  /**
   * Another top-level state of the flow in the reducer's snapshot, by its name: `ctx.read("driver")`. Typed by the
   * flow's definitions when the state declares them (`defineState<Props, PlayerStates>()`), so a state module reads a
   * sibling with no import of its definition; `isIn(instance, "variant")` then checks the variant by name.
   * @throws StateFlowError when the flow has no state of that name
   */
  read<K extends keyof TDefs & string>(name: K): 0 extends 1 & TDefs ? StateInstance : InstanceOf<TDefs[K]>;
}

/** A signal reducer: what `state`, the instance the signal reaches (typed as its props), becomes, or the call of its
 * variant it asks for, one of `TCallId` (see StateResult.call). */
export type SignalReducer<TProps = unknown, TArgs = unknown, TDefs = any, TCallId extends string = never> = (
  state: TProps,
  signal: TArgs,
  ctx: ReducerContext<TDefs>,
) => ReducerReturn<TProps, TCallId>;

export type SignalReducers<TProps, TSignals, TDefs = any, TCallId extends string = never> = Partial<{
  readonly [K in keyof TSignals]: SignalReducer<TProps, Infer<TSignals[K]>, TDefs, TCallId>;
}>;
