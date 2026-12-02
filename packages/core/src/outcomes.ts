/**
 * Declared handlers and their outcomes; examples/microphone shows both sides.
 * - A variant's handlers are declared by name, in its defineFlow (see `handlers` in Rows, rows.ts): when each runs, how
 *   its arguments are built, and the outcomes it may answer, each a kind with the type of the data it carries and its
 *   row.
 * - Code names a declared handler by its {@link HandlerRef}: what defineFlow returns under its name. applyFlow's setup
 *   registers its implementation by that ref (see StateManager.implement).
 * - The implementation answers through one factory per declared outcome (see {@link Answers}).
 *
 * Its words, defined at the top of index.ts: a target, a state, a variant, an instance, a node, a snapshot, a row,
 * a declared handler, a moment, an outcome, fold, to refuse, the world, a step, the failed step, a declared transition,
 * its work, a background handler and run, a stand-in, a commit delegate.
 *
 * A handler's builder (`args`) runs in reducer scope (reducer-scope.ts), as a row does. There a dispatch (SF015), a
 * disposeFlow (SF042) and a Box's deref (SF001) throw.
 */
import type { ReducerContext } from "./signal";
import { ROW } from "./symbols";
import { checkTimeout, StateFlowError } from "./utils";

/**
 * What an outcome says of the world: it now matches the state (ok), there was nothing to do (ignored), or it refused.
 */
export type OutcomeKind = "ok" | "ignored" | "rejected";

// Type-only keys: no object holds them at run time.
declare const DATA: unique symbol;
declare const SPEC: unique symbol;

// The key under which an outcome carries its commit delegates (see delegatesOf). Its presence also marks a value an
// answer factory made: checkedOutcome refuses any other value (SF053).
const DELEGATES = Symbol("DELEGATES");

/** What every declared outcome has, with its row or without: its kind, the string form of its data, and in its type
 * the data it carries. */
interface OutcomeFields<K extends OutcomeKind, D> {
  readonly kind: K;
  readonly [DATA]?: D;
  /**
   * The string form of the data. The answer factory takes it when the implementation answers with data; a throw of it
   * goes to console.error and gives none. It is the answered outcome's `reason`, and its record's. It follows the
   * outcome's name in the message of the handler's result, `<outcome>: <string form>`, and the log line of a background
   * handler's answer prints the data by it, `<handler id>:<outcome>{<string form>}`. Without one, the reason is
   * undefined, the message the bare name, and that line prints the data by serializeDebug. A method, not a property of
   * function type: TypeScript checks a method's parameter both ways, so a spec with data stays assignable to the bare
   * OutcomeSpec.
   */
  stringRepr?(data: D): string;
}

/**
 * One declared outcome: its kind, in its type the data it carries, `undefined` for none, and `.row()`. Its name is the
 * key it is declared under (see stringRepr for its message).
 */
export interface OutcomeSpec<K extends OutcomeKind = OutcomeKind, D = unknown> extends OutcomeFields<K, D> {
  /**
   * Returns a frozen copy of this declaration carrying `row`, what a state does with this outcome. The declaration is
   * unchanged, so one shared by several handlers takes a different row in each.
   * - `P`, the row's place, comes from where the outcome is written in defineFlow: the variant's props, the flow's
   *   definitions its ctx reads, and what the row may return (see RowPlace). So the row's parameters need no
   *   annotation.
   * - `R` is what the row returns, kept so that defineFlow checks a call it asks for against the calls it declares.
   * - The copy keeps the mark of an outcome the engine answers, a timedOut's `timeoutMs` or a threw's `threw`.
   */
  row<P extends RowPlace, R extends P["returns"]>(
    row: (state: P["state"], data: D, ctx: ReducerContext<P["defs"]>) => R,
  ): OutcomeWithRow<K, D, P, R> & Pick<this, Extract<keyof this, "timeoutMs" | "threw">>;
}

/**
 * Where a row of an outcome stands, which defineFlow gives by the outcome's place: the variant's props (`state`), the
 * flow's definitions its ctx reads (`defs`), and what the row may return (`returns`). The entry does not export it:
 * outside defineFlow a row has no place.
 */
export interface RowPlace<State = unknown, Defs = any, Returns = unknown> {
  readonly state: State;
  readonly defs: Defs;
  readonly returns: Returns;
}

/** A declared outcome with its row, as `.row()` makes it. The entry does not export it, as RowPlace is not. */
export interface OutcomeWithRow<
  K extends OutcomeKind = OutcomeKind,
  D = unknown,
  P extends RowPlace = RowPlace,
  R = unknown,
> extends OutcomeFields<K, D> {
  /**
   * The row. A method, not a property of function type: TypeScript compares a method's parameters both ways, so a row
   * of `{ stream }` fits where a row of any data (`object`) is asked for, and a row of no data (`undefined`) does not.
   */
  [ROW](state: P["state"], data: D, ctx: ReducerContext<P["defs"]>): R;
}

/** A row as the engine runs it, whatever the declaration it was typed by. */
export type Row = (state: any, data: any, ctx: ReducerContext) => unknown;

/** @internal The row the declaration `outcome` carries (see OutcomeSpec.row); undefined for one written bare. */
export function rowOf(outcome: OutcomeSpec): Row | undefined {
  return (outcome as Partial<Record<typeof ROW, Row>>)[ROW];
}

/**
 * The frozen declaration of `fields`, with its `row` method (see OutcomeSpec.row). The method is not enumerable, so a
 * declaration's keys, and what compares it by them, stay its fields. A cast through unknown: TypeScript does not take
 * `fields` and a `row` for `S`.
 */
function declaration<S extends OutcomeSpec>(fields: Omit<S, "row">): S {
  const row = (fn: unknown) => Object.freeze({ ...fields, [ROW]: fn });
  return Object.freeze(Object.defineProperty({ ...fields }, "row", { value: row })) as unknown as S;
}

/**
 * An outcome of kind ok: the world now matches the state. `D`, an object, is what the state takes from it;
 * `stringRepr` is the data's string form (see OutcomeSpec.stringRepr), from whose parameter `D` is inferred when no
 * type argument is given.
 * - Two overloads, so `ok()` carries no data wherever it is written: a single generic signature would infer `D` from
 *   the type the call is assigned to.
 */
export function ok(): OutcomeSpec<"ok", undefined>;
export function ok<D extends object>(stringRepr?: (data: D) => string): OutcomeSpec<"ok", D>;
export function ok(stringRepr?: OutcomeSpec["stringRepr"]): OutcomeSpec<"ok"> {
  return declaration({ kind: "ok", stringRepr });
}

/** An outcome of kind ignored: the handler did nothing, and refuses nothing. */
export function ignored(): OutcomeSpec<"ignored", undefined> {
  return declaration({ kind: "ignored" });
}

/** An outcome of kind rejected: the world refused. `D`, an object, is what the state needs to know of the refusal;
 * `stringRepr` is as ok's (see ok for the overloads). */
export function rejected(): OutcomeSpec<"rejected", undefined>;
export function rejected<D extends object>(stringRepr?: (data: D) => string): OutcomeSpec<"rejected", D>;
export function rejected(stringRepr?: OutcomeSpec["stringRepr"]): OutcomeSpec<"rejected"> {
  return declaration({ kind: "rejected", stringRepr });
}

/** A refusal of a background or transition handler that the engine answers in the implementation's place (see
 * {@link timedOut}). */
export interface TimedOutSpec extends OutcomeSpec<"rejected", undefined> {
  readonly timeoutMs: number;
}

/**
 * An outcome of kind rejected that the engine answers for a handler that has not answered within `ms` of its start.
 * Then the handler's signal aborts with a TransitionAborted of kind timeout, and its later answer is dropped.
 * - A background handler: the outcome's step runs as the handler's answer would (onBackgroundRunTimedOut in
 *   background.ts).
 * - A transition handler: the outcome refuses the work, as a rejected outcome the handler answered would, and the
 *   failure's kind is timeout (onDeadline in transition-start.ts). It takes no row. Its `ms` is the handler's bound
 *   in place of the transition's `timeoutMs` (see TransitionOptions).
 * - Of several, only the first declared is answered. No implementation has a factory for one.
 * @throws StateFlowError SF076 unless `ms` is a positive finite number up to 2_147_483_647, as a transition's timeoutMs
 */
export function timedOut(ms: number): TimedOutSpec {
  checkTimeout("timedOut", ms);
  return declaration<TimedOutSpec>({ kind: "rejected", timeoutMs: ms });
}

/** A refusal of a background handler that the engine answers in the implementation's place (see {@link threw}). */
export interface ThrewSpec extends OutcomeSpec<"rejected", { error: unknown }> {
  readonly threw: true;
}

/**
 * An outcome of kind rejected that the engine answers for a background handler whose run failed: the implementation or
 * its arguments' builder threw, its promise rejected, or it answered a value no answer factory made (SF053). Its data
 * is `{ error }`, what was thrown. Its step runs as the handler's answer would (startBackgroundRun in background.ts).
 * - Only a background handler declares it.
 * - Of several, only the first declared is answered. No implementation has a factory for one.
 */
export function threw(): ThrewSpec {
  return declaration<ThrewSpec>({ kind: "rejected", threw: true });
}

/**
 * @internal The outcome the engine answers for the handler `id`, whose outcomes are `outcomes`, when its run failed
 * with `error`: the first threw `outcomes` declare, with `{ error }` and no commit delegates (see {@link threw}).
 * Undefined when they declare none.
 */
export function threwOf(id: string, outcomes: HandlerSpec["outcomes"], error: unknown): Outcome | undefined {
  const name = Object.keys(outcomes).find((key) => "threw" in outcomes[key]);
  return name === undefined
    ? undefined
    : outcome({ handler: id, name, kind: "rejected", data: { error }, reason: undefined }, []);
}

/**
 * @internal The first timedOut among `outcomes`, those of the handler `id`: its `ms`, and the outcome the engine
 * answers for it, with no data and no commit delegates. Undefined when `outcomes` declare none.
 */
export function timedOutOf(id: string, outcomes: HandlerSpec["outcomes"]): { ms: number; answer: Outcome } | undefined {
  const found = Object.entries(outcomes).find((entry): entry is [string, TimedOutSpec] => "timeoutMs" in entry[1]);
  if (found === undefined) {
    return undefined;
  }
  const [name, { timeoutMs }] = found;
  return {
    ms: timeoutMs,
    answer: outcome({ handler: id, name, kind: "rejected", data: undefined, reason: undefined }, []),
  };
}

/**
 * An enter handler. The engine runs it in runMoment (step.ts).
 * - It runs inside a step that enters the variant at a node, before the commit.
 * - Its builder gets the instance entered and a row's ctx on the snapshot the step prepared.
 * - An ok outcome with data folds into the node through the row its declaration carries (see defineFlow). Every other
 *   state whose `takes` names the handler with a row of that outcome takes it in the same step.
 * - A rejected outcome refuses the step. The failed step's `failure` row gets its name and its data (see FailureData).
 * - An ignored outcome, or an ok one without data, changes nothing.
 */
interface EnterSpec {
  readonly on: "enter";
  readonly args: (state: any, ctx: ReducerContext) => object;
  readonly outcomes: Readonly<Record<string, NotEngineAnswered<OutcomeSpec>>>;
}

/**
 * An update handler. The engine runs it in runMoment (step.ts).
 * - It may run in each round of a step, before the commit, at a node that stays in the variant: one the round neither
 *   enters nor exits there. The round after a fold runs the update handlers whose arguments the fold changed, those of
 *   the node the step just entered included.
 * - Its builder gets the node's instance and a row's ctx, as an enter handler's: it may read other states, the node's
 *   parent and its key. It runs on the snapshot the round's handlers last saw and on the one the round prepared, and
 *   the handler runs only when the two arguments differ by value (as FlowConfig.equalAnswers "value" compares props),
 *   whether the node changed or another state its builder reads did.
 * - A builder's throw on the snapshot before counts as a change; on the new one it is the handler's Error. The builder
 *   runs in every step, so one that throws refuses every step, and a failed step commits with its Error: read a value
 *   another state may not hold as nullable.
 * - Its outcomes act as an enter handler's (see {@link EnterSpec}).
 * - A handler whose builder reads what its own row writes runs again after the fold: keep that out of the arguments
 *   (see runStep in step.ts).
 */
export interface UpdateSpec {
  readonly on: "update";
  readonly args: (state: any, ctx: ReducerContext) => object;
  readonly outcomes: Readonly<Record<string, NotEngineAnswered<OutcomeSpec>>>;
}

/**
 * An exit handler. The engine runs it in runMoment (step.ts).
 * - It runs inside a step that leaves the variant at a node, before the commit.
 * - Its builder gets the instance left and a row's ctx on the snapshot the node leaves: the other states and its
 *   parent as they stood beside that instance.
 * - A rejected outcome refuses the step. The failed step's `failure` row gets its name and its data.
 * - An ok outcome carries no data: the node keeps no instance of the variant to fold it into.
 * - It gets no signal: it only releases, so a step that does not commit leaves it nothing to undo.
 */
interface ExitSpec {
  readonly on: "exit";
  readonly args: (state: any, ctx: ReducerContext) => object;
  readonly outcomes: Readonly<Record<string, NotEngineAnswered<Plain | OutcomeSpec<"rejected">>>>;
}

/**
 * A commit handler. The engine runs it in runCommitHandlers (step.ts).
 * - It runs right after the commit of a step that entered the variant.
 * - Its builder gets the committed instance and a row's ctx on the committed snapshot.
 * - It cannot refuse: it answers ok or ignored, without data. Its outcome is only logged.
 * - A throw is logged as its Error. A promise it returns is not awaited; its rejection goes to console.error.
 */
interface CommitSpec {
  readonly on: "commit";
  readonly args: (state: any, ctx: ReducerContext) => object;
  readonly outcomes: Readonly<Record<string, Plain>>;
}

/**
 * A transition handler, declared only on a variant declared `{ async: true }`. The engine runs it in startWork and
 * onWorkSettled (transition-start.ts), and endTransition (transition-end.ts).
 * - It is part of the work of a declared transition whose end enters the variant (see StateResult.transition).
 * - Its builder gets the instance and a row's ctx on the snapshot the end prepared.
 * - It gets the transition's AbortSignal. The signal aborts when the work's outcome will not commit, with a
 *   TransitionAborted whose kind says why.
 * - An ok outcome with data folds into the node at the transition's end, through the row its declaration carries.
 *   Every other state whose `takes` names the handler with a row of that outcome takes it in the end step.
 * - A rejected outcome, a throw or a rejection ends the transition in its failed state. Its `failure` row gets the
 *   outcome's name and its data.
 * - Once the signal aborted, the engine drops whatever the handler answers or throws, and disposes a DisposableBox its
 *   outcome carries.
 */
interface TransitionSpec {
  readonly on: "transition";
  readonly args: (state: any, ctx: ReducerContext) => object;
  readonly outcomes: Readonly<Record<string, OutcomeSpec>>;
}

/**
 * A background handler: it runs while the target's lock is free, and the node stays in the variant, taking signals.
 * The engine runs it in background.ts: a committed step calls startEnteredBackgroundRuns,
 * restartChangedBackgroundRuns and endLeftBackgroundRuns.
 * - It starts once per entry, once the step that enters the variant at a node has committed, with an AbortSignal of
 *   its own. Nothing starts for an initial instance or a `start` instance (applyFlow's option), which no step entered.
 * - While it runs, a step giving the node another instance of the variant restarts it when its arguments changed,
 *   compared by value (see argsChanged in handler-calls.ts).
 * - Its builder gets the node alone: its instance and its key (see KeyContext).
 * - Its answer, at once or by a promise, is a step of its own, decided by the row the outcome's declaration carries
 *   and the rows under `takes` that name the handler (see defineFlow). The `done()` of the send that started it waits
 *   for that step.
 * - A throw of it or of its builder, or a rejection, is answered by its declared `threw()`; without one it is recorded
 *   as its `error` (see OutcomeRecord) and changes nothing.
 * - Its signal aborts, with a TransitionAborted whose kind says why, on leaving the variant, a restart, disposeFlow,
 *   and the engine answering its declared `timedOut(ms)`. No step takes its answer after that.
 * - An answer that was waiting for its turn under the lock when its run ended is Ignored (SF095, dispatchAnswer in
 *   background.ts).
 * - The DisposableBoxes of an answer that no committed state holds afterwards are disposed.
 */
export interface BackgroundSpec {
  readonly on: "background";
  readonly args: (state: any, ctx: KeyContext) => object;
  readonly outcomes: Readonly<Record<string, OutcomeSpec>>;
}

/** What the builder of a background handler gets beside the node's instance: `key`, the node's key in its parent's
 * Items. It never changes while the node lives. Undefined at the top level and for a single nested state. */
export interface KeyContext {
  readonly key: unknown;
}

/** An outcome that carries no data and does not refuse: all a commit handler may answer. */
type Plain = OutcomeSpec<"ok" | "ignored", undefined>;

/** The outcome `O`, except those the engine answers: a timedOut, for a background or transition handler only, and a
 * threw, for a background handler only. */
export type NotEngineAnswered<O extends OutcomeSpec> = O & { readonly timeoutMs?: never; readonly threw?: never };

// Type-only key: no object holds it at run time.
declare const BY_CALLER: unique symbol;

/** The arguments of a call, which the row that asks for it passes (see {@link passedByCaller}); `A` is their type. */
export interface PassedByCaller<A extends object> {
  readonly [BY_CALLER]: A;
}

/**
 * What a call declares as its `args`: `args: passedByCaller<{ ws: Socket }>()`. A call's arguments are not built from
 * the node's instance. The row that answers `StateResult.call(name, args)` passes them, typed `A`.
 */
export function passedByCaller<A extends object>(): PassedByCaller<A> {
  return Object.freeze({}) as PassedByCaller<A>;
}

/**
 * A call: a handler that a row asks for instead of a change, by answering `StateResult.call(name, args)`. The engine
 * runs it in runMoment (step.ts).
 * - It runs only in that row's step, after its enter handlers (see StateResult.call).
 * - It has no builder: the row passes its arguments (see {@link passedByCaller}).
 * - Its outcomes carry no data, so it folds nothing into the state.
 */
export interface CallSpec {
  readonly on: "call";
  readonly args: PassedByCaller<object>;
  readonly outcomes: Readonly<Record<string, NotEngineAnswered<OutcomeSpec<OutcomeKind, undefined>>>>;
}

/** A handler a variant declares: one member per {@link Moment}, each stating when it runs and what its outcomes do. */
export type HandlerSpec = EnterSpec | UpdateSpec | ExitSpec | CallSpec | CommitSpec | TransitionSpec | BackgroundSpec;

/** The moments a declared handler runs at, its `on`: enter, update, exit, call, commit, transition and background.
 * Each member of {@link HandlerSpec} says when its moment is. */
export type Moment = HandlerSpec["on"];

/** A declared handler as code names it: what defineFlow returns under its name. Its id is `<state>.<variant>.<name>`.
 */
export interface HandlerRef<Id extends string = string, S extends HandlerSpec = HandlerSpec> {
  readonly id: Id;
  /** Type-only: the declaration, which types the handler's implementation and its records. No object holds it at run
   * time, and no code outside this module can name its key. So only a ref defineFlow gives has it, and a ref written
   * out by hand does not compile. */
  readonly [SPEC]: S;
}

/** The declaration of the declared handler `R`. */
export type SpecOf<R> = R extends HandlerRef<string, infer S> ? S : never;
type IdOf<R> = R extends HandlerRef<infer Id, HandlerSpec> ? Id : never;
type OutcomesOf<R> = SpecOf<R>["outcomes"];

/** The data an outcome declared as `O`, with its row or without, carries, `undefined` for none. */
export type DataOf<O> = O extends OutcomeFields<OutcomeKind, infer D> ? D : never;

/**
 * The data of the outcome named `N` of the declared handler `R`, `undefined` for none. For a union of handlers, `N` is
 * a name each of them declares, and the data is the union of theirs.
 *
 * A row under `takes` gets its data typed so. A row written outside defineFlow names it with this type, and stops
 * compiling when the declaration drops the name or the data the row reads. Example, for a meter's row of the
 * microphone's gotStream written as a function of its own:
 * `(meter: MeterProps, { stream }: OutcomeData<typeof microphoneLive.openStream, "gotStream">) => ...`.
 */
export type OutcomeData<R extends HandlerRef, N extends keyof OutcomesOf<R>> = DataOf<OutcomesOf<R>[N]>;

/** The arguments the builder of the declared handler `R` makes; for a call, those its row passes. */
export type ArgsOf<R> =
  SpecOf<R>["args"] extends PassedByCaller<infer A> ? A : ReturnType<Exclude<SpecOf<R>, CallSpec>["args"]>;

/** One outcome that an implementation of the handler `Id` answered, `Name` being one its declaration names. */
export interface Outcome<Id extends string = string, Name extends string = string> {
  readonly handler: Id;
  readonly name: Name;
  readonly kind: OutcomeKind;
  readonly data: unknown;
  /** The string form of `data`, where its declaration gives one (see OutcomeSpec.stringRepr). */
  readonly reason: string | undefined;
}

/** An outcome of a handler whose outcome may leave work to a commit: an exit, update, enter or call handler, which
 * runs before its step's commit, or a transition handler, whose delegates run when its transition's end step
 * commits. */
export interface DelegatingOutcome<Id extends string = string, Name extends string = string> extends Outcome<Id, Name> {
  /**
   * This outcome with `delegates` added after the ones it carries. A handler that replaces a resource releases the old
   * one here, so a refused step leaves the world as it leaves the state.
   * - When the step whose handler answered it commits, the engine calls them right after the commit, before the commit
   *   handlers, in the order of the handler calls.
   * - A step that does not commit drops them, whatever the outcome's kind.
   * - A transition handler's delegates run when its transition's end step commits, before those of the end step's own
   *   handlers, in the order of the work's calls.
   * - A delegate is synchronous; its return value is ignored. A throw is logged as a commit handler's is, named by the
   *   handler whose outcome carried it, and the next delegate still runs.
   * - Like a handler, a delegate must not dispatch to or dispose its own target synchronously: that throws.
   */
  onCommit(...delegates: Array<() => void>): DelegatingOutcome<Id, Name>;
}

/** The names of the outcomes `O` that an implementation answers: all except a timedOut and a threw, which the engine
 * answers. */
type AnsweredNames<O> = { [N in keyof O]: O[N] extends TimedOutSpec | ThrewSpec ? never : N }[keyof O] & string;

/** Any outcome an implementation of the declared handler `R` may answer. */
export type AnswerOf<R> = Outcome<IdOf<R>, AnsweredNames<OutcomesOf<R>>>;

/**
 * The factories by which an implementation of `R` answers, one per declared outcome except a timedOut and a threw:
 * `answer.gotStream({ stream })` for one with data, `answer.nothingAsked()` for one without. A factory takes the
 * outcome's reason (see OutcomeSpec.stringRepr).
 */
export type Answers<R extends HandlerRef> = {
  readonly [N in AnsweredNames<OutcomesOf<R>>]: [DataOf<OutcomesOf<R>[N]>] extends [undefined]
    ? () => AnswerMade<R, N>
    : (data: DataOf<OutcomesOf<R>[N]>) => AnswerMade<R, N>;
};

/**
 * The outcome `N` of `R` as its factory makes it:
 * - with commit delegates, for a handler that runs before the commit of the step that takes its outcome;
 * - plain, for a commit handler, whose step has committed, and for a background handler, whose answer is a step of its
 *   own.
 */
type AnswerMade<R, N extends string> =
  SpecOf<R> extends { readonly on: "exit" | "update" | "enter" | "call" | "transition" }
    ? DelegatingOutcome<IdOf<R>, N>
    : Outcome<IdOf<R>, N>;

/** @internal The answer factories of the handler `id`, whose declared outcomes are `outcomes`: one per outcome, except
 * a timedOut and a threw, which the engine answers (see {@link Answers}). */
export function answersOf(
  id: string,
  outcomes: HandlerSpec["outcomes"],
): Readonly<Record<string, (data?: unknown) => Outcome>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(outcomes)
        .filter(([, spec]) => !("timeoutMs" in spec || "threw" in spec))
        .map(([name, { kind, stringRepr }]) => [
          name,
          (data?: unknown) => {
            let reason: string | undefined;
            try {
              // An outcome declared with data is answered without it by a walk of the tools that has no sample of it
              // (answerHeld in held-calls.ts).
              reason = data === undefined ? undefined : stringRepr?.(data);
            } catch (error) {
              // The form is called while the engine takes an answer whose data may hold resources: a formatting
              // function's throw must not lose the answer, so it goes on with no string form.
              console.error(`[SF] the string form of ${id}'s outcome ${name} threw:`, error);
            }
            return outcome({ handler: id, name, kind, data, reason }, []);
          },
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
 * @internal `returned`, what an implementation of the declared handler `id` answered, as an outcome. It must be made by
 * an answer factory of that handler: the DELEGATES key tells a factory's outcome from any other value, and its
 * `handler` names the handler.
 * @throws StateFlowError SF053 for any other value
 */
export function checkedOutcome(returned: unknown, id: string): Outcome {
  // Cast first: the check below narrows `returned` to an object with a symbol key, which TypeScript will not cast to
  // an Outcome.
  const answered = returned as Outcome;
  if (typeof returned !== "object" || returned === null || !(DELEGATES in returned) || answered.handler !== id) {
    throw new StateFlowError("SF053", `Handler '${id}' did not answer with one of its outcomes`);
  }
  return answered;
}

// Type-only key: no object holds it at run time.
declare const NO_OUTCOME: unique symbol;

/**
 * What a stand-in set through replaceHandlers answers to let its handler do nothing: the step goes on, nothing folds,
 * and no result records an outcome. Its type is no handler's outcome, so no implementation that implement takes can
 * return it. Where the engine takes a handler's answer, it tells this one apart by identity.
 */
export const noOutcome = Object.freeze({}) as { readonly [NO_OUTCOME]: true };

/** @internal Whether `answered` is {@link noOutcome}, by identity. */
export function isNoOutcome(answered: unknown): answered is typeof noOutcome {
  return answered === noOutcome;
}

/** @internal The commit delegates `answered`, an outcome an answer factory made, carries, in the order they run. */
export function delegatesOf(answered: Outcome): ReadonlyArray<() => void> {
  return (answered as Outcome & { readonly [DELEGATES]: ReadonlyArray<() => void> })[DELEGATES];
}

/**
 * One handler's outcome as a send's result reports it (see Result.outcomesOf): the handler's id, the node's path as the
 * log names it, and the outcome's kind, name, reason and data. A record of a declared outcome has the answered
 * outcome's fields (see OutcomeSpec.stringRepr for its reason). Two records are the engine's: their name and kind are
 * both `error`, or both `dropped`. No declaration has those kinds, so test the kind, not the name: a declaration may
 * give an outcome either name.
 * - `error`: the implementation or its arguments' builder threw or its promise rejected (`data` is what was thrown) and
 *   no `threw()` answered it, or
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

/**
 * Any record of the declared handler `R`: of one of its outcomes, typed by it, or the engine's `error` or `dropped`.
 */
export type RecordOf<R> =
  | {
      [N in keyof OutcomesOf<R> & string]: OutcomeRecord<N, DataOf<OutcomesOf<R>[N]>, OutcomesOf<R>[N]["kind"]>;
    }[keyof OutcomesOf<R> & string]
  | OutcomeRecord<"error", unknown, "error">
  | OutcomeRecord<"dropped", undefined, "dropped">;
