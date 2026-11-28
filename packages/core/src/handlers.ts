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
  type SpecOf,
} from "./outcomes";
import { outcomeResult, type Result, Verdict } from "./result";
import type { StateVariant } from "./state";
import { HANDLERS } from "./symbols";
import { isThenable, StateFlowError } from "./utils";

/**
 * The implementation of the declared handler `R` (see `handlers` in the options of a variant), typed from its
 * declaration: it gets the arguments the declaration's builder made, and in `tools` the factories of its outcomes (see
 * {@link ToolsOf}), and answers one outcome, at once or by a promise as its moment says:
 * - an enter, update, exit or call handler answers at once, inside its step, before the commit; a promise does not
 *   compile, and one that reaches the engine anyway is an Error that refuses the step, as a throw is (SF050). The
 *   step's signal, which an enter, update or call handler gets, aborts when the step does not commit, whatever kept it
 *   from committing: a handler refused or threw, an outcome did not fold, another state's answer to it failed, the
 *   outcomes broke a DisposableBox rule, or a throw stopped the step before its commit. Nothing undoes what the handler
 *   did, so on the abort it releases what it made in that call; a DisposableBox its outcome carries the engine disposes
 *   instead, unless the states committed after hold it (see DisposableBox). Once the step commits, the signal never
 *   aborts. It aborts as the step ends, inside the dispatch, so its listeners must not dispatch to or dispose their own
 *   target synchronously. An exit handler gets no signal: it releases, and makes nothing to release when its step does
 *   not commit. A handler runs in every step that enters, updates or leaves its variant at its node, so one dispatch
 *   may call it twice for one instance: in a refused step and again in the failed step after it, when that step enters,
 *   updates or leaves the same instance at that node (see StateResult.ok), or in a declared transition's refused end
 *   and again in its failed end. What it does at once must bear a second call; a release that must happen once waits
 *   for the commit in a commit delegate (see DelegatingOutcome.onCommit), or is left to the engine through a
 *   DisposableBox the state holds.
 * - a transition handler answers by a promise, with the transition's signal; any other return does not compile, and one
 *   that reaches the engine anyway (SF052), a throw or a rejection is an Error that ends the transition in its failed.
 *   Its signal aborts when the work's outcome will not commit, with a TransitionAborted whose kind says why: `aborted`,
 *   an abort of the transition was accepted; `timeout`, the work outlasted its timeout and the failed end has run;
 *   `disposed`, disposeFlow ran; `failed`, a handler of the work refused or failed, or every handler succeeded and the
 *   end step did not commit, and the failed end has run. Once it has aborted, the engine drops whatever the handler
 *   answers or throws; a DisposableBox its outcome carries the engine disposes.
 * - a background handler answers at once or by a promise; its answer is a step of its own once it settles. Its signal
 *   aborts when its answer will not be taken: a step left the variant at the node (a TransitionAborted of kind
 *   dropped), or disposeFlow ran (kind disposed). Its synchronous part, and the signal's abort listeners when a step
 *   leaves the variant, run inside that step. A throw, or a rejected promise, is recorded as its `error` and changes no
 *   state.
 * - a commit handler runs right after the commit, may return a promise, and cannot fail the step: a throw is logged as
 *   its Error, and a promise is not awaited, its rejection reported with console.error.
 * Every one of them runs inside a step, so it may not dispatch to or dispose its own target synchronously: that throws.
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
 * AbortSignal of its moment, `signal`, but for an exit and a commit handler, which release and make nothing to release
 * when the step does not commit.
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
export type StandIn = (handler: HandlerRef, at: { readonly on: HandlerSpec["on"]; readonly path: string }) => Untyped;

/** A declared handler of a variant that runs on a target: its ref, its declaration, and what runs for it, the
 * target's stand-in or its implementation. */
export type Declared = { ref: HandlerRef; spec: HandlerSpec; implementation: Untyped };

/**
 * The declared handlers of `variant` at the moment `on` that run on a target's node at `path` (the path as the log
 * names it, a HandlerCall's `name`), in the order the variant declares them, each with what runs for it: while the
 * target's stand-in is in force, a call of what the stand-in gives for it at that moment on that node; otherwise the
 * implementation its setup registered. One with neither does not run: a stand-in disposed while a transition's end or a
 * work's answer was still to come leaves a handler with nothing set, which only the next send refuses (see dispatch).
 */
export function declaredFor(
  sources: { readonly implementations: Implementations; readonly standIn: StandIn | null },
  variant: StateVariant,
  on: HandlerSpec["on"],
  path: string,
): Declared[] {
  const { standIn } = sources;
  return Object.entries(variant[HANDLERS] as HandlerSpecs)
    .filter(([, spec]) => spec.on === on)
    .flatMap(([name, spec]) => {
      const ref = (variant.handlers as Readonly<Record<string, HandlerRef>>)[name];
      const implementation: Untyped | undefined =
        standIn === null ? sources.implementations.get(ref) : (args, tools) => standIn(ref, { on, path })(args, tools);
      return implementation === undefined ? [] : [{ ref, spec, implementation }];
    });
}

/**
 * Registers the implementations of a flow's declared handlers; applyFlow passes it to its initializer. A declared
 * handler runs for every node of the target's tree whose variant declares it, top-level or nested, as its moment says
 * (see {@link Implementation}).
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
 * log entry carries it. The other handlers of its phase still run, and when several fail, their failures merge in the
 * order the handlers were called, as above (see Result.merge): the first Rejected, or an Error over any Rejected. The
 * later phases, the commit and the commit handlers do not run. When a reducer declared a failed
 * (`StateResult.ok(next, failed)`), the failed step follows in the same dispatch, from the instances before the signal,
 * and its own handlers cannot stop its commit: their refusals join the dispatch's result as an Error. It calls the
 * handlers of the nodes it changes as any step does, so an exit the refused step made runs again where the failed step
 * leaves the same instance, and an enter or update runs again where the failed holds, at a position, the instance the
 * refused step entered or updated there. Nothing undoes what the handlers that ran did: a node the failed step keeps as
 * the same instance gets no call, even one the refused step exited. The refused step's enter and update handlers learn
 * of the refusal from their AbortSignal, which aborts, and release what they made; a release of what the step replaces
 * waits for the commit in a commit delegate, which a refused step drops. A commit handler cannot refuse.
 *
 * A transition declared by a reducer (`StateResult.transition`) runs the transition handlers of every asynchronous
 * variant its end enters as its work, after its temp step committed and before its end step.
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
 * outcomeResult), or an Error for an answer the engine cannot use. These handlers are synchronous, so a promise is an
 * Error; so is a value that no answer factory of the handler made (see checkedOutcome), which throws.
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
  return outcomeResult(checkedOutcome(answered, handlerName));
}

/**
 * Calls a transition handler and maps what it gives to a promise of its Result that never rejects, so the merge of a
 * transition's work never meets a value it cannot merge and its end always comes. `invoke` calls the handler and gives
 * the promise of the Result its outcome becomes: the caller makes that Result, since it also keeps the outcome for the
 * handler's record. A throw, or a return that is no promise, is an Error at once; a rejection, a throw while the
 * outcome is read included, is an Error when it settles.
 */
export function transitionResult(invoke: () => unknown, handlerName: string): Promise<Result> {
  try {
    const returned = invoke();
    if (!isThenable(returned)) {
      return Promise.resolve(
        Verdict.error(new StateFlowError("SF052", `Transition handler '${handlerName}' returned no promise`)),
      );
    }
    return Promise.resolve(returned as PromiseLike<Result>).then(
      (result) => result,
      (reason: unknown) => Verdict.error(reason),
    );
  } catch (err) {
    // A throw from invoke, or from reading `then` on what it returned.
    return Promise.resolve(Verdict.error(err));
  }
}
