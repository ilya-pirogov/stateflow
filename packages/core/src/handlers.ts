/**
 * Handlers: the implementations a flow registers for the handlers its variants declare, which of them run for a variant
 * at a given moment, and what their answers count as. A target keeps its implementations by the declared handler's
 * ref. So a variant of a nested state is served like a top-level one, and two definitions that share a name never share
 * handlers.
 *
 * The words it takes from other modules:
 * - a declared handler, its ref and its moment (outcomes.ts): a handler a variant declares by name, `{ on, args,
 *   outcomes }`; the ref names it in code; the moment, its `on`, says when it runs.
 * - a step (step.ts): one change of a target's states, which commits whole or not at all.
 * - a stand-in (replaceHandlers in stand-ins.ts): what a test sets to run in place of every declared handler.
 * - a transition's work (transition.ts): the transition handlers a declared transition runs while its node waits.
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
 * The implementation of the declared handler `R`, typed from its declaration. It gets the arguments its builder made
 * and the tools {@link ToolsOf} lists, and answers one outcome, as its moment says (see each member of HandlerSpec):
 * - an enter, update, exit or call handler answers at once;
 * - a transition handler answers by a promise;
 * - a background or a commit handler answers at once or by a promise; a commit handler's is not awaited.
 *
 * Its error codes:
 * - SF050: an enter, update, exit or call handler's promise reaches the engine (stepResult).
 * - SF052: a transition handler's return that is no promise reaches the engine (transitionResult).
 * - SF053: an answer that no answer factory of the handler made (checkedOutcome in outcomes.ts).
 * - SF016: a dispatch to its own target from its synchronous part, which runs inside a step, or from an abort listener
 *   of a signal a step aborts.
 * - SF043: a dispose of its own target from the same places.
 * The first three count as a throw of the handler at that moment.
 *
 * While `R` is a type parameter, no function is assignable to the type. Generic code types its function by
 * `Parameters<Implementation<R>>` and `Awaited<ReturnType<Implementation<R>>>`.
 */
export type Implementation<R extends HandlerRef> =
  SpecOf<R> extends { readonly on: "exit" | "update" | "enter" | "call" }
    ? (args: ArgsOf<R>, tools: ToolsOf<R>) => AnswerOf<R>
    : SpecOf<R> extends { readonly on: "transition" }
      ? (args: ArgsOf<R>, tools: ToolsOf<R>) => Promise<AnswerOf<R>>
      : (args: ArgsOf<R>, tools: ToolsOf<R>) => AnswerOf<R> | Promise<AnswerOf<R>>;

/**
 * What an implementation of `R` gets besides its arguments:
 * - `answer`, the factories of its outcomes;
 * - `signal`, the AbortSignal of its moment. An exit handler gets none: it only releases, so a step that does not
 *   commit leaves it nothing to undo. A commit handler gets none: its step has committed, so nothing aborts it.
 */
type ToolsOf<R extends HandlerRef> =
  SpecOf<R> extends { readonly on: "exit" | "commit" }
    ? { readonly answer: Answers<R> }
    : { readonly answer: Answers<R>; readonly signal: AbortSignal };

/** An implementation of a declared handler as the engine calls it, whatever the declaration it was typed by. */
type Untyped = (args: object, tools: object) => unknown;

/** A target's implementations of declared handlers, by the handler's ref. */
export type Implementations = Map<HandlerRef, Untyped>;

/**
 * What stands in for every declared handler of a target while replaceHandlers is in force. For one call of `handler`
 * it gives the function the engine calls in the handler's place, as it would call an implementation. `at` says the
 * moment the handler is declared at, and the path of the node it runs on as the log and the outcome records name it.
 */
export type StandIn = (handler: HandlerRef, at: { readonly on: Moment; readonly path: string }) => Untyped;

/** A declared handler of a variant that runs on a target: its ref, its declaration, and what runs for it (the
 * target's stand-in or its implementation). */
export type Declared = { ref: HandlerRef; spec: HandlerSpec; implementation: Untyped };

/**
 * The declared handlers of `variant` at the moment `on` that run on a target's node at `path` (the path as the log
 * names it, a HandlerCall's `name`), in the order the variant declares them. Each comes with what runs for it:
 * - while the target's stand-in is in force, a call of what the stand-in gives for it at that moment on that node;
 * - otherwise, the implementation the target's setup registered.
 * A handler with neither is left out (see the case below).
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
      // A send checks that every declared handler is set before its step runs (checkHandlersSet in stand-ins.ts).
      // A transition's end or a background answer has no caller to throw to, and finishes what a send started with
      // what is set then, so the handler is skipped. The target's next send throws for it (SF103).
      const standInRemovedWhileAnswerDue = implementation === undefined;
      return standInRemovedWhileAnswerDue ? [] : [{ ref, spec, implementation }];
    });
}

/**
 * Registers the implementations of a flow's declared handlers; applyFlow passes it to its initializer. A declared
 * handler runs on every node of the target's tree whose variant declares it, top-level or nested, at its moment (see
 * each member of HandlerSpec). The order of a step's handlers is the step's (see runStep in step.ts).
 */
export interface StateManager {
  /**
   * Registers `implementation` for the declared handler `handler`, `state.variant.handlers.<name>`, typed from its
   * declaration (see {@link Implementation}). Every handler the flow declares needs one, or a stand-in (see
   * replaceHandlers). Otherwise the target's first send throws, naming each handler that has none (checkHandlersSet in
   * stand-ins.ts).
   * @throws StateFlowError SF094 when the handler has an implementation on this target already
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
 * What the answer of an exit, update, enter or call handler counts as in its step:
 * - the Result its outcome becomes (see HandlerResult.of);
 * - an OK for noOutcome;
 * - an Error for a promise (SF050), since these handlers are synchronous.
 * @throws StateFlowError SF053 for a value that no answer factory of the handler made (see checkedOutcome)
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
 * Calls a transition handler and maps what it gives to a promise of its Result that never rejects. So the merge of a
 * transition's work never meets a value it cannot merge, and its end always comes.
 * - `invoke` calls the handler. The caller's `take` makes the Result of what its promise resolves to, and keeps the
 *   outcome for the handler's record.
 * - A throw, or a return that is no promise (SF052), is an Error at once.
 * - A rejection, or a throw of `take`, is an Error when it settles.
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
