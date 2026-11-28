import {
  type Answers,
  addFlowTap,
  addGlobalLogHandler,
  DisposableBox,
  type HandlerRef,
  type Implementation,
  listen,
  replaceHandlers,
  type StateFlowLogEntry,
} from "@state-flow/core";

/** The declaration of the declared handler `R`. */
type SpecOf<R> = R extends HandlerRef<string, infer S> ? S : never;
/** The arguments an implementation of `R` gets. */
type ArgsOf<R extends HandlerRef> = Parameters<Implementation<R>>[0];
/** Any outcome an implementation of `R` answers. */
type AnswerOf<R extends HandlerRef> = Awaited<ReturnType<Implementation<R>>>;
/** Whether `R` is a transition or a background handler: one that answers by a promise, so its call can stay open. */
type AnswersLater<R> = SpecOf<R> extends { readonly on: "transition" | "background" } ? true : false;
/** What `listen` takes for an event whose payload is `P`: `state.events.<name>`. An instantiation expression,
 * `listen<P>`, names that one signature of the generic function. */
type EventRef<P> = Parameters<typeof listen<P>>[1];
/** The answer factories of a handler, as the engine passes them to an implementation, untyped. */
type Factories = Readonly<Record<string, (data?: unknown) => unknown>>;
/** A script as the dummies keep it, whatever the declaration it was typed by. */
type Script = (args: object, answer: Factories) => unknown;

// A type-only symbol: no value has it, so a NoAnswer exists only through the cast below, and a script cannot make one
// by accident.
declare const NO_ANSWER: unique symbol;
/** What a script returns to leave this call of a transition or a background handler unanswered. */
type NoAnswer = { readonly [NO_ANSWER]: true };
const noAnswer = Object.freeze({}) as NoAnswer;

/** One call of a transition or a background handler that has not been answered; `resolve` answers it now. */
interface OpenCall<R extends HandlerRef> {
  readonly args: ArgsOf<R>;
  resolve(pick: (answer: Answers<R>) => AnswerOf<R>): void;
}

/**
 * The dummies of one target: one for every handler its flow declares, registered or not, which records each call and
 * answers as the test scripts it. So a product with no real handler yet runs on them, and a product with real handlers
 * runs none of them. Make them before the target's first send, which checks that every declared handler is set.
 * Unscripted, a handler that runs inside its step answers its first declared outcome with no data: when that outcome
 * declares data, its result names it, but no row folds it, as no row folds an outcome without data. A transition or a
 * background handler leaves its call open until the test resolves it (`pending`). A script that throws is a handler
 * that threw. The engine checks an answer as it checks an implementation's.
 */
interface Dummies extends Disposable {
  /**
   * From now on `handler` answers what `script` picks with its outcome factories, or, for a transition or a background
   * handler, `never`; such an answer may come `afterMs` later on the flow's timers (FlowConfig.timers).
   */
  answer<R extends HandlerRef>(
    handler: R,
    script: (args: ArgsOf<R>, answer: Answers<R>) => AnswerOf<R> | (AnswersLater<R> extends true ? NoAnswer : never),
    ...options: AnswersLater<R> extends true ? [options?: { readonly afterMs?: number }] : []
  ): void;
  /** What a script returns to leave a call of a transition or a background handler open. */
  readonly never: NoAnswer;
  /** A copy, as of now, of the calls of `handler` that are open, oldest first. A call stays listed after its transition
   * ended without it (a timeout, an abort); resolving it then changes nothing, since the engine drops a late answer. */
  pending<R extends HandlerRef>(handler: R): readonly OpenCall<R>[];
  /** A copy, as of now, of the arguments of every call of `handler`, oldest first. */
  calls<R extends HandlerRef>(handler: R): readonly ArgsOf<R>[];
  /** Listens to `event` on the target from now on: the list it returns fills with each payload as it is delivered, on
   * a later turn of the flow's timers (see listen). */
  hear<P>(event: EventRef<P>): readonly P[];
  /** Fills with every log entry written while the dummies are in force, oldest first, of every flow of the page: an
   * entry names its flow (`flowName`), not its target. An entry arrives once its step finished, a turn later. */
  readonly log: readonly StateFlowLogEntry[];
}

/**
 * Stands a dummy in for every handler the flow of `target` declares (see replaceHandlers) until the dummies are
 * disposed; then the target's next send checks again that every declared handler is set.
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function dummies(target: object): Dummies {
  // By the handler's id. Each map holds the calls of handlers of every declaration, so it is untyped, and what the
  // members below hand out is cast to the types of the handler asked for.
  const scripts = new Map<string, { script: Script; afterMs?: number }>();
  const called = new Map<string, object[]>();
  // Each open call, oldest first, with its handler's id; resolving a call deletes it, which a second resolve repeats.
  const open = new Map<OpenCall<HandlerRef>, string>();
  const log: StateFlowLogEntry[] = [];
  const scope = new DisposableStack();
  scope.use(
    replaceHandlers(target, (handler, on, timers) => (args, tools) => {
      const { answer } = tools as { readonly answer: Factories };
      listOf(called, handler.id).push(args);
      const later = answersLater(on);
      const unscripted: Script = later ? () => noAnswer : (_args, factories) => firstOutcome(factories);
      const { script, afterMs } = scripts.get(handler.id) ?? { script: unscripted };
      const answered = script(args, answer);
      if (!later) {
        return answered;
      }
      if (answered === noAnswer) {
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
      }
      return afterMs === undefined
        ? Promise.resolve(answered)
        : new Promise((settle) => timers.setTimeout(() => settle(answered), afterMs));
    }),
  );
  scope.defer(addGlobalLogHandler((entry) => log.push(entry)));
  return {
    answer(handler, script, ...[options]) {
      scripts.set(handler.id, { script: script as unknown as Script, afterMs: options?.afterMs });
    },
    never: noAnswer,
    pending: <R extends HandlerRef>(handler: R) =>
      [...open].filter(([, id]) => id === handler.id).map(([call]) => call) as unknown as OpenCall<R>[],
    calls: <R extends HandlerRef>(handler: R) => [...listOf(called, handler.id)] as ArgsOf<R>[],
    hear<P>(event: EventRef<P>) {
      const heard: P[] = [];
      scope.use(listen(target, event, (payload) => heard.push(payload)));
      return heard;
    },
    log,
    [Symbol.dispose]: () => scope.dispose(),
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

/** What a handler that runs inside its step answers when nothing scripts it: its first declared outcome, with no
 * data, since a declaration carries an outcome's data in its type only. */
export function firstOutcome(answer: Factories): unknown {
  return (Object.values(answer)[0] as Factories[string])();
}

/**
 * Until `scope` ends, calls `use` once for each target that a dispatch is sent to, before the dispatch checks that the
 * target's declared handlers are set (see addFlowTap), and keeps what it returns in `scope`: so the targets a build
 * makes and sends to stand in from their first send.
 */
export function onFirstDispatch(scope: DisposableStack, use: (target: object) => Disposable): void {
  const seen = new Set<object>();
  const dispatched = (target: object) => {
    if (!seen.has(target)) {
      seen.add(target);
      scope.use(use(target));
    }
  };
  scope.defer(addFlowTap({ dispatched, handled() {}, ended() {} }));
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
