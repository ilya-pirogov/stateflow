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

// The key under which an outcome carries its commit delegates (see delegatesOf).
const DELEGATES = Symbol("DELEGATES");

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

/** A work's refusal that the engine answers in the implementation's place (see {@link timedOut}). */
export interface TimedOutSpec extends OutcomeSpec<"rejected", undefined> {
  readonly timeoutMs: number;
}

/**
 * An outcome of kind rejected that the engine answers for a work that has not answered within `ms` of its start: the
 * outcome folds as an answer of the work would, and the work's signal aborts with a TransitionAborted of kind timeout.
 * Only a work declares one, at most one each, and its implementation has no factory for it.
 */
export function timedOut(ms: number): TimedOutSpec {
  return Object.freeze({ kind: "rejected", timeoutMs: ms });
}

/** An outcome other than a timedOut, which only a work declares. */
type NotTimedOut<K extends OutcomeKind = OutcomeKind, D = unknown> = OutcomeSpec<K, D> & { readonly timeoutMs?: never };

/**
 * A work, a handler that does not hold the target's lock. `args` builds its arguments from the node's committed
 * instance and a reducer's ctx, in reducer scope, so it reads its instance and the snapshot and nothing else, as a
 * reducer does. `outcomes` are what its implementation may answer, by name, and at most one timedOut.
 */
export interface WorkSpec<TProps = any, TDefs = any> {
  readonly on: "work";
  readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
  readonly outcomes: Readonly<Record<string, OutcomeSpec>>;
}

/** An outcome that carries no data and does not refuse: all a commit handler may answer. */
type Plain = OutcomeSpec<"ok" | "ignored", undefined>;

// Type-only key: no object holds it at run time.
declare const BY_CALLER: unique symbol;

/** The arguments of a call, which the row that asks for it passes (see {@link passedByCaller}); `A` is their type. */
export interface PassedByCaller<A extends object> {
  readonly [BY_CALLER]: A;
}

/**
 * What a call declares as its `args`: `args: passedByCaller<{ ws: Socket }>()`. A call's arguments are not built from
 * the node's instance: the row that answers `StateResult.call(ref, args)` passes them, and their type is `A`.
 */
export function passedByCaller<A extends object>(): PassedByCaller<A> {
  return Object.freeze({}) as PassedByCaller<A>;
}

/**
 * A call, a handler that a row asks for instead of a change, by answering `StateResult.call(ref, args)` (see there for
 * when it runs). Its outcomes carry no data, so it folds nothing into the state and leaves nothing to release.
 */
export interface CallSpec {
  readonly on: "call";
  readonly args: PassedByCaller<object>;
  readonly outcomes: Readonly<Record<string, NotTimedOut<OutcomeKind, undefined>>>;
}

/**
 * A handler declared on a variant: when it runs (`on`), how its arguments are built (`args`, as for a work; a call's
 * are passed by the row that asks for it), and what it may answer (`outcomes`). The synchronous moments run inside a
 * step, enter, update, exit and commit where a handler of that kind an adder registered runs (see EnterHandler,
 * StateHandler, CommitHandler), a call after the step's enter handlers:
 * - `enter` and `update`, before the commit of a step that enters the variant at a node, or gives the node another
 *   instance of it: an ok outcome with data folds into the node through the variant's row of its name, and a rejected
 *   one refuses the step. An update handler runs only when its arguments changed: when what its builder makes from the
 *   new instance, on the step's target, and from the instance before, on the snapshot the step started from, differ:
 *   in a key one of them lacks, or in a key's value by Object.is. A value the builder reads through its ctx (the
 *   parent, another state) is compared too, but a change there alone gives the node no other instance, so it runs no
 *   update handler. The builder runs on both instances, so a throw on the instance before refuses the step as the
 *   handler's Error;
 * - `exit`, before the commit of a step that leaves the variant at a node: a rejected outcome refuses the step, and an
 *   ok one carries no data, since the node keeps no instance of the variant to fold it into;
 * - `commit`, right after a step that entered the variant committed: it cannot refuse, so it answers ok or ignored,
 *   without data.
 *
 * `transition` declares part of the work of a declared transition whose end enters the variant, which is declared
 * `{ async: true }`; it runs where a transition handler an adder registered runs (see TransitionHandler), before those,
 * with arguments built on the end's target. An ok outcome with data folds into the node at the transition's end
 * through the variant's row of its name, and every other state with a row of that name takes it in the end step; a
 * rejected outcome ends the transition in its failed, whose FAILURE gets its name and its data.
 *
 * `call` declares a handler a row runs by answering `StateResult.call`; see {@link CallSpec}.
 */
export type HandlerSpec<TProps = any, TDefs = any> =
  | WorkSpec<TProps, TDefs>
  | CallSpec
  | {
      readonly on: "enter" | "update" | "transition";
      readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
      readonly outcomes: Readonly<Record<string, NotTimedOut>>;
    }
  | {
      readonly on: "exit";
      readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
      readonly outcomes: Readonly<Record<string, Plain | NotTimedOut<"rejected">>>;
    }
  | {
      readonly on: "commit";
      readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
      readonly outcomes: Readonly<Record<string, Plain>>;
    };

/** A variant's declared handlers, by name. */
export type HandlerSpecs = Readonly<Record<string, HandlerSpec>>;

/** A declared handler as code names it, `state.variant.handlers.<name>`; its id is `<state>.<variant>.<name>`. */
export interface HandlerRef<Id extends string = string, S extends HandlerSpec = HandlerSpec> {
  readonly id: Id;
  /** Type-only: the declaration, which types the handler's implementation and its records. No object holds it at run
   * time and no code outside this module can name its key, so only a ref from a variant's `handlers` has it, and a
   * ref written out by hand does not compile. */
  readonly [SPEC]: S;
}

/** The declaration of the declared handler `R`. */
export type SpecOf<R> = R extends HandlerRef<string, infer S> ? S : never;
type IdOf<R> = R extends HandlerRef<infer Id, HandlerSpec> ? Id : never;
type OutcomesOf<R> = SpecOf<R>["outcomes"];

/** The data an outcome declared as `O` carries, `undefined` for none. */
export type DataOf<O> = O extends OutcomeSpec<OutcomeKind, infer D> ? D : never;

/** The arguments the builder of the declared handler `R` makes, or for a call those its row passes. */
export type ArgsOf<R> =
  SpecOf<R>["args"] extends PassedByCaller<infer A> ? A : ReturnType<Exclude<SpecOf<R>, CallSpec>["args"]>;

/** One outcome that an implementation of the handler `Id` answered, `Name` being one its declaration names. */
export interface Outcome<Id extends string = string, Name extends string = string> {
  readonly handler: Id;
  readonly name: Name;
  readonly kind: OutcomeKind;
  readonly data: unknown;
  readonly reason: string | undefined;
}

/** An outcome of an exit, update or enter handler, which runs before its step's commit and so may leave work to it, or
 * of a transition handler, whose delegates run when its transition's end step commits. */
export interface DelegatingOutcome<Id extends string = string, Name extends string = string> extends Outcome<Id, Name> {
  /**
   * This outcome with `delegates` added after the ones it carries. When the step whose handler answered it commits, the
   * engine calls them right after the commit, before the commit handlers, in the order of the handler calls; a step
   * that does not commit drops them, whatever the outcome's kind. So a handler that replaces a resource releases the
   * old one here, and a refused step leaves the world as it leaves the state. A delegate runs and throws as a delegate
   * of HandlerResult.onCommit does.
   */
  onCommit(...delegates: Array<() => void>): DelegatingOutcome<Id, Name>;
}

/** The names of the outcomes `O` that an implementation answers: all but a timedOut, which the engine answers. */
type AnsweredNames<O> = { [N in keyof O]: O[N] extends TimedOutSpec ? never : N }[keyof O] & string;

/** Any outcome an implementation of the declared handler `R` may answer. */
export type AnswerOf<R> = Outcome<IdOf<R>, AnsweredNames<OutcomesOf<R>>>;

/**
 * The factories by which an implementation of `R` answers, one per declared outcome but a timedOut:
 * `answer.gotStream({ stream })` for one with data, `answer.nothingAsked()` for one without. `reason` is free text the
 * outcome's record carries.
 */
export type Answers<R extends HandlerRef> = {
  readonly [N in AnsweredNames<OutcomesOf<R>>]: [DataOf<OutcomesOf<R>[N]>] extends [undefined]
    ? (reason?: string) => AnswerMade<R, N>
    : (data: DataOf<OutcomesOf<R>[N]>, reason?: string) => AnswerMade<R, N>;
};

/** The outcome `N` of `R` as its factory makes it: with commit delegates for a handler that runs before the commit of
 * the step that takes its outcome, plain for a commit handler, whose step has committed, and a work, whose answer is a
 * step of its own. */
type AnswerMade<R, N extends string> =
  SpecOf<R> extends { readonly on: "exit" | "update" | "enter" | "transition" }
    ? DelegatingOutcome<IdOf<R>, N>
    : Outcome<IdOf<R>, N>;

/** @internal The answer factories of the handler `id`, whose declared outcomes are `outcomes` (see {@link Answers}). */
export function answersOf(
  id: string,
  outcomes: HandlerSpec["outcomes"],
): Readonly<Record<string, (first?: unknown, second?: unknown) => Outcome>> {
  const answer = (name: string, kind: OutcomeKind) => (first?: unknown, second?: unknown) => {
    // The data of an outcome is an object (ok and rejected type it so), so a string or no first argument is the
    // reason of an outcome that carries no data.
    const [data, reason] = first === undefined || typeof first === "string" ? [undefined, first] : [first, second];
    return outcome({ handler: id, name, kind, data, reason: reason as string | undefined }, []);
  };
  return Object.freeze(
    Object.fromEntries(Object.entries(outcomes).map(([name, { kind }]) => [name, answer(name, kind)])),
  );
}

/** A frozen outcome of `fields` that carries `delegates` (see DelegatingOutcome.onCommit and {@link delegatesOf}). */
function outcome(fields: Outcome, delegates: ReadonlyArray<() => void>): DelegatingOutcome {
  return Object.freeze({
    ...fields,
    [DELEGATES]: delegates,
    onCommit: (...more: Array<() => void>) => outcome(fields, [...delegates, ...more]),
  });
}

/** @internal The commit delegates `answered`, an outcome an answer factory made, carries, in the order they run. */
export function delegatesOf(answered: Outcome): ReadonlyArray<() => void> {
  return (answered as Outcome & { readonly [DELEGATES]: ReadonlyArray<() => void> })[DELEGATES];
}

/**
 * One handler's outcome as a send's result reports it (see Result.outcomesOf): the handler's id, the node's path as the
 * log names it, and the outcome's kind, name, reason and data. Two kinds are the engine's, and a record of either is
 * named by its kind, so the name alone tells every record apart: `error`, the implementation or its arguments' builder
 * threw or its promise rejected (`data` is what was thrown), or the engine ended a transition handler's transition
 * without its outcome: a timeout or an abort, whatever it answered, or another handler's refusal before it answered
 * (`data` is the TransitionAborted its signal aborts with); and `dropped`, a node work ended unanswered, as its node
 * left the variant, its arguments changed or the flow was disposed (`reason` says which).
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
