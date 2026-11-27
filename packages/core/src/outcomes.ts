/**
 * Declared handlers and their outcomes. A variant declares its handlers by name (see `handlers` in the options of a
 * variant): when each runs, how its arguments are built from the node's instance, and the outcomes it may answer, each
 * a kind with the type of the data it carries. Code names a declared handler by its {@link HandlerRef},
 * `state.variant.handlers.<name>`; applyFlow's setup registers its implementation by that ref (see
 * StateManager.addHandler), and the implementation answers through one factory per declared outcome (see
 * {@link Answers}).
 *
 * @example ```ts
 * const microphone = defineState<{ constraints: Constraints; stream: DisposableBox<Stream> | null }>()
 *   .name("microphone")
 *   .signals({ open, close })
 *   .variant("off", { initial: true })
 *   .variant("live", {
 *     handlers: {
 *       openStream: {
 *         on: "work",
 *         args: (mic) => ({ constraints: mic.constraints }),
 *         outcomes: { gotStream: ok<{ stream: DisposableBox<Stream> }>(), refused: rejected<{ name: string }>() },
 *       },
 *     },
 *   })
 *   .variant("failed")
 *   .build();
 *
 * sm.addHandler(microphone.live.handlers.openStream, async ({ constraints }, { answer, signal }) =>
 *   answer.gotStream({ stream: DisposableBox.of(await browser.open(constraints, signal)) }),
 * );
 * ```
 */
import type { ReducerContext } from "./signal";

/** What an outcome says of the world: it now matches the state (ok), there was nothing to do (ignored), or it refused. */
export type OutcomeKind = "ok" | "ignored" | "rejected";

// Type-only keys: no object holds them at run time.
declare const DATA: unique symbol;
declare const SPEC: unique symbol;

/** One declared outcome: its kind, and in its type the data it carries, `undefined` for none. */
export interface OutcomeSpec<K extends OutcomeKind = OutcomeKind, D = unknown> {
  readonly kind: K;
  readonly [DATA]?: D;
}

/**
 * An outcome of kind ok: the world now matches the state; `D`, an object, is what the state takes from it. Two
 * overloads, so `ok()` carries no data wherever it is written: a single generic signature would infer `D` from the
 * type the call is assigned to.
 */
export function ok(): OutcomeSpec<"ok", undefined>;
export function ok<D extends object>(): OutcomeSpec<"ok", D>;
export function ok(): OutcomeSpec<"ok"> {
  return Object.freeze({ kind: "ok" });
}

/** An outcome of kind ignored: the world matched the state already, so there was nothing to do. */
export function ignored(): OutcomeSpec<"ignored", undefined> {
  return Object.freeze({ kind: "ignored" });
}

/** An outcome of kind rejected: the world refused; `D`, an object, is what the state needs to know of the refusal (see
 * ok for the overloads). */
export function rejected(): OutcomeSpec<"rejected", undefined>;
export function rejected<D extends object>(): OutcomeSpec<"rejected", D>;
export function rejected(): OutcomeSpec<"rejected"> {
  return Object.freeze({ kind: "rejected" });
}

/**
 * A work, a handler that does not hold the target's lock. `args` builds its arguments from the node's committed
 * instance and a reducer's ctx, in reducer scope, so it reads its instance and the snapshot and nothing else, as a
 * reducer does. `outcomes` are what its implementation may answer, by name.
 */
export interface WorkSpec<TProps = any, TDefs = any> {
  readonly on: "work";
  readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
  readonly outcomes: Readonly<Record<string, OutcomeSpec>>;
}

/** A variant's declared handlers, by name. */
export type HandlerSpecs = Readonly<Record<string, WorkSpec>>;

/** A declared handler as code names it, `state.variant.handlers.<name>`; its id is `<state>.<variant>.<name>`. */
export interface HandlerRef<Id extends string = string, S extends WorkSpec = WorkSpec> {
  readonly id: Id;
  /** Type-only: the declaration, which types the handler's implementation and its records. No object holds it at run
   * time and no code outside this module can name its key, so only a ref from a variant's `handlers` has it, and a
   * ref written out by hand does not compile. */
  readonly [SPEC]: S;
}

type SpecOf<R> = R extends HandlerRef<string, infer S> ? S : never;
type IdOf<R> = R extends HandlerRef<infer Id, WorkSpec> ? Id : never;
type OutcomesOf<R> = SpecOf<R>["outcomes"];

/** The data an outcome declared as `O` carries, `undefined` for none. */
export type DataOf<O> = O extends OutcomeSpec<OutcomeKind, infer D> ? D : never;

/** The arguments the builder of the declared handler `R` makes. */
export type ArgsOf<R> = ReturnType<SpecOf<R>["args"]>;

/** One outcome that an implementation of the handler `Id` answered, `Name` being one its declaration names. */
export interface Outcome<Id extends string = string, Name extends string = string> {
  readonly handler: Id;
  readonly name: Name;
  readonly kind: OutcomeKind;
  readonly data: unknown;
  readonly reason: string | undefined;
}

/** Any outcome the declared handler `R` may answer. */
export type AnswerOf<R> = Outcome<IdOf<R>, keyof OutcomesOf<R> & string>;

/**
 * The factories by which an implementation of `R` answers, one per declared outcome: `answer.gotStream({ stream })`
 * for one with data, `answer.nothingAsked()` for one without. `reason` is free text the outcome's record carries.
 */
export type Answers<R extends HandlerRef> = {
  readonly [N in keyof OutcomesOf<R> & string]: [DataOf<OutcomesOf<R>[N]>] extends [undefined]
    ? (reason?: string) => Outcome<IdOf<R>, N>
    : (data: DataOf<OutcomesOf<R>[N]>, reason?: string) => Outcome<IdOf<R>, N>;
};

/** @internal The answer factories of the handler `id`, whose declared outcomes are `outcomes` (see {@link Answers}). */
export function answersOf(
  id: string,
  outcomes: WorkSpec["outcomes"],
): Readonly<Record<string, (first?: unknown, second?: unknown) => Outcome>> {
  const answer = (name: string, kind: OutcomeKind) => (first?: unknown, second?: unknown) => {
    // The data of an outcome is an object (ok and rejected type it so), so a string or no first argument is the
    // reason of an outcome that carries no data.
    const [data, reason] = first === undefined || typeof first === "string" ? [undefined, first] : [first, second];
    return Object.freeze({ handler: id, name, kind, data, reason: reason as string | undefined });
  };
  return Object.freeze(
    Object.fromEntries(Object.entries(outcomes).map(([name, { kind }]) => [name, answer(name, kind)])),
  );
}

/**
 * One handler's outcome as a send's result reports it (see Result.outcomesOf): the handler's id, the node's path as the
 * log names it, and the outcome's kind, name, reason and data. Two kinds are the engine's, and a record of either is
 * named by its kind, so the name alone tells every record apart: `error`, the implementation or its arguments' builder
 * threw or its promise rejected (`data` is what was thrown); and `dropped`, the work ended unanswered, as its node left
 * the variant or the flow was disposed (`reason` says which).
 */
export interface OutcomeRecord<Name extends string = string, Data = unknown> {
  readonly handler: string;
  readonly path: string;
  readonly kind: OutcomeKind | "error" | "dropped";
  readonly name: Name;
  readonly reason: string | undefined;
  readonly data: Data;
}

/** Any record of the declared handler `R`: of one of its outcomes, typed by it, or the engine's `error` or `dropped`. */
export type RecordOf<R> =
  | { [N in keyof OutcomesOf<R> & string]: OutcomeRecord<N, DataOf<OutcomesOf<R>[N]>> }[keyof OutcomesOf<R> & string]
  | OutcomeRecord<"error", unknown>
  | OutcomeRecord<"dropped", undefined>;
