/**
 * Declared handlers and their outcomes. A variant declares its handlers by name (see `handlers` in the options of a
 * variant): when each runs, how its arguments are built from the node's instance, and the outcomes it may answer, each
 * a kind with the type of the data it carries. Code names a declared handler by its {@link HandlerRef},
 * `state.variant.handlers.<name>`; applyFlow's setup registers its implementation by that ref (see
 * StateManager.addHandler), and the implementation answers through one factory per declared outcome (see
 * {@link Answers}).
 *
 * The words the comments here build on:
 * - target: the object applyFlow set a flow up on, whose props hold the flow's top-level states (flow.ts).
 * - snapshot: a target's top-level instances by state name, frozen (FlowSnapshot in state.ts).
 * - node: one place in the tree of a target's states, a top-level state or a nested state its props hold (tree.ts).
 * - step: one change of a target's states from one snapshot to the next, whose handlers run before it commits; it
 *   commits whole or not at all (runStep in flow.ts).
 * - row: what defineFlow gives a variant for one signal, fact or outcome, a function that decides what the node
 *   becomes; a signal's row is also called its reducer (defineFlow in state.ts, the rows' types in rows.ts).
 * - fold: an outcome taken into the state by a row: inside the step that called its handler (fold in reducers.ts), or,
 *   for a background handler's answer, as a step of its own (background.ts).
 * - moment: when a declared handler runs, its `on` (see {@link Moment}).
 *
 * @example ```ts
 * const microphone = defineState<{ constraints: Constraints; stream: DisposableBox<Stream> | null }>()
 *   .name("microphone")
 *   .signals({ open, close })
 *   .variant("off", { initial: true })
 *   .variant("live", {
 *     handlers: {
 *       openStream: {
 *         on: "background",
 *         args: (mic) => ({ constraints: mic.constraints }),
 *         outcomes: {
 *           gotStream: ok<{ stream: DisposableBox<Stream> }>("the browser opened the stream"),
 *           refused: rejected<{ name: string }>("the browser refused"),
 *         },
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
import { checkTimeout, StateFlowError } from "./utils";

/** What an outcome says of the world: it now matches the state (ok), there was nothing to do (ignored), or it refused. */
export type OutcomeKind = "ok" | "ignored" | "rejected";

// Type-only keys: no object holds them at run time.
declare const DATA: unique symbol;
declare const SPEC: unique symbol;

// The key under which an outcome carries its commit delegates (see delegatesOf).
const DELEGATES = Symbol("DELEGATES");

/**
 * One declared outcome: its kind, its reason, and in its type the data it carries, `undefined` for none. The reason is
 * what the outcome means, written once in the declaration: every answer of the outcome carries it, as the message of
 * the handler's result and the `reason` of its records; what varies from one answer to the next is its data.
 */
export interface OutcomeSpec<K extends OutcomeKind = OutcomeKind, D = unknown> {
  readonly kind: K;
  readonly reason: string | undefined;
  readonly [DATA]?: D;
}

/**
 * An outcome of kind ok: the world now matches the state; `D`, an object, is what the state takes from it, and
 * `reason` what the outcome means. Two overloads, so `ok()` carries no data wherever it is written: a single generic
 * signature would infer `D` from the type the call is assigned to.
 */
export function ok(reason?: string): OutcomeSpec<"ok", undefined>;
export function ok<D extends object>(reason?: string): OutcomeSpec<"ok", D>;
export function ok(reason?: string): OutcomeSpec<"ok"> {
  return Object.freeze({ kind: "ok", reason });
}

/** An outcome of kind ignored: the handler did nothing, and refuses nothing; `reason` says what the outcome means. */
export function ignored(reason?: string): OutcomeSpec<"ignored", undefined> {
  return Object.freeze({ kind: "ignored", reason });
}

/** An outcome of kind rejected: the world refused; `D`, an object, is what the state needs to know of the refusal, and
 * `reason` what the outcome means (see ok for the overloads). */
export function rejected(reason?: string): OutcomeSpec<"rejected", undefined>;
export function rejected<D extends object>(reason?: string): OutcomeSpec<"rejected", D>;
export function rejected(reason?: string): OutcomeSpec<"rejected"> {
  return Object.freeze({ kind: "rejected", reason });
}

/** A background handler's refusal that the engine answers in the implementation's place (see {@link timedOut}). */
export interface TimedOutSpec extends OutcomeSpec<"rejected", undefined> {
  readonly timeoutMs: number;
}

/**
 * An outcome of kind rejected that the engine answers for a background handler that has not answered within `ms` of its
 * start: the outcome folds as the handler's answer would, and its signal aborts with a TransitionAborted of kind
 * timeout. Of several, only the first declared is answered; no implementation has a factory for one. It declares no
 * reason: the TransitionAborted says what happened.
 * @throws StateFlowError unless `ms` is a positive finite number up to 2_147_483_647, as a transition's timeoutMs
 */
export function timedOut(ms: number): TimedOutSpec {
  checkTimeout("timedOut", ms);
  return Object.freeze({ kind: "rejected", reason: undefined, timeoutMs: ms });
}

/**
 * An enter handler. It runs before the commit of a step that enters the variant at a node, on the instance entered and
 * the snapshot the step prepared. An ok outcome with data folds into the node through the variant's row of its name
 * (see defineFlow), and every other state with a row of that name takes it; a rejected outcome refuses the step, and
 * the failed step's FAILURE gets its name and its data (see FailureData); an ignored outcome, or an ok one without
 * data, changes nothing.
 */
interface EnterSpec<TProps = any, TDefs = any> {
  readonly on: "enter";
  readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
  readonly outcomes: Readonly<Record<string, NotTimedOut<OutcomeSpec>>>;
}

/**
 * An update handler. It runs before the commit of a step that gives a node another instance of the variant, whether a
 * row made it or the engine rebuilt the node around nested states that changed, on the new instance, and only when its
 * arguments changed: when what its builder makes from the new instance and from the instance before differ (see
 * HandlerSpec), or the builder throws on the instance before; a throw on the new instance is the handler's Error. Its
 * outcomes do what an enter handler's do (see {@link EnterSpec}).
 */
export interface UpdateSpec<TProps = any> {
  readonly on: "update";
  readonly args: (state: TProps, ctx: KeyContext) => object;
  readonly outcomes: Readonly<Record<string, NotTimedOut<OutcomeSpec>>>;
}

/**
 * An exit handler. It runs before the commit of a step that leaves the variant at a node, on the instance left: a
 * rejected outcome refuses the step, and the failed step's FAILURE gets its name and its data; an ok one carries no
 * data, since the node keeps no instance of the variant to fold it into. It gets no signal: it releases, and makes
 * nothing to release when its step does not commit.
 */
interface ExitSpec<TProps = any, TDefs = any> {
  readonly on: "exit";
  readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
  readonly outcomes: Readonly<Record<string, NotTimedOut<Plain | OutcomeSpec<"rejected">>>>;
}

/**
 * A commit handler. It runs right after the commit of a step that entered the variant, with the committed instance and
 * snapshot. It cannot refuse, so it answers ok or ignored, without data, and its outcome is only logged: a throw is
 * logged as its Error, and a promise it returns is not awaited, its rejection reported with console.error.
 */
interface CommitSpec<TProps = any, TDefs = any> {
  readonly on: "commit";
  readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
  readonly outcomes: Readonly<Record<string, Plain>>;
}

/**
 * A transition handler, only on a variant declared `{ async: true }`. It is part of the work of a declared transition
 * whose end enters the variant (see StateResult.transition), with arguments built on the snapshot the end prepared, and
 * the transition's AbortSignal. An ok outcome with data folds into the node at the transition's end through the
 * variant's row of its name, and every other state with a row of that name takes it in the end step; a rejected
 * outcome, a throw or a rejection ends the transition in its failed, whose FAILURE gets the outcome's name and its
 * data. Its signal aborts when the work's outcome will not commit, with a TransitionAborted whose kind says why. Once
 * it has aborted, the engine drops whatever the handler answers or throws; a DisposableBox its outcome carries the
 * engine disposes.
 */
interface TransitionSpec<TProps = any, TDefs = any> {
  readonly on: "transition";
  readonly args: (state: TProps, ctx: ReducerContext<TDefs>) => object;
  readonly outcomes: Readonly<Record<string, NotTimedOut<OutcomeSpec>>>;
}

/**
 * A background handler, which runs while the target's lock is free. It starts once a step that enters the variant at a
 * node has committed, still inside that step, with the arguments its builder makes from the committed instance and an
 * AbortSignal of its own. One with no implementation does not start, and nothing starts for an initial or a start
 * instance, which no step entered. The node stays in the variant and takes signals meanwhile.
 *
 * A step that gives the node another instance of the variant, a row's or the engine's rebuild around changed nested
 * states, keeps the handler running while the builder makes the same arguments from the instance before and from the
 * committed one (compared as an update handler's are, see HandlerSpec); when they differ, or the builder throws, the
 * run is aborted, and the handler starts again with the new arguments when an implementation or a stand-in (see
 * replaceHandlers) is set for it; a new start records a throw on the new instance. It runs once per entry: once it
 * answered or threw, another instance of the variant does not start it again. A step that leaves the variant at the
 * node aborts the run, and so does disposeFlow: its signal aborts with a TransitionAborted of kind dropped or disposed,
 * and an answer after that is dropped.
 *
 * `outcomes` are what its implementation may answer, by name, and a `timedOut(ms)` that the engine answers when the
 * handler has not answered within `ms`; its signal then aborts, and the implementation's answer after that is dropped.
 * Otherwise its answer, at once or by a promise, is a step of its own once it settles, decided by the variant's row of
 * the outcome's name and by other states' rows of that name (see defineFlow), and the `done()` of the send whose step,
 * or whose transition's end, started the handler waits for it. A throw, or a rejected promise, is recorded as its
 * `error` and changes no state. The DisposableBoxes of an answer's data that no committed state holds afterwards are
 * disposed.
 */
export interface BackgroundSpec<TProps = any> {
  readonly on: "background";
  readonly args: (state: TProps, ctx: KeyContext) => object;
  readonly outcomes: Readonly<Record<string, OutcomeSpec>>;
}

/** What the builder of an update or a background handler gets beside the node's instance: `key`, the node's key in its
 * parent's Items, which never changes while the node lives; undefined at the top level and for a single nested state. */
interface KeyContext {
  readonly key: unknown;
}

/** An outcome that carries no data and does not refuse: all a commit handler may answer. */
type Plain = OutcomeSpec<"ok" | "ignored", undefined>;

/** The outcome `O`, except a timedOut, which the engine answers for a background handler only. */
type NotTimedOut<O extends OutcomeSpec> = O & { readonly timeoutMs?: never };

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
 * A call, a handler that a row asks for instead of a change, by answering `StateResult.call(ref, args)`: it runs in
 * that row's step, after the step's enter handlers, and only then (see StateResult.call). Its outcomes carry no data,
 * so it folds nothing into the state and leaves nothing to release.
 */
export interface CallSpec {
  readonly on: "call";
  readonly args: PassedByCaller<object>;
  readonly outcomes: Readonly<Record<string, NotTimedOut<OutcomeSpec<OutcomeKind, undefined>>>>;
}

/**
 * A handler declared on a variant: when it runs (`on`, its {@link Moment}), how its arguments are built (`args`), and
 * what it may answer (`outcomes`). Each moment's contract is stated at its own type: {@link EnterSpec},
 * {@link UpdateSpec}, {@link ExitSpec}, {@link CallSpec}, {@link CommitSpec}, {@link TransitionSpec} and
 * {@link BackgroundSpec}; the options of a variant, StateManager, Implementation and defineFlow each add only their own
 * part. EnterSpec and TransitionSpec have one shape and differ only in when they run.
 *
 * `args` builds the arguments from the node's instance and a reducer's ctx, in reducer scope, so a builder reads the
 * instance and the snapshot and nothing else, as a reducer does, and a Box.deref there throws; a call's arguments are
 * passed by the row that asks for it instead (see {@link CallSpec}). The builder of an update or a background handler
 * gets only the node's key in place of the ctx (see {@link KeyContext}), so it reads the node alone, the states it
 * holds included.
 *
 * An enter, update, exit or call handler runs inside its step (see StateManager for the order). The step's AbortSignal,
 * which an enter, update or call handler gets, aborts when the step does not commit, whatever kept it from committing:
 * a handler refused or threw, an outcome did not fold, another state's answer to it failed, the outcomes broke a
 * DisposableBox rule, or a throw stopped the step before its commit. Nothing undoes what the handler did, so on the
 * abort it releases what it made in that call; a DisposableBox its outcome carries the engine disposes instead, unless
 * the states committed after hold it (see DisposableBox). Once the step commits, the signal never aborts. A handler
 * runs in every step that enters, updates or leaves its variant at its node, so one dispatch may call it twice for one
 * instance: in a refused step and again in the failed step after it, when that step enters, updates or leaves the same
 * instance at that node (see StateResult.ok), or in a declared transition's refused end and again in its failed end.
 * What it does at once must bear a second call; a release that must happen once waits for the commit in a commit
 * delegate (see DelegatingOutcome.onCommit), or is left to the engine through a DisposableBox the state holds.
 *
 * Every handler's synchronous part runs inside a step, and so do the abort listeners of a step's signal and of a
 * background handler's signal that a step aborts: none may dispatch to or dispose its own target synchronously, which
 * throws.
 *
 * An update handler runs, and a running background handler starts again, when its arguments changed. They are
 * compared by value, as `equalAnswers: "value"` compares props: the same keys, and under each a value that is the same
 * by === (so NaN never is), a Box that wraps the same value, a FrozenSet or a FrozenMap with the same elements, or an
 * array or a plain record equal in the same way; anything else only if it is the same object: a nested state's
 * instance, an Items, a Map, a Set or a class instance. So a fresh object of equal values is no change. A value of
 * another state reaches the node through its props: a row of the node takes it, for the same signal or for one the
 * code that changed the other state sends under the same lock.
 *
 * An outcome's fold comes after its round's handlers ran. A running background handler compares the committed instance
 * with the one where the step started, so a fold that changed its arguments starts it again. An update handler
 * compares with the instance its handlers last saw in the step: what a fold put into its node or below it runs the
 * handler only when a later round of the same step updates the node; otherwise the next step starts from the folded
 * node, so that value reaches the handler only with another change of its arguments.
 */
export type HandlerSpec<TProps = any, TDefs = any> =
  | EnterSpec<TProps, TDefs>
  | UpdateSpec<TProps>
  | ExitSpec<TProps, TDefs>
  | CallSpec
  | CommitSpec<TProps, TDefs>
  | TransitionSpec<TProps, TDefs>
  | BackgroundSpec<TProps>;

/** The moments a declared handler runs at, its `on`: enter, update, exit, call, commit, transition and background
 * (see each at its member of {@link HandlerSpec}). */
export type Moment = HandlerSpec["on"];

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
   * old one here, and a refused step leaves the world as it leaves the state. A transition handler's delegates run when
   * its transition's end step commits, before those of the end step's own handlers, in the order of the work's calls. A
   * delegate is synchronous and its return value is ignored; a throw is logged as a commit handler's is, named by the
   * handler whose outcome carried it, and the next delegate still runs. Like a handler, a delegate must not dispatch to
   * or dispose its own target synchronously: that throws.
   */
  onCommit(...delegates: Array<() => void>): DelegatingOutcome<Id, Name>;
}

/** The names of the outcomes `O` that an implementation answers: all except a timedOut, which the engine answers. */
type AnsweredNames<O> = { [N in keyof O]: O[N] extends TimedOutSpec ? never : N }[keyof O] & string;

/** Any outcome an implementation of the declared handler `R` may answer. */
export type AnswerOf<R> = Outcome<IdOf<R>, AnsweredNames<OutcomesOf<R>>>;

/**
 * The factories by which an implementation of `R` answers, one per declared outcome except a timedOut:
 * `answer.gotStream({ stream })` for one with data, `answer.nothingAsked()` for one without. The answer carries the
 * reason its outcome declares.
 */
export type Answers<R extends HandlerRef> = {
  readonly [N in AnsweredNames<OutcomesOf<R>>]: [DataOf<OutcomesOf<R>[N]>] extends [undefined]
    ? () => AnswerMade<R, N>
    : (data: DataOf<OutcomesOf<R>[N]>) => AnswerMade<R, N>;
};

/** The outcome `N` of `R` as its factory makes it: with commit delegates for a handler that runs before the commit of
 * the step that takes its outcome, plain for a commit handler, whose step has committed, and a background handler,
 * whose answer is a step of its own. */
type AnswerMade<R, N extends string> =
  SpecOf<R> extends { readonly on: "exit" | "update" | "enter" | "transition" }
    ? DelegatingOutcome<IdOf<R>, N>
    : Outcome<IdOf<R>, N>;

/** @internal The answer factories of the handler `id`, whose declared outcomes are `outcomes`: one per outcome except
 * a timedOut, which the engine answers (see {@link Answers}). */
export function answersOf(
  id: string,
  outcomes: HandlerSpec["outcomes"],
): Readonly<Record<string, (data?: unknown) => Outcome>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(outcomes)
        .filter(([, spec]) => !("timeoutMs" in spec))
        .map(([name, { kind, reason }]) => [
          name,
          (data?: unknown) => outcome({ handler: id, name, kind, data, reason }, []),
        ]),
    ),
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

/**
 * @internal Checks that `returned`, what an implementation of the declared handler `id` answered, is an outcome an
 * answer factory of that handler made, or {@link noOutcome}, and returns it as one; any other value throws SF053. Every
 * outcome a factory makes carries its commit delegates, so that key tells it from any other value, and the id of its
 * handler; noOutcome names no handler, since a stand-in answers it for any.
 */
export function checkedOutcome(returned: unknown, id: string): Outcome {
  // Cast first: the check below narrows `returned` to an object with a symbol key, which TypeScript will not cast to
  // an Outcome.
  const answered = returned as Outcome;
  if (
    returned !== noOutcome &&
    (typeof returned !== "object" || returned === null || !(DELEGATES in returned) || answered.handler !== id)
  ) {
    throw new StateFlowError("SF053", `Handler '${id}' did not answer with one of its outcomes`);
  }
  return answered;
}

// Type-only key: no object holds it at run time.
declare const NO_OUTCOME: unique symbol;

/**
 * What a stand-in set through replaceHandlers answers to let its handler do nothing: an ok that names no outcome, so
 * the step goes on, nothing folds and no result records it. Its type is no handler's outcome, so no implementation
 * that addHandler takes can return it.
 */
export const noOutcome = Object.freeze({
  kind: "ok",
  // No name and no data, so HandlerResult.of makes a plain OK of it, and a step that takes it needs no case of its own.
  // HandlerResult.of also reads every outcome's commit delegates (see delegatesOf), so it carries an empty list, as a
  // factory's outcome with none does. checkedOutcome takes noOutcome by identity.
  [DELEGATES]: [],
}) as unknown as { readonly [NO_OUTCOME]: true };

/** @internal The commit delegates `answered`, an outcome an answer factory made, carries, in the order they run. */
export function delegatesOf(answered: Outcome): ReadonlyArray<() => void> {
  return (answered as Outcome & { readonly [DELEGATES]: ReadonlyArray<() => void> })[DELEGATES];
}

/**
 * One handler's outcome as a send's result reports it (see Result.outcomesOf): the handler's id, the node's path as the
 * log names it, and the outcome's kind, name, reason and data. A record of a declared outcome has the kind and the
 * reason its declaration gives. Two records are the engine's: their name and kind are both `error`, or both `dropped`.
 * No declaration has those kinds, so test the kind, not the name, which a declaration may give an outcome too.
 * - `error`: the implementation or its arguments' builder threw or its promise rejected (`data` is what was thrown), or
 *   the engine ended a transition handler's transition without its outcome: a timeout or an abort, whatever it
 *   answered, or another handler's refusal before it answered (`data` is the TransitionAborted its signal aborts with).
 * - `dropped`: a background handler ended unanswered, as its node left the variant, its arguments changed or the flow
 *   was disposed (`reason` says which).
 */
export interface OutcomeRecord<
  Name extends string = string,
  Data = unknown,
  Kind extends OutcomeKind | "error" | "dropped" = OutcomeKind | "error" | "dropped",
> {
  readonly handler: string;
  readonly path: string;
  readonly kind: Kind;
  readonly name: Name;
  readonly reason: string | undefined;
  readonly data: Data;
}

/** Any record of the declared handler `R`: of one of its outcomes, typed by it, or the engine's `error` or `dropped`. */
export type RecordOf<R> =
  | {
      [N in keyof OutcomesOf<R> & string]: OutcomeRecord<N, DataOf<OutcomesOf<R>[N]>, OutcomesOf<R>[N]["kind"]>;
    }[keyof OutcomesOf<R> & string]
  | OutcomeRecord<"error", unknown, "error">
  | OutcomeRecord<"dropped", undefined, "dropped">;
