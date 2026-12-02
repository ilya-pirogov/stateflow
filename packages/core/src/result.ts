/**
 * Results.
 * - A row returns a {@link StateResult}, or props or an instance bare (reducers.ts runs the rows).
 * - A handler's outcome becomes a {@link HandlerResult} in its step.
 * - Every result the engine makes is an internal Verdict: a merge, a refusal it finds, a timeout, an abort.
 * `send()` and `dispatch()` return a {@link Result}, the abstract base of all three.
 *
 * Its words, defined at the top of index.ts: a row, fold, to refuse, a step, the failed step, a background handler, a
 * commit delegate.
 *
 * @example ```ts
 *   // a row: the instance it commits, or a refusal
 *   return StateResult.ok(audio.unmuted({ volume: 0.7 }));
 *   return StateResult.rejected("not allowed");
 * ```
 */

import {
  type ArgsOf,
  type CallSpec,
  delegatesOf,
  type HandlerRef,
  type HandlerSpec,
  type Outcome,
  type OutcomeRecord,
  type RecordOf,
} from "./outcomes";
import type { Signal } from "./signal";
import { isState, type StateInstance } from "./state";
import { DEF, VARIANT } from "./symbols";
import { checkTimeout, StateFlowError } from "./utils";

/** What a result says happened. */
export enum ResultKind {
  /** It went through: a row's decision, a row's call (which changes no state), a transition's next state, or a
   * handler's ok outcome. */
  OK,

  /** Nothing changed: no row took the signal, or a handler answered an ignored outcome. */
  Ignored,

  /**
   * A transition a row declared, or the result of a send that waits for a transition's end: one it declared, one it is
   * queued behind, or one it aborts. `done()` resolves to the result it waits for. A send that waits for background
   * handlers only keeps its own kind (see done).
   */
  InTransition,

  /**
   * A refusal: a row, a handler or an abort refused, or the flow is disposed. At most the failed states commit: a row's
   * refusal and a disposed flow commit nothing.
   */
  Rejected,

  /**
   * A failure: something threw, broke a rule or ran out of time. At most the failed states commit: a row's throw or
   * broken rule commits nothing.
   */
  Error,
}

/** Options of {@link StateResult.transition}. */
export interface TransitionOptions {
  /** Milliseconds the work may run before the failed state commits. Default 500. A positive finite number up to
   * 2_147_483_647, the largest delay setTimeout honours: above it the timer fires at once. */
  timeoutMs?: number;
}

/** @internal What a declared transition adds to its row's decision. */
export interface DeclaredTransition {
  /** The temp state: what the node holds while the work runs. The temp step commits it first. */
  temp: StateInstance<any>;
  /** How long the work may run (see TransitionOptions). */
  timeoutMs: number;
}

/** @internal What a row's StateResult.call asks for. */
export interface AskedCall {
  /** The call handler to run: its name among the handlers of the row's variant, or its ref. */
  handler: string | HandlerRef;
  /** Its arguments, as the row passed them. */
  args: object;
}

/** @internal A row's decision: what its StateResult decided for its node, such as `audio.muted(a)`. */
export interface Decision {
  /** The instance the node takes. For a call it is the node's own instance. */
  next: StateInstance<any>;
  /** Where a refused step takes the node. Undefined keeps the node as it was; only an ok decision can leave it so. */
  failed: StateInstance<any> | undefined;
  /** The temp state and timeout of a declared transition; null for any other decision. */
  transition: DeclaredTransition | null;
  /** The call handler a StateResult.call asks for; absent for any other decision. */
  call?: AskedCall;
}

/** @internal An ok outcome's data, which folds by its variant's row of the outcome's name. */
interface NamedData {
  /** The outcome's name: the name of the rows that fold it. */
  name: string;
  /** The data the row folds. */
  data: unknown;
}

// The order merge() ranks kinds in: a later kind wins over an earlier one.
const MERGE_ORDER: readonly ResultKind[] = [ResultKind.Ignored, ResultKind.OK, ResultKind.Rejected, ResultKind.Error];

/**
 * What a result gains after it is made (see Result): the engine's records, times and names, and the kinds a caller's
 * expect() stores. expect()'s message names the signal, the handler and what it was doing.
 */
type ResultContext = {
  /** The records of the outcomes of the declared handlers a send ran (see outcomes). Set by withOutcomes. */
  outcomes: readonly OutcomeRecord[];
  /** When the result started and finished (see startedAt, finishedAt). Set by withTimestamps. */
  timestamps: [number, number];
  /** The signal the result is about. Set by withSignal. */
  signal: Signal | null;
  /** The handler whose result this is. Set by withHandlerName. */
  handler: string | null;
  /** What that handler was doing, such as "enter media.producers[cam]". Set by withStateUpdating. */
  stateUpdating: string | null;
  /** The kinds the last expect() that passed was given. done() checks the result it resolves to against them. */
  expectedKinds: ResultKind[] | null;
};

/**
 * A verdict on a signal or on a handler's work. Each subclass freezes its results.
 *
 * What a result says is fixed when it is made: its kind, reason, code, data, outcome name and what done() waits for.
 * Its context (see ResultContext) is the one part that changes afterwards.
 */
export abstract class Result {
  readonly kind: ResultKind;

  // The text of a result that is no Error (an ok outcome's reason included), or the error of an Error result.
  readonly #reason: string | Error;

  // The code of a refusal whose text the engine wrote, or of a merge of Errors (see `code`); null otherwise.
  readonly #code: string | null;

  // The plain data a rejected outcome carries (see `data`); undefined otherwise.
  readonly #data: Readonly<Record<string, unknown>> | undefined;

  // The name of the declared outcome a handler answered, which this result reports (see `outcomeName`); undefined
  // otherwise.
  readonly #outcomeName: string | undefined;

  // What done() waits for. Set only on the result of a send whose end is still to come, or whose steps started
  // background handlers. A result waits when it is InTransition or when this field is set (see done):
  // - a declared transition (StateResult.transition) is InTransition with nothing here;
  // - a send that waits for background handlers only keeps its own kind (see awaiting).
  readonly #pending: Promise<Result> | null;

  readonly #context: ResultContext;

  /** @internal Called only by the constructors of StateResult, HandlerResult and Verdict. */
  protected constructor(
    kind: ResultKind,
    reason: string | Error,
    pending: Promise<Result> | null = null,
    code: string | null = null,
    data: Readonly<Record<string, unknown>> | undefined = undefined,
    outcomeName: string | undefined = undefined,
  ) {
    // `abstract` binds TypeScript callers only; this check also binds a cast and plain JavaScript.
    if (new.target === Result) {
      throw new StateFlowError(
        "SF065",
        "Result is abstract: a reducer returns a StateResult, a handler answers an outcome",
      );
    }
    this.kind = kind;
    this.#reason = reason;
    this.#pending = pending;
    this.#code = code;
    this.#data = data;
    this.#outcomeName = outcomeName;
    const now = Date.now();
    this.#context = {
      outcomes: [],
      timestamps: [now, now],
      signal: null,
      handler: null,
      stateUpdating: null,
      expectedKinds: null,
    };
  }

  /** When the result was made, or the earliest of the results a merge joined (Date.now()). */
  get startedAt(): number {
    return this.#context.timestamps[0];
  }

  /** When the result was made, or the latest of the results a merge joined (Date.now()). */
  get finishedAt(): number {
    return this.#context.timestamps[1];
  }

  /** Whether the result's kind is one of `args`. */
  in(...args: ResultKind[]): boolean {
    return args.includes(this.kind);
  }

  /**
   * The send's final result, once all the send started has ended. It checks that result against `expect()`'s kinds.
   * The send's steps are its own and the ends of the transitions it declared.
   * - A result that does not wait resolves to itself.
   * - A pending result resolves to the end its declared transition reached, or to a queued send's own result once it
   *   is reduced, or to the Error of disposeFlow when that ended the transition first.
   * - When the send's steps started background handlers, it resolves once each one's outcome has made its step or the
   *   handler ended. It resolves then to the merge (see merge) of the result above with the result of each such step.
   * - It does not wait for the background handlers that such a step started.
   * - Its `outcomes` come in the order {@link outcomes} lists.
   *
   * Where it is awaited:
   * - Inside the lock whose send started a background handler, it resolves: the outcome's step runs under that lock.
   * - Inside a later lock of the same target, it never resolves: the outcome waits for that lock's release. The same
   *   holds for settled() under one's own lock.
   */
  async done(): Promise<Result> {
    const final = this.#pending != null ? await this.#pending : this;
    return this.#assertExpected(final);
  }

  /** The error of an Error result; null for any other kind. */
  get error(): Error | null {
    return this.#reason instanceof Error ? this.#reason : null;
  }

  /**
   * The message of a result that is no Error: a refusal's or an ignore's text, or the reason a handler's outcome
   * declares. Null for an Error result and for a result with no text.
   */
  get message(): string | null {
    if (typeof this.#reason === "string" && this.#reason !== "") {
      return this.#reason;
    }
    return null;
  }

  /**
   * The code of this result's cause in error-codes.json, which the API reference lists:
   * - its error's code, when that is a StateFlowError;
   * - the code of a refusal whose text the engine wrote itself (the message stays that text alone);
   * - null for every other result, one a row or a handler built from its own text included.
   * A merge keeps the winner's code. A merge that joins two messages (two Ignored, two Errors) keeps the earlier one's,
   * or the later one's when the earlier has none.
   */
  get code(): string | null {
    return this.#reason instanceof StateFlowError ? this.#reason.code : this.#code;
  }

  /**
   * The records of the outcomes of the declared handlers a send ran, one per handler and node.
   * - At once, on the send's own result: the records of the exit, update, enter and call handlers of the steps it ran
   *   before it returned, in the order of the calls.
   * - After `done()`, on the result it resolves to, in this order whatever the timing:
   *   1. the records of the send's own result;
   *   2. those of each transition's end, in the order of the transitions' nodes;
   *   3. per background handler, in the order they started: its own record, then those of its fold's step.
   * - A commit handler's outcome is only logged.
   *
   * A record gives the outcome's kind, its name, the reason its declaration gives, and its data. The engine adds two
   * kinds of record (see OutcomeRecord):
   * - `error`: the handler threw, or its step refused its outcome;
   * - `dropped`: a background handler ended unanswered.
   */
  get outcomes(): readonly OutcomeRecord[] {
    return this.#context.outcomes;
  }

  /**
   * The records of {@link outcomes} of the declared handler `handler`, typed by it.
   * - One record per node it ran on.
   * - What is there at once and what only after `done()` is as {@link outcomes} says.
   * - A commit handler has no records, so a call with one does not compile.
   */
  outcomesOf<R extends HandlerRef<string, Exclude<HandlerSpec, { readonly on: "commit" }>>>(
    handler: R,
  ): ReadonlyArray<RecordOf<R>> {
    return this.#context.outcomes.filter((record) => record.handler === handler.id) as ReadonlyArray<RecordOf<R>>;
  }

  /** @internal Sets the records of the outcomes this result reports (see {@link outcomes}). */
  withOutcomes(records: readonly OutcomeRecord[]): this {
    this.#context.outcomes = records;
    return this;
  }

  /**
   * @internal A new Verdict whose done() resolves to `final`, with this result's kind, reason, data, signal, handler,
   * state, times and records. The engine makes it for a send whose steps started background handlers.
   */
  awaiting(final: Promise<Result>): Verdict {
    return this.#verdictWith(this.#reason, this.#code, final)
      .withTimestamps(...this.#context.timestamps)
      .withOutcomes(this.#context.outcomes);
  }

  /**
   * The data of the rejected outcome a handler answered: the same object, not a copy. Undefined for a refusal without
   * data and for every other result. A tap reads it here, on the handler's result.
   */
  get data(): Readonly<Record<string, unknown>> | undefined {
    return this.#data;
  }

  /** The name of the declared outcome this result reports (a merge keeps the winner's), or undefined when no declared
   * handler answered it. */
  get outcomeName(): string | undefined {
    return this.#outcomeName;
  }

  /** @internal The id of the handler whose result this is (see withHandlerName); null when none is named. A merge
   * keeps the winner's. */
  get handlerName(): string | null {
    return this.#context.handler;
  }

  /**
   * Throws unless the result's kind is one of `kinds`; returns the result. It checks what is known when it is called,
   * and done() checks what comes later:
   * - A result whose kind is not InTransition is checked at once. One whose done() waits for background handlers is
   *   checked again when done() resolves, against the result it resolves to.
   * - An InTransition result is checked only when done() resolves, against the end it resolves to.
   * `.expect(...).done()` and `.done()` after `.expect(...)` are the same.
   *
   * @throws StateFlowError (SF066) naming the kind the result got, its signal and its handler.
   */
  expect(...kinds: ResultKind[]): this {
    if (this.kind !== ResultKind.InTransition && !kinds.includes(this.kind)) {
      throw new StateFlowError(
        "SF066",
        buildErrorMessages(
          this.kind,
          this.error,
          this.message,
          this.#context.signal,
          this.#context.handler,
          this.#context.stateUpdating,
        ),
        this.error,
      );
    }
    // done() checks the result it resolves to against these kinds. No side promise is parked for it: one that rejected
    // would be an unhandled rejection whenever done() is never called.
    this.#context.expectedKinds = kinds;
    return this;
  }

  /**
   * @internal Checks `final`, the result done() resolved to, against the kinds expect() stored. Throws when its kind
   * is not among them. Does nothing when expect() stored none.
   */
  #assertExpected(final: Result): Result {
    const expected = this.#context.expectedKinds;
    if (expected == null) {
      return final;
    }
    if (!expected.includes(final.kind)) {
      throw new StateFlowError(
        "SF066",
        buildErrorMessages(
          final.kind,
          final.error,
          final.message,
          final.#context.signal ?? this.#context.signal,
          final.#context.handler ?? this.#context.handler,
          final.#context.stateUpdating ?? this.#context.stateUpdating,
        ),
        final.error,
      );
    }
    return final;
  }

  /** @internal Sets the times the result spans: the earliest and the latest of `ts`. */
  withTimestamps(...ts: number[]): this {
    this.#context.timestamps = [Math.min(...ts), Math.max(...ts)];
    return this;
  }

  /** @internal Names the signal the result is about, for expect()'s message. */
  withSignal(signal: Signal | null): this {
    this.#context.signal = signal;
    return this;
  }

  /** @internal Names the handler whose result this is, for expect()'s message. */
  withHandlerName(name: string | null): this {
    this.#context.handler = name;
    return this;
  }

  /** @internal Names what the handler was doing ("enter media.producers[cam]"), for expect()'s message. */
  withStateUpdating(state: string | null): this {
    this.#context.stateUpdating = state;
    return this;
  }

  /**
   * Combines this result with a later one into a new result, which carries no outcome's data to fold.
   * - The higher kind wins: Error > Rejected > OK > Ignored.
   * - Of one kind this result, the earlier, wins, except:
   *   - two Ignored join their messages;
   *   - two Errors become one Error whose error is an AggregateError of both, its message theirs joined ("a; b").
   * - Each merge joins its two sides only. A third Error merged into that result nests the first AggregateError in a
   *   new one: its `errors` are [AggregateError(a, b), c], its message "a; b; c".
   * - The new result keeps the winner's signal, handler, state and refusal data (see `data`). It spans both results'
   *   times.
   *
   * @throws StateFlowError when either result is InTransition (a declared or pending transition).
   */
  merge(other: Result): Result {
    this.#refuseTransition();
    other.#refuseTransition();
    const winner = MERGE_ORDER.indexOf(other.kind) > MERGE_ORDER.indexOf(this.kind) ? other : this;
    let reason = winner.#reason;
    let code = winner.#code;
    // A merge that joins both messages names the first code of the two, so a cause with a code is never left
    // without it.
    if (this.kind === other.kind && this.kind === ResultKind.Ignored) {
      reason = joinMessages(String(this.#reason), String(other.#reason));
      code = this.code ?? other.code;
    } else if (this.kind === other.kind && this.kind === ResultKind.Error) {
      // The reason of an Error result is its Error: every way to build one goes through toError. The merged error is
      // not the engine's, so its code is held here.
      const errors = [this.#reason as Error, other.#reason as Error];
      reason = new MergedErrors(errors, joinMessages(errors[0].message, errors[1].message));
      code = this.code ?? other.code;
    }
    return winner.#verdictWith(reason, code).withTimestamps(...this.#context.timestamps, ...other.#context.timestamps);
  }

  /**
   * @internal A new Verdict of this result's kind, reason, data, signal, handler, state and times.
   * The engine names and tags copies only. Several rows may return one constant, so it never tags a result a row
   * returned or a handler's outcome became.
   *
   * @throws StateFlowError when this result is InTransition, as {@link Result.merge} does.
   */
  copy(): Verdict {
    this.#refuseTransition();
    return this.#verdictWith(this.#reason, this.#code).withTimestamps(...this.#context.timestamps);
  }

  // A declared or pending transition is no verdict, so the engine never merges or copies one. A merge or a copy would
  // drop the declared transition's decision, or the result a pending result waits for.
  #refuseTransition(): void {
    if (this.kind === ResultKind.InTransition) {
      throw new StateFlowError("SF067", "a pending or declared transition result cannot be merged or copied");
    }
  }

  // A new Verdict of this result's kind with `reason`, `code` and `pending`. It keeps the data, the outcome's name, and
  // the signal, handler and stateUpdating of the context.
  #verdictWith(reason: string | Error, code: string | null, pending: Promise<Result> | null = null): Verdict {
    const verdict = new Verdict(this.kind, reason, pending, code, this.#data, this.#outcomeName);
    const { signal, handler, stateUpdating } = this.#context;
    return verdict.withSignal(signal).withHandlerName(handler).withStateUpdating(stateUpdating);
  }

  get [Symbol.toStringTag](): string {
    return `Result.${ResultKind[this.kind]}`;
  }

  [Symbol.toPrimitive](): string {
    if (this.kind === ResultKind.Error) {
      return this.error != null ? String(this.error) : ResultKind[this.kind];
    }

    return `${ResultKind[this.kind]}${this.message != null ? `: ${this.message}` : ""}`;
  }
}

// Type-only key: no object holds it at run time.
declare const CALL: unique symbol;

/**
 * The call a row asks for (see {@link StateResult.call}): the call handler `N`, its name or its ref, `A`, the
 * arguments it passes, and `K`, their names, always derived from `A` and never passed. Type-only. Bare `CallOf` (its
 * defaults) is any call.
 * - `K` holds the names of every member when `A` is a union (the conditional distributes over it; `keyof` of a union
 *   gives only the names its members share). An object type admits more properties than it names, so a call that
 *   passes an argument its handler does not declare fits `args`, but not the declared names.
 * - `K` is a type parameter rather than a member computed from `A` so that TypeScript checks `A` in one direction
 *   only: a call's arguments may be narrower than the declared ones (a literal, a class instance), and its names
 *   fewer (an optional argument left out). A member computed from `A` makes TypeScript require `A` to fit both ways.
 */
export interface CallOf<
  N extends string | HandlerRef = string | HandlerRef,
  A extends object = any,
  K extends PropertyKey = A extends unknown ? keyof A : never,
> {
  readonly handler: N;
  readonly args: A;
  readonly argNames: K;
}

/**
 * What a row returns. A row may also return props or an instance bare:
 * - an instance is the same as `StateResult.ok(instance)`;
 * - props have no other way in, since ok and transition take instances only.
 * `TCall` is set on a {@link StateResult.call} only: the call it asks for. So a row's return type admits the calls of
 * its own variant only, with their declared arguments.
 */
export class StateResult<TCall extends CallOf = never> extends Result {
  // Type-only: the call this result asks for. Public, because a private member loses its type in the emitted
  // declarations.
  declare readonly [CALL]?: TCall;

  // The row's decision; null for ignored, rejected, error and a call.
  readonly #decision: Decision | null;

  // The handler a call asks for; null for every other decision.
  readonly #call: AskedCall | null;

  private constructor(
    kind: ResultKind,
    reason: string | Error,
    decision: Decision | null,
    call: AskedCall | null = null,
  ) {
    super(kind, reason);
    this.#decision = decision;
    this.#call = call;
    Object.freeze(this);
  }

  /** @internal The row's decision, read by the engine; null for ignored, rejected, error and a call. */
  get answer(): Decision | null {
    return this.#decision;
  }

  /** @internal The handler a call asks for, with its arguments, read by the engine; null for every other decision. */
  get call(): AskedCall | null {
    return this.#call;
  }

  /**
   * A row's decision: the node takes `next`, an instance of the row's own state, when every handler of the step passes.
   * When a handler refuses the step:
   * - with `failed`, the node goes to it. The dispatch's result is the refusal, with the refusals of the failed step's
   *   own handlers added as an Error (runFailedStep in failed-step.ts).
   * - without `failed`, the node stays as it was and nothing of the step commits.
   *
   * @param next - The instance the node takes.
   * @param failed - An instance of next's state, checked when the row returns. Its variant's FAILURE row, if any, takes
   *   the refusal into its props (see defineFlow). It may be next itself, or hold the instances next holds. The failed
   *   step calls the handlers of its diff from the instances before the signal. So an enter, update or exit handler
   *   the refused step ran may run again on the same instance in one dispatch.
   * @throws StateFlowError when `next` is not a state instance (a row answers with props by returning them bare), or
   *   `failed` is not an instance of next's state. Inside a row the throw becomes an Error result. A `next` of a state
   *   other than the row's own is an Error when the row returns.
   *
   * @example
   * ```ts
   * // When an enter handler of lamp.on refuses or throws, the lamp goes to broken.
   * defineFlow(lamp.off, { signals: { switchOn: (s) => StateResult.ok(lamp.on(s), lamp.broken(s)) } });
   * // broken takes the refusal's reason into its props.
   * defineFlow(lamp.broken, { outcomes: { [FAILURE]: (s, { reason }) => ({ ...s, reason: reason ?? null }) } });
   * ```
   */
  // `any` in every slot: a concrete instance is not assignable to `StateInstance` with its defaults, because
  // its definition's signals and string form are typed by its own props and signals. NoInfer makes `next` the
  // only inference site for T: `failed` is checked against next's type and takes no part in inferring it.
  static ok<T extends StateInstance<any, any, any, any>>(next: T, failed?: NoInfer<T>): StateResult {
    if (!isState(next)) {
      throw new StateFlowError("SF068", "StateResult.ok takes a state instance; a reducer returns props bare");
    }
    if (failed !== undefined && !(isState(failed) && failed[VARIANT][DEF] === next[VARIANT][DEF])) {
      throw new StateFlowError("SF069", "StateResult.ok: failed must be an instance of next's state");
    }
    return new StateResult(ResultKind.OK, "", { next, failed, transition: null });
  }

  /**
   * Declares a transition into `next`, an entry that waits for the world. Only a row returns it.
   * - The temp step commits `temp` at once, with the dispatch's other answers.
   * - The work is every transition handler of every asynchronous variant that the step from temp to next enters. They
   *   start together, with one AbortSignal.
   * - When each settles OK or Ignored, the outcomes with data they answered fold, and the next state commits.
   * - When one refuses or fails, or the work outlasts `timeoutMs`, the node goes to the failed state.
   * - The work never chooses a state. The target's lock stays held until the end.
   * - A transition with no work commits the next state inside the send that declared it. It has none when its end
   *   enters no asynchronous variant, or none with a transition handler set.
   *
   * @param next - The instance the node takes when the work succeeds.
   * @param temp - The instance the node holds while the work runs. Its own instance (`def(ctx)` for a top-level
   *   state) keeps it as it is, so the temp step changes nothing there.
   * @param failed - An instance of next's state, checked when the row returns. The node takes it when the work
   *   refuses, fails or outlasts its timeout, or when the end step is refused. Its variant's FAILURE row, if any, takes
   *   the failure into its props (see defineFlow). It may hold temp's and next's instances. As for ok's `failed`, the
   *   step into it may run again an enter or update handler that the refused temp step or end step ran.
   * @param options - `timeoutMs`, default 500.
   * @throws StateFlowError when:
   *   - next, temp or failed is not a state instance (a row answers with props by returning them bare);
   *   - the instances are not of one state definition;
   *   - the options are not an object that holds only `timeoutMs`, a positive finite number up to 2_147_483_647.
   *   Inside a row the throw becomes an Error result.
   *
   * @example
   * ```ts
   * play: (s, { url }) =>
   *   StateResult.transition(
   *     driver.active({ ...s, url, manifest: null }),
   *     driver.activating({ ...s, url }),
   *     driver.failed({ ...s, url }),
   *     { timeoutMs: 5000 },
   *   ),
   * ```
   */
  static transition<T extends StateInstance<any, any, any, any>>(
    next: T,
    temp: NoInfer<T>,
    failed: NoInfer<T>,
    options: TransitionOptions = {},
  ): StateResult {
    if (!isState(next)) {
      throw new StateFlowError(
        "SF070",
        "StateResult.transition takes a state instance as next; a reducer returns props bare",
      );
    }
    if (!isState(temp)) {
      throw new StateFlowError(
        "SF071",
        "StateResult.transition takes a state instance as temp, the instance the node holds while the work runs",
      );
    }
    if (!isState(failed)) {
      throw new StateFlowError(
        "SF072",
        "StateResult.transition takes failed, an instance of next's state, which the node takes when the work fails",
      );
    }
    const def = next[VARIANT][DEF];
    if (temp[VARIANT][DEF] !== def || failed[VARIANT][DEF] !== def) {
      throw new StateFlowError(
        "SF073",
        "StateResult.transition: next, temp and failed must be instances of one state definition",
      );
    }
    if (typeof options !== "object" || options === null) {
      throw new StateFlowError("SF074", "StateResult.transition: the options are an object { timeoutMs }");
    }
    const other = Object.keys(options).find((key) => key !== "timeoutMs");
    if (other !== undefined) {
      throw new StateFlowError("SF075", `StateResult.transition: the options take timeoutMs only, not ${other}`);
    }
    const timeoutMs = options.timeoutMs ?? 500;
    checkTimeout("StateResult.transition", timeoutMs);
    return new StateResult(ResultKind.InTransition, "", { next, failed, transition: { temp, timeoutMs } });
  }

  /**
   * The node stays as it is, and the call handler `handler` of the row's own variant (see {@link CallSpec}), named or
   * by its ref, runs in the step with `args`.
   * - The name and the arguments are checked where the row's return type is, against the calls of the row's variant.
   * - It runs after the step's enter handlers, with the step's AbortSignal, in the order the rows answered.
   * - Its outcome is recorded and logged, and folds nowhere: a call's outcomes carry no data.
   * - A rejected outcome refuses the step, as an enter handler's does.
   * - The other nodes the signal reaches answer as they would. A dispatch whose answers are calls only is OK.
   * - The row of a signal, a fact or a background handler's outcome may return it. A row of another state's outcome
   *   that returns it is an Error.
   *
   * @example
   * ```ts
   * // sendPing is a call handler of the row's own variant
   * keepaliveDue: (s) => StateResult.call("sendPing", { ws: s.ws }),
   * // the same call by its ref
   * keepaliveDue: (s) => StateResult.call(socket.live.handlers.sendPing, { ws: s.ws }),
   * ```
   */
  static call<R extends HandlerRef<string, CallSpec>>(handler: R, args: ArgsOf<R>): StateResult<CallOf<R, ArgsOf<R>>>;
  // `const`: nothing at a call by name says what the handler declares, so the arguments keep the types they are written
  // with ("low", not string), and the row's return type holds them to the declaration (ReadonlyDeep in rows.ts).
  static call<N extends string, const A extends object>(handler: N, args: A): StateResult<CallOf<N, A>>;
  static call(handler: string | HandlerRef, args: object): StateResult<CallOf> {
    return new StateResult(ResultKind.OK, "", null, { handler, args });
  }

  /** The row does not take the signal: its state stays as it is. */
  static ignored(message = ""): StateResult {
    return new StateResult(ResultKind.Ignored, message, null);
  }

  /** The row refuses the signal: nothing commits. */
  static rejected(message: string): StateResult {
    return new StateResult(ResultKind.Rejected, message, null);
  }

  /** The row fails with `error`; a value that is not an Error becomes one. Nothing commits. */
  static error(error: unknown): StateResult {
    return new StateResult(ResultKind.Error, toError(error), null);
  }
}

// The result kind of each kind of outcome.
const KIND_OF_OUTCOME = { ok: ResultKind.OK, ignored: ResultKind.Ignored, rejected: ResultKind.Rejected } as const;

/**
 * What a handler's outcome becomes in its step (see HandlerResult.of): a Result of the outcome's kind.
 * - Its message is the reason the outcome's declaration gives, and its `outcomeName` the outcome's name.
 * - It carries the data an ok outcome folds, and the commit delegates the outcome carries.
 * A tap is told it as the handler's result. A tap or a tool tells it by `instanceof` from a result the engine made in
 * the handler's place.
 */
export class HandlerResult extends Result {
  // The row name and data of an ok outcome with data, which folds; null for any other.
  readonly #named: NamedData | null;

  // The commit delegates, in the order they run (see DelegatingOutcome.onCommit).
  readonly #delegates: ReadonlyArray<() => void>;

  private constructor(
    kind: ResultKind,
    reason: string,
    named: NamedData | null,
    delegates: ReadonlyArray<() => void>,
    data: Readonly<Record<string, unknown>> | undefined,
    outcomeName: string | undefined,
  ) {
    super(kind, reason, null, null, data, outcomeName);
    this.#named = named;
    this.#delegates = delegates;
    Object.freeze(this);
  }

  /**
   * @internal The HandlerResult a step takes for `outcome`, an outcome of an exit, update, enter, call, commit or
   * transition handler.
   * - An ok outcome with data folds by its variant's row of the outcome's name. Other states' rows of that name take
   *   it.
   * - A rejected outcome carries its data as the refusal's `data`, and its name as `outcomeName`. The failed step's
   *   FAILURE row gets both.
   */
  static of(outcome: Outcome): HandlerResult {
    const { kind, name, data, reason } = outcome;
    return new HandlerResult(
      KIND_OF_OUTCOME[kind],
      reason ?? "",
      kind === "ok" && data !== undefined ? { name, data } : null,
      delegatesOf(outcome),
      kind === "rejected" ? (data as Readonly<Record<string, unknown>> | undefined) : undefined,
      name,
    );
  }

  /** @internal The HandlerResult of a stand-in's noOutcome: OK, with no outcome, no data and no commit delegates. */
  static none(): HandlerResult {
    return new HandlerResult(ResultKind.OK, "", null, [], undefined, undefined);
  }

  /** @internal The row name and data of an ok outcome with data, read by the engine; null for any other. */
  get named(): NamedData | null {
    return this.#named;
  }

  /** @internal The commit delegates, read by the engine, in the order they run. */
  get delegates(): ReadonlyArray<() => void> {
    return this.#delegates;
  }

  /** `Rejected(trackEnded): <reason>`, so the handler result in a log entry names the outcome. One that names no
   * outcome (see none) prints as any result does. */
  [Symbol.toPrimitive](): string {
    const name = this.outcomeName;
    return name === undefined
      ? super[Symbol.toPrimitive]()
      : `${ResultKind[this.kind]}(${name})${this.message !== null ? `: ${this.message}` : ""}`;
  }
}

/**
 * @internal Every result the engine makes: a merge, a refusal it finds, a timeout, an abort or a dispose, and the
 * pending result of a send whose end is still to come. The package does not export it. A row that returns one returns
 * no StateResult, which is an Error.
 */
export class Verdict extends Result {
  constructor(
    kind: ResultKind,
    reason: string | Error,
    pending: Promise<Result> | null = null,
    code: string | null = null,
    data: Readonly<Record<string, unknown>> | undefined = undefined,
    outcomeName: string | undefined = undefined,
  ) {
    super(kind, reason, pending, code, data, outcomeName);
    Object.freeze(this);
  }

  /** An OK result. */
  static ok(): Verdict {
    return new Verdict(ResultKind.OK, "");
  }

  /** An Ignored result; `code` names the table entry of a message the engine wrote, null when it wrote none. */
  static ignored(code: string | null = null, message = ""): Verdict {
    return new Verdict(ResultKind.Ignored, message, null, code);
  }

  /** A Rejected result whose message the engine wrote, with the code of that message's table entry. */
  static rejected(code: string, message: string): Verdict {
    return new Verdict(ResultKind.Rejected, message, null, code);
  }

  /** An Error result of `error`; a value that is not an Error becomes one (see toError). */
  static error(error: unknown): Verdict {
    return new Verdict(ResultKind.Error, toError(error));
  }

  /** An InTransition result whose `done()` resolves to `outcome`. */
  static pending(outcome: Promise<Result>): Verdict {
    return new Verdict(ResultKind.InTransition, "", outcome);
  }
}

/**
 * The Error an Error result carries: `error` itself, or for any other thrown value an Error with its string form as
 * the message. It never throws, so logging the result by its string form later cannot throw either. The engine maps
 * every handler's throw through here.
 */
function toError(error: unknown): Error {
  try {
    // Taken for every value, Errors too, so a value with no string form is caught here and not when the
    // result is logged: Object.create(null) and a revoked Proxy have none, and neither has an Error whose
    // toString or message getter throws.
    const text = String(error);
    return error instanceof Error ? error : new Error(text);
  } catch {
    return new Error("a thrown value with no string form", { cause: error });
  }
}

/**
 * @internal The AggregateError of two Errors that merged (see Result.merge). A log entry's data lists this kind of
 * error flat, and no other (flatErrors in log-entry.ts). Its name stays "AggregateError", so a result's text is the
 * same as an AggregateError's.
 */
export class MergedErrors extends AggregateError {}

/** Two messages joined with "; ", leaving out an empty one. */
function joinMessages(a: string, b: string): string {
  if (a === "") {
    return b;
  }
  if (b === "") {
    return a;
  }
  return `${a}; ${b}`;
}

/** The message of expect()'s SF066: the signal or the result, the handler, the kind it got, and its error or text. */
function buildErrorMessages(
  got: ResultKind,
  error: Error | null,
  message: string | null,
  signal: Signal | null = null,
  handler: string | null = null,
  stateUpd: string | null = null,
): string {
  let msg: string;

  if (signal != null) {
    msg = `[SF] Signal '${String(signal)}' `;
  } else {
    msg = "[SF] Result ";
  }

  if (handler != null) {
    msg += `in handler '${handler}()' `;
  }

  switch (got) {
    case ResultKind.Rejected:
      msg += "was rejected";
      break;
    case ResultKind.Error:
      msg += "threw an error";
      break;
    case ResultKind.InTransition:
      msg += "was in transition";
      break;
    case ResultKind.OK:
      msg += "was ok";
      break;
    default:
      msg += "was ignored";
  }

  if (stateUpd != null) {
    msg += ` while trying to ${stateUpd}`;
  }

  if (error != null) {
    msg += `: ${error}`;
  }

  if (message != null) {
    msg += `: Message: ${message}`;
  }
  return msg;
}

/**
 * The merge of `results`, folded left from the first (see {@link Result.merge}), so the first of a kind wins with its
 * handler and state. Always a new result, which the engine may tag: a copy of a single result, and Ignored for none.
 */
export function mergeResults(results: readonly Result[]): Result {
  if (results.length === 0) {
    return Verdict.ignored();
  }
  return results.slice(1).reduce((merged, r) => merged.merge(r), results[0].copy());
}
