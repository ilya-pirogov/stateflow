/**
 * The dummies a test runs a product on (see Dummies).
 * - a stand-in: what the engine runs in place of every declared handler's implementation on one target while
 *   replaceHandlers keeps it in force.
 */
import {
  type Answers,
  DisposableBox,
  type HandlerRef,
  type Implementation,
  noOutcome,
  replaceHandlers,
} from "@state-flow/core";
import { holdCall } from "./held-calls";
import { answersLater, type Factories } from "./stand-ins";

/** The arguments an implementation of `R` gets. */
type ArgsOf<R extends HandlerRef> = Parameters<Implementation<R>>[0];
/** Any outcome an implementation of `R` answers. */
type AnswerOf<R extends HandlerRef> = Awaited<ReturnType<Implementation<R>>>;
/** A script as the dummies keep it, whatever the declaration it was typed by. */
type Script = (args: object, answer: Factories) => unknown;

/** One call of a transition or a background handler that has not been answered. */
interface OpenCall<R extends HandlerRef> {
  readonly args: ArgsOf<R>;
  /**
   * Answers the call now.
   * - A background handler's answer folds as a step of its own, after this returns: await `done()` of the send that
   *   started the handler to see it.
   * - After an accepted abort, resolving the aborted transition handler's call ends the abort's wait, which otherwise
   *   lasts until the handler's deadline: its timedOut, or the transition's timeoutMs. The engine drops the answer.
   */
  resolve(pick: (answer: Answers<R>) => AnswerOf<R>): void;
}

/**
 * What `dummies(target)` returns, the dummies of one target: one for every handler its flow declares, registered or
 * not. Each records its calls and answers as the test scripts it. So a product with no real handler yet runs on them,
 * and a product with real handlers runs none of them. Make them before the target's first send, which checks that
 * every declared handler is set.
 * - Unscripted, at a moment that answers at once (enter, update, exit, call, commit), a dummy does nothing: the step
 *   goes on, and its result records no outcome of the handler (see noOutcome).
 * - Unscripted, at a moment that waits (transition, background), it leaves its call open until the test resolves it
 *   (`pending`), or a walk answers it: by a move, or at once when the engine aborts it.
 * - Scripted, at either, it answers what the script picks.
 * - A script that throws is a handler that threw. The engine checks an answer as it checks an implementation's.
 */
export interface Dummies extends Disposable {
  /**
   * From now on `handler` answers what `script` picks with its outcome factories. A transition or a background handler
   * then answers without waiting for the test, so `pending` does not list its call.
   * - The script returns the answer, or whatever an implementation of the handler may return: for a transition or a
   *   background handler a promise of the answer, which the dummy answers once it settles.
   */
  answer<R extends HandlerRef>(
    handler: R,
    script: (args: ArgsOf<R>, answer: Answers<R>) => AnswerOf<R> | ReturnType<Implementation<R>>,
  ): void;
  /**
   * A copy, as of now, of the calls of `handler` that are open, oldest first. A call stays listed until it is resolved,
   * also after its transition or its background run ended (a timeout, an abort, leaving the variant). Resolving it
   * then changes nothing: the engine drops a late answer.
   */
  pending<R extends HandlerRef>(handler: R): readonly OpenCall<R>[];
  /** A copy, as of now, of the arguments of every call of `handler`, oldest first. */
  calls<R extends HandlerRef>(handler: R): readonly ArgsOf<R>[];
}

/**
 * Stands a dummy in for every handler the flow of `target` declares (see replaceHandlers) until the dummies are
 * disposed. Then the target's next send checks again that every declared handler is set. A later `dummies()` or
 * `replaceHandlers` on the target replaces these: their scripts and their dispose then do nothing.
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function dummies(target: object): Dummies {
  // By the handler's id. Each map holds the calls of handlers of every declaration, so it is untyped, and what the
  // members below hand out is cast to the types of the handler asked for.
  const scripts = new Map<string, Script>();
  const called = new Map<string, object[]>();
  // Each open call, oldest first, with its handler's id; resolving a call deletes it.
  const open = new Map<OpenCall<HandlerRef>, string>();
  const standIns = replaceHandlers(target, (handler, { on, path }) => (args, tools) => {
    const { answer } = tools as { readonly answer: Factories };
    called.set(handler.id, [...(called.get(handler.id) ?? []), args]);
    const script = scripts.get(handler.id);
    if (!answersLater(on)) {
      return script === undefined ? noOutcome : script(args, answer);
    }
    if (script !== undefined) {
      return Promise.resolve(script(args, answer));
    }
    return new Promise((settle) => {
      // A walk may hold the call too (see holdCall). The first answer, the test's or a move's, ends it for both.
      const answerCall = holdCall(target, handler.id, path, tools, (answered) => {
        open.delete(call);
        settle(answered);
      });
      const call: OpenCall<HandlerRef> = {
        args,
        resolve: (pick) => answerCall(pick(answer as Answers<HandlerRef>)),
      };
      open.set(call, handler.id);
    });
  });
  return {
    answer(handler, script) {
      scripts.set(handler.id, script as unknown as Script);
    },
    pending: <R extends HandlerRef>(handler: R) =>
      [...open].filter(([, id]) => id === handler.id).map(([call]) => call) as unknown as OpenCall<R>[],
    calls: <R extends HandlerRef>(handler: R) => [...(called.get(handler.id) ?? [])] as ArgsOf<R>[],
    [Symbol.dispose]: () => standIns[Symbol.dispose](),
  };
}

/**
 * A DisposableBox for a test on dummies, where a state holds a world object that the test does not have: in an
 * outcome's data a dummy answers, or in the props of a state a flow starts from (FlowConfig.start). It holds a fake
 * value named `name`, which has none of the members of `T`. It counts how often the engine disposed it,
 * `box.deref().disposals`. It needs no target.
 */
export function standInBox<T>(name: string): DisposableBox<T & { readonly disposals: number }> {
  const fake = {
    disposals: 0,
    [Symbol.dispose]() {
      fake.disposals += 1;
    },
  };
  // The fake value is no T: the cast lets the box stand where a T's box is expected, and nothing derefs it there.
  return DisposableBox.of(fake as unknown as T & typeof fake, { displayName: name });
}
