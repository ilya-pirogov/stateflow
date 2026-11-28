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

/** One call of a transition or a background handler that has not been answered. */
interface OpenCall<R extends HandlerRef> {
  readonly args: ArgsOf<R>;
  /** Answers the call now. A background handler's answer folds as a step of its own, after this returns: await
   * `done()` of the send that started the handler to see it. */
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
  /** A copy, as of now, of the calls of `handler` that are open, oldest first. A call stays listed until it is
   * resolved, also after its transition or its background run ended (a timeout, an abort, leaving the variant);
   * resolving it then changes nothing, since the engine drops a late answer. An accepted abort waits for the aborted work, no longer than what is
   * left of its timeout: resolving the work's open call ends that wait, and the engine drops the answer. */
  pending<R extends HandlerRef>(handler: R): readonly OpenCall<R>[];
  /** A copy, as of now, of the arguments of every call of `handler`, oldest first. */
  calls<R extends HandlerRef>(handler: R): readonly ArgsOf<R>[];
}

/**
 * Stands a dummy in for every handler the flow of `target` declares (see replaceHandlers) until the dummies are
 * disposed; then the target's next send checks again that every declared handler is set. A later `dummies()` or
 * `replaceHandlers` on the target replaces these: their scripts and their dispose then do nothing.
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
    called.set(handler.id, [...(called.get(handler.id) ?? []), args]);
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
    calls: <R extends HandlerRef>(handler: R) => (called.get(handler.id) ?? []) as ArgsOf<R>[],
    [Symbol.dispose]: () => standIns[Symbol.dispose](),
  };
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
  return listHandlers(target).some((entry) => entry.set === "stand-in");
}

/** A stand-in that does nothing for a handler declared at the moment `on`: it answers noOutcome, by a promise at the
 * moments that answer by one. */
export function nothingFor(on: string): () => unknown {
  return answersLater(on) ? async () => noOutcome : () => noOutcome;
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers) by one that does nothing (see nothingFor).
 * Returns what ends it; or undefined, changing nothing, when a stand-in is already in force on `target` (see
 * hasStandIn).
 */
export function doNothingOn(target: object): Disposable | undefined {
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (_handler, { on }) => nothingFor(on));
}

/**
 * A background handler's call that the walk or replay holds open, to answer it from its own moves or record: its answer
 * factories, its AbortSignal, which tells when the engine ended it, and `settle`, which answers it. An OpenCall
 * is the dummies' view of a call for a test, which answers it through `resolve`.
 */
export interface HeldCall {
  readonly answer: Factories;
  readonly signal: AbortSignal;
  readonly settle: (answered: unknown) => void;
}

// The handlersOff scopes that are open, and the stand-ins they set: every target sent to while one is open keeps its
// stand-in until the last of them ends. A set, not a count, so that ending a scope twice takes nothing away from
// another scope.
const openScopes = new Set<Disposable>();
let standIns: DisposableStack | undefined;

/**
 * Turns off the handlers. Until the scope ends, each target sent to stands in for every declared handler from its first
 * send on (see replaceHandlers): each answers noOutcome, so no implementation runs and a handler needs none. A target
 * that already has a stand-in, a test's dummies, keeps it; dummies made after a target's first send in the scope
 * replace its stand-in, and leave none once disposed. While several scopes are open, the stand-ins stay until the last
 * of them ends, in whatever order they end. Ending a scope twice changes nothing. Open it with `using`: a scope a
 * failed test left open keeps the stand-ins for the tests after it. A declared transition ends a turn after its send,
 * once its work's stand-in answered, not inside it.
 */
export function handlersOff(): Disposable {
  const scope: Disposable = {
    [Symbol.dispose]: () => {
      openScopes.delete(scope);
      if (openScopes.size === 0) {
        standIns?.dispose();
      }
    },
  };
  if (openScopes.size === 0) {
    const opened = new DisposableStack();
    onFirstDispatch(opened, (target) => opened.use(doNothingOn(target)));
    standIns = opened;
  }
  openScopes.add(scope);
  return scope;
}

/**
 * A DisposableBox for where a state holds a world object that a test does not have: in an outcome's data, or in the
 * props of a state a flow starts from (FlowConfig.start). It holds a stand-in named `name`, which has none of the
 * members of `T` and counts how often the engine disposed it, `box.deref().disposals`. It needs no target.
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
