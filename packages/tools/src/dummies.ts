import {
  type Answers,
  addFlowTap,
  DisposableBox,
  type HandlerRef,
  type Implementation,
  listHandlers,
  noOutcome,
  replaceHandlers,
} from "@state-flow/core";

/** The arguments an implementation of `R` gets. */
type ArgsOf<R extends HandlerRef> = Parameters<Implementation<R>>[0];
/** Any outcome an implementation of `R` answers. */
type AnswerOf<R extends HandlerRef> = Awaited<ReturnType<Implementation<R>>>;
/** The answer factories of a handler, as the engine passes them to an implementation, untyped. */
export type Factories = Readonly<Record<string, (data?: unknown) => unknown>>;
/** A script as the dummies keep it, whatever the declaration it was typed by. */
type Script = (args: object, answer: Factories) => unknown;

/** One call of a transition or a background handler that has not been answered; `resolve` answers it now. */
interface OpenCall<R extends HandlerRef> {
  readonly args: ArgsOf<R>;
  resolve(pick: (answer: Answers<R>) => AnswerOf<R>): void;
}

/**
 * What `dummies(target)` returns, the dummies of one target: one for every handler its flow declares, registered or
 * not, which records each call and answers as the test scripts it. So a product with no real handler yet runs on them,
 * and a product with real handlers runs none of them. Make them before the target's first send, which checks that
 * every declared handler is set. Unscripted, a handler that runs inside its step does nothing: the step goes on, and
 * its result records no outcome of the handler (see noOutcome). A transition or a background handler leaves its call
 * open until the test resolves it (`pending`). A script that throws is a handler that threw. The engine checks an
 * answer as it checks an implementation's.
 */
export interface Dummies extends Disposable {
  /** From now on `handler` answers what `script` picks with its outcome factories; a transition or a background
   * handler answers what the script picks without waiting for the test, so `pending` does not list its call. */
  answer<R extends HandlerRef>(handler: R, script: (args: ArgsOf<R>, answer: Answers<R>) => AnswerOf<R>): void;
  /** A copy, as of now, of the calls of `handler` that are open, oldest first. A call stays listed after its transition
   * ended without it (a timeout, an abort); resolving it then changes nothing, since the engine drops a late answer. */
  pending<R extends HandlerRef>(handler: R): readonly OpenCall<R>[];
  /** A copy, as of now, of the arguments of every call of `handler`, oldest first. */
  calls<R extends HandlerRef>(handler: R): readonly ArgsOf<R>[];
}

/**
 * Stands a dummy in for every handler the flow of `target` declares (see replaceHandlers) until the dummies are
 * disposed; then the target's next send checks again that every declared handler is set.
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function dummies(target: object): Dummies {
  // By the handler's id. Each map holds the calls of handlers of every declaration, so it is untyped, and what the
  // members below hand out is cast to the types of the handler asked for.
  const scripts = new Map<string, Script>();
  const called = new Map<string, object[]>();
  // Each open call, oldest first, with its handler's id; resolving a call deletes it, which a second resolve repeats.
  const open = new Map<OpenCall<HandlerRef>, string>();
  const standIns = replaceHandlers(target, (handler, { on }) => (args, tools) => {
    const { answer } = tools as { readonly answer: Factories };
    listOf(called, handler.id).push(args);
    const script = scripts.get(handler.id);
    if (!answersLater(on)) {
      return script === undefined ? noOutcome : script(args, answer);
    }
    if (script !== undefined) {
      return Promise.resolve(script(args, answer));
    }
    return new Promise((settle) => {
      const call: OpenCall<HandlerRef> = {
        args,
        resolve: (pick) => {
          open.delete(call);
          settle(pick(answer as Answers<HandlerRef>));
        },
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
    calls: <R extends HandlerRef>(handler: R) => [...listOf(called, handler.id)] as ArgsOf<R>[],
    [Symbol.dispose]: () => standIns[Symbol.dispose](),
  };
}

/** The list under `key` in `lists`, made empty on first use. */
function listOf<T>(lists: Map<string, T[]>, key: string): T[] {
  const list = lists.get(key) ?? [];
  lists.set(key, list);
  return list;
}

/** Whether a handler declared at the moment `on` answers by a promise: a transition or a background handler. */
export function answersLater(on: string): boolean {
  return on === "transition" || on === "background";
}

/**
 * Until `scope` ends, calls `onFirst` once for each target that a dispatch is sent to, before the dispatch checks that
 * the target's declared handlers are set (see addFlowTap): so the targets a build makes and sends to can stand in from
 * their first send. `scope` holds only the tap; what `onFirst` sets is the caller's to keep and end.
 */
export function onFirstDispatch(scope: DisposableStack, onFirst: (target: object) => void): void {
  const seen = new Set<object>();
  const dispatched = (target: object) => {
    if (!seen.has(target)) {
      seen.add(target);
      onFirst(target);
    }
  };
  scope.defer(addFlowTap({ dispatched, handled() {}, ended() {} }));
}

/**
 * Whether a stand-in is in force on `target` (see replaceHandlers), a test's dummies for example: the engine keeps one
 * stand-in per target, and a second would replace the first.
 */
export function hasStandIn(target: object): boolean {
  return listHandlers(target).some((entry) => "set" in entry && entry.set === "stand-in");
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers) by one that does nothing: it answers
 * noOutcome, by a promise at the moments that answer by one. Returns what ends it; or undefined, changing nothing, when
 * a stand-in is already in force on `target` (see hasStandIn).
 */
export function doNothingOn(target: object): Disposable | undefined {
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (_handler, { on }) => (answersLater(on) ? async () => noOutcome : () => noOutcome));
}

/**
 * A DisposableBox for where a state holds a world object that a test does not have: in an outcome's data, or in the
 * props of a `start` instance. It holds a stand-in named `name`, which has none of the members of `T` and counts how
 * often the engine disposed it, `box.deref().disposals`. It needs no target.
 */
export function standInBox<T>(name: string): DisposableBox<T & { readonly disposals: number }> {
  const standIn = {
    disposals: 0,
    [Symbol.dispose]() {
      standIn.disposals += 1;
    },
  };
  // The stand-in is no T: the cast lets the box stand where a T's box is expected, and nothing derefs it there.
  return DisposableBox.of(standIn as unknown as T & typeof standIn, { displayName: name });
}
