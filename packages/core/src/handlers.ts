/**
 * Handlers: the implementations a flow registers for the handlers its variants declare, which of them run for a variant
 * at a given moment, and what their answers mean. A target keeps its implementations by the declared handler's ref, so
 * a variant of a nested state is served like a top-level one, and two definitions that share a name never share
 * handlers.
 */
import {
  type AnswerOf,
  type Answers,
  type ArgsOf,
  checkedOutcome,
  type HandlerRef,
  type HandlerSpec,
  type HandlerSpecs,
  isNoOutcome,
  type Moment,
  type SpecOf,
} from "./outcomes";
import { HandlerResult, type Result, Verdict } from "./result";
import type { StateVariant } from "./state";
import { HANDLERS } from "./symbols";
import { isThenable, StateFlowError } from "./utils";

/**
 * The implementation of the declared handler `R`, typed from its declaration: it gets the arguments its builder made
 * and the tools {@link ToolsOf} lists, and answers one outcome, as its moment says (see each member of HandlerSpec):
 * - an enter, update, exit or call handler at once; a promise that reaches the engine is an Error (SF050);
 * - a transition handler by a promise; any other return that reaches the engine is an Error (SF052);
 * - a background or a commit handler at once or by a promise (a commit handler's is not awaited).
 * An answer no answer factory of the handler made is an Error (SF053), as a throw at that moment is. Its synchronous
 * part runs inside a step, so it may not dispatch to or dispose its own target there (SF016, SF043); nor may the abort
 * listeners of a signal that a step aborts. While `R` is a type parameter no function is assignable to the type:
 * generic code types its function by
 * `Parameters<Implementation<R>>` and `Awaited<ReturnType<Implementation<R>>>`.
 */
export type Implementation<R extends HandlerRef> =
  SpecOf<R> extends { readonly on: "exit" | "update" | "enter" | "call" }
    ? (args: ArgsOf<R>, tools: ToolsOf<R>) => AnswerOf<R>
    : SpecOf<R> extends { readonly on: "transition" }
      ? (args: ArgsOf<R>, tools: ToolsOf<R>) => Promise<AnswerOf<R>>
      : (args: ArgsOf<R>, tools: ToolsOf<R>) => AnswerOf<R> | Promise<AnswerOf<R>>;

/**
 * What an implementation of `R` gets besides its arguments: `answer`, the factories of its outcomes, and the
 * AbortSignal of its moment, `signal`, except for an exit and a commit handler, which release and make nothing to
 * release when the step does not commit.
 */
type ToolsOf<R extends HandlerRef> =
  SpecOf<R> extends { readonly on: "exit" | "commit" }
    ? { readonly answer: Answers<R> }
    : { readonly answer: Answers<R>; readonly signal: AbortSignal };

/** An implementation of a declared handler as the engine calls it, whatever the declaration it was typed by. */
type Untyped = (args: object, tools: object) => unknown;

/** A target's implementations of declared handlers, by the handler's ref. */
export type Implementations = Map<HandlerRef, Untyped>;

/** What stands in for every declared handler of a target while replaceHandlers is in force: the function the engine
 * calls in place of the handler `handler` in one call of it, as it would call an implementation. `at` says the moment
 * the handler is declared at and the path of the node it runs on, as the log and the outcome records name it. */
export type StandIn = (handler: HandlerRef, at: { readonly on: Moment; readonly path: string }) => Untyped;

/** A declared handler of a variant that runs on a target: its ref, its declaration, and what runs for it, the
 * target's stand-in or its implementation. */
export type Declared = { ref: HandlerRef; spec: HandlerSpec; implementation: Untyped };

/**
 * The declared handlers of `variant` at the moment `on` that run on a target's node at `path` (the path as the log
 * names it, a HandlerCall's `name`), in the order the variant declares them, each with what runs for it: while the
 * target's stand-in is in force, a call of what the stand-in gives for it at that moment on that node; otherwise the
 * implementation its setup registered. One with neither does not run.
 */
export function declaredFor(
  sources: { readonly implementations: Implementations; readonly handlersReplacedBy: StandIn | null },
  variant: StateVariant,
  on: Moment,
  path: string,
): Declared[] {
  const standIn = sources.handlersReplacedBy;
  return Object.entries(variant[HANDLERS] as HandlerSpecs)
    .filter(([, spec]) => spec.on === on)
    .flatMap(([name, spec]) => {
      const ref = (variant.handlers as Readonly<Record<string, HandlerRef>>)[name];
      const implementation: Untyped | undefined =
        standIn === null ? sources.implementations.get(ref) : (args, tools) => standIn(ref, { on, path })(args, tools);
      // Nothing is set only once a stand-in was disposed while a transition's end or a background handler's answer was
      // still to come. That end or answer has no caller to throw to, and finishes what a send started with what is set
      // then, so the handler is skipped; the target's next send throws for it (SF103).
      return implementation === undefined ? [] : [{ ref, spec, implementation }];
    });
}

/**
 * Registers the implementations of a flow's declared handlers; applyFlow passes it to its initializer. A declared
 * handler runs on every node of the target's tree whose variant declares it, top-level or nested, at its moment (see
 * each member of HandlerSpec); the order of a step's handlers is the step's (see runStep in step.ts).
 */
export interface StateManager {
  /**
   * Registers `implementation` for the declared handler `handler`, `state.variant.handlers.<name>`, typed from its
   * declaration (see {@link Implementation}). Every handler the flow declares needs one, or a stand-in (see
   * replaceHandlers): else the target's first send throws, naming each handler that has none (see dispatch).
   * @throws StateFlowError when the handler has an implementation on this target already
   */
  addHandler<R extends HandlerRef>(handler: R, implementation: NoInfer<Implementation<R>>): void;
}

/** The StateManager whose addHandler registers into `implementations`. */
export function stateManager(implementations: Implementations): StateManager {
  return {
    addHandler: (handler, implementation) => {
      if (implementations.has(handler)) {
        throw new StateFlowError(
          "SF094",
          `${handler.id} has an implementation already; a declared handler takes one per target`,
        );
      }
      implementations.set(handler, implementation as Untyped);
    },
  };
}

/**
 * What the answer of an exit, update, enter or call handler counts as in its step: the Result its outcome becomes (see
 * HandlerResult.of), an OK for noOutcome, or an Error for an answer the engine cannot use. These handlers are
 * synchronous, so a promise is an Error; so is a value that no answer factory of the handler made (see checkedOutcome),
 * which throws.
 */
export function stepResult(answered: unknown, handlerName: string): Result {
  // A stand-in answers for any handler, and a handler may declare no outcome that changes nothing (only outcomes with
  // data, or only refusals), so a stand-in that must do nothing answers noOutcome.
  if (isNoOutcome(answered)) {
    return HandlerResult.none();
  }
  if (isThenable(answered)) {
    // Not awaited, and nothing else will observe it: without a handler its rejection would surface as an
    // unhandled rejection.
    Promise.resolve(answered).catch(() => {});
    return Verdict.error(
      new StateFlowError(
        "SF050",
        `Handler '${handlerName}' returned a promise; enter, exit, update and call handlers are synchronous`,
      ),
    );
  }
  return HandlerResult.of(checkedOutcome(answered, handlerName));
}

/**
 * Calls a transition handler and maps what it gives to a promise of its Result that never rejects, so the merge of a
 * transition's work never meets a value it cannot merge and its end always comes. `invoke` calls the handler, and
 * the caller's `take` makes the Result of what its promise resolves to, and keeps the outcome for the handler's
 * record. A throw, or a return that is no promise, is an Error at once; a rejection, or a
 * throw of `take`, is an Error when it settles.
 */
export function transitionResult(
  invoke: () => unknown,
  take: (answered: unknown) => Result,
  handlerName: string,
): Promise<Result> {
  try {
    const returned = invoke();
    if (!isThenable(returned)) {
      return Promise.resolve(
        Verdict.error(new StateFlowError("SF052", `Transition handler '${handlerName}' returned no promise`)),
      );
    }
    return Promise.resolve(returned)
      .then(take)
      .catch((reason: unknown) => Verdict.error(reason));
  } catch (err) {
    // A throw from invoke, or from reading `then` on what it returned.
    return Promise.resolve(Verdict.error(err));
  }
}
