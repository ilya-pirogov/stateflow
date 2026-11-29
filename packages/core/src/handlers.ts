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
  type Moment,
  type SpecOf,
} from "./outcomes";
import { HandlerResult, type Result, Verdict } from "./result";
import type { StateVariant } from "./state";
import { HANDLERS } from "./symbols";
import { isThenable, StateFlowError } from "./utils";

/**
 * The implementation of the declared handler `R` (see `handlers` in the options of a variant), typed from its
 * declaration: it gets the arguments the declaration's builder made, and in `tools` what {@link ToolsOf} lists, and
 * answers one outcome. What
 * each moment does with the answer, and when its signal aborts, HandlerSpec says; here is only how it answers:
 * - an enter, update, exit or call handler answers at once: a promise does not compile, and one that reaches the engine
 *   anyway is an Error that refuses the step, as a throw is (SF050);
 * - a transition handler answers by a promise: any other return does not compile, and one that reaches the engine
 *   anyway (SF052) is an Error that ends the transition in its failed, as a throw or a rejection is;
 * - a background or a commit handler answers at once or by a promise.
 * At every moment, an answer that no answer factory of the handler made is an Error (SF053) and counts as a throw of
 * that moment; a commit handler's promise is not awaited, so what it settles to is not checked.
 *
 * While `R` is a type parameter the moment is not known, so no function is assignable to the type: code generic over a
 * ref types its function by the parts every moment shares, `Parameters<Implementation<R>>` and
 * `Awaited<ReturnType<Implementation<R>>>`.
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
  sources: { readonly implementations: Implementations; readonly standIn: StandIn | null },
  variant: StateVariant,
  on: Moment,
  path: string,
): Declared[] {
  const { standIn } = sources;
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
 * handler runs for every node of the target's tree whose variant declares it, top-level or nested, as its moment says
 * (see HandlerSpec).
 *
 * In a step, exit handlers run first, then update, then enter, then the calls the step's reducers asked for (see
 * StateResult.call), all before the commit. Inside each top-level state's tree, nodes exit children first and later
 * siblings first, and update or enter parents first; the states take their turns in the flow's order, and one variant's
 * handlers run in the order the variant declares them. So when a node changes variant while a nested state it keeps
 * gets a new instance, that update runs after the node's exit and before its enter. A node that changes only because a
 * nested state in it changed gets no call of its own.
 *
 * When other states take an ok outcome with data that an update or enter handler answered, a further round of the same
 * step runs the handlers of the nodes their answers change, again exits, then updates, then enters, before the commit.
 *
 * After the commit, the commit delegates that the step's exit, update and enter handlers attached to their outcomes run
 * in the order of those calls, at a declared transition's end after those its transition handlers attached (see
 * DelegatingOutcome.onCommit), then the commit handlers of the variants that were entered, in the order of the enter
 * calls.
 *
 * An exit, update or enter handler's rejected outcome or throw refuses the dispatch, as a reducer's refusal does:
 * nothing commits, the dispatch's result is that failure (a throw becomes an Error), and the handler's result in the
 * log entry carries it. The other handlers of its moment still run, and when several fail, their failures merge in the
 * order the handlers were called, as above (see Result.merge): the first Rejected, or an Error over any Rejected. The
 * later moments, the commit and the commit handlers do not run. When a reducer declared a failed
 * (`StateResult.ok(next, failed)`), the failed step follows in the same dispatch, from the instances before the signal,
 * and its own handlers cannot stop its commit: their refusals join the dispatch's result as an Error. It calls the
 * handlers of the nodes it changes as any step does (see HandlerSpec for a handler called in both steps).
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
 * HandlerResult.of), or an Error for an answer the engine cannot use. These handlers are synchronous, so a promise is
 * an Error; so is a value that no answer factory of the handler made (see checkedOutcome), which throws.
 */
export function stepResult(answered: unknown, handlerName: string): Result {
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
