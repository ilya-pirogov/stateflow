import {
  addFlowTap,
  DisposableBox,
  defineFact,
  type FlowConfig,
  Items,
  isState,
  listStates,
  lock,
  noOutcome,
  replaceHandlers,
  type Signal,
  StateFlowError,
  type StateInstance,
  settled,
  stateVar,
  TransitionAborted,
} from "@state-flow/core";
// index.ts re-exports this module; the cycle is safe, as this module uses what it imports only inside its functions.
import { printStates, TestClock } from ".";
import { heldVariants } from "./coverage";
import { answersLater, type Factories, hasStandIn, onFirstDispatch } from "./dummies";
import { statesOf } from "./print";

/** The states a new object starts from, by state name, as FlowConfig.start takes them. */
type WalkStart = Record<string, StateInstance>;

/**
 * One thing that can happen to the object: a call of its public methods, or a fact the world states, which returns the
 * signal that states it, or null where it does not apply (a step that then does nothing). A fact is what holds in the
 * world, which the world may say again: told again, it must commit nothing, since a commit, of an equal instance too,
 * calls the variant's handlers again. A fact marked `stale` is one the object must not take at all, as the answer to a
 * request it gave up. How the walk tells and checks both is in walk's doc. A signal whose reducer commits each time it
 * is told (a tick, a progress, a removal that builds a new collection) is no fact: send it from a call. A reducer that
 * answers a repeated fact with equal props commits too, unless the flow itself counts an equal answer as no change
 * (FlowConfig.equalAnswers "value", which compares a nested state and a collection by identity only); the builder
 * passes the setting the flow ships with, since one added for the walk alone hides the commits its users get. A throw
 * from a call's own code counts as the object's. Only the walk moves the clock: an action whose world answers later
 * sets a timer on the flow's timers, which the builder got, and never waits on the clock itself (advance, idle, send),
 * or its step may be checked before it ended and fail "settles". A fact the definitions declare (defineFact) needs no
 * action: the walk tells it with its sample (see WalkSamples). An action named after a declared fact is that fact's
 * move instead, so a name in a path is one move: the walk makes no move of its own for the fact and needs no sample of
 * it.
 */
type WalkAction<T> = { call(object: T): unknown; stale?: never } | { fact(object: T): Signal | null; stale?: boolean };

/**
 * The payloads the walk tells and answers with, by name: one per fact that a variant of the definitions has a row
 * for, and one per outcome of a background handler that its own variant or another state has a row for; undefined
 * for one that carries nothing. A fact an action is named after needs none, nor does a timedOut, as the walk advances
 * the clock to it. The walk refuses to start while one is missing.
 */
export interface WalkSamples {
  readonly facts: Readonly<Record<string, object | undefined>>;
  readonly outcomes: Readonly<Record<string, object | undefined>>;
}

/** What the walk drives. */
export interface WalkSubject<T extends object> {
  /**
   * A new object, the target of its flow, whose flow takes `flow` as its config (applyFlow's last argument) as it is:
   * its start states and its timers, a TestClock. The first object gets no start states, so every state starts as
   * usual.
   */
  build(flow: FlowConfig & { timers: TestClock }): T;
  /** Every definition the flow holds, as listStates takes them: the walk takes its facts and background outcomes from
   * them. */
  definitions: Parameters<typeof listStates>[0];
  /** By name; a path names actions by them. */
  actions: Record<string, WalkAction<T>>;
  /** Needed once the definitions declare a fact or a background outcome the walk moves by. */
  samples?: WalkSamples;
  /** By name; each holds on a state when it returns true. */
  invariants: Record<string, (object: T) => boolean>;
  /** How far a step advances the clock, in ms, after each move it takes: the bound of a world that stays silent. */
  stepTime: number;
}

/** The first check that failed and the moves from the first state that make it fail. */
interface WalkFailure {
  check: string;
  path: string[];
}

/** An outcome the walk answers a background handler with, as listStates lists it: a timedOut with its deadline. */
type ListedOutcome = { name: string; timeoutMs?: number };

/** What the walk takes from a subject's definitions (see listedOf). */
interface Listed {
  /** The facts each variant has a row for, except those an action is named after, by its id "<state>.<variant>". */
  facts: Map<string, string[]>;
  /**
   * The outcomes the walk answers each background handler with, by its id: those its own variant or another state has
   * a row for, the rows the engine runs for it. One that has none is not here.
   */
  outcomes: Map<string, ListedOutcome[]>;
}

/** A background handler's call that the walk holds open on the node `path` until a move answers it. */
interface HeldCall {
  handler: string;
  path: string;
  outcomes: ListedOutcome[];
  /** The factories of the handler's outcomes, the `answer` the engine gives an implementation. */
  factories: Factories;
  signal: AbortSignal;
  settle: (answered: unknown) => void;
}

/** A move that answers the held call `answers`, "<handler id> at <node path>", with `outcome`. */
type Answer = { answers: string; outcome: ListedOutcome };

/** What a step can take: one of the subject's actions, a fact the walk tells, or an answer. */
type Move<T> = WalkAction<T> | Answer;

/**
 * A state reached, by the path that reaches it, with the moves from it by name. A step starts a new object, and no
 * background handler runs for the states an object starts from, so `start` and `since` say how a step reaches this
 * state again before it takes its next move:
 * - at rest, no call open: `start` is this state's own states and `since` is empty;
 * - while a background call is open: `start` is the states of the last state at rest on the path, and `since` the
 *   moves taken after it, this state's included, which leave the same calls open again.
 * `key` tells it apart from other states (see walk's order).
 */
interface Reached<T> {
  key: string;
  path: string[];
  start: WalkStart;
  since: Array<[string, Move<T>]>;
  moves: Array<[string, Move<T>]>;
}

/** The move that gives the first state, with no name: the builder's object, after nothing happened to it. */
const nothing: [string, { call(): void }] = ["", { call() {} }];

/**
 * `value` with each DisposableBox replaced by a DisposableBox of a stand-in for its value, at any depth of nested
 * states and Items; every state instance is built anew by its variant's factory. The engine disposes a boxed value
 * once for all flows and refuses a state that holds one it disposed (SF028), and another object started from the same
 * state may have dropped, and so disposed, a value this one still holds. The stand-in is a Proxy: a new object that
 * reads as the value does, its keys and array-ness included, and whose dispose does nothing. The box stays a
 * DisposableBox, as the prop's type and a state's parser may require, and the print writes it as it writes the value.
 */
function withInertBoxes(value: unknown): unknown {
  if (value instanceof DisposableBox) {
    const inert = new Proxy(value.deref() as object, {
      get: (target, key) => (key === Symbol.dispose ? () => {} : Reflect.get(target, key)),
    });
    return DisposableBox.of(inert as Disposable);
  }
  if (value instanceof Items) {
    let items = value;
    for (const [key, item] of value) {
      const fresh = withInertBoxes(item) as never;
      // A map takes with(key, item) and a keyed set with(item), throwing SF003 for the other form; Items has no
      // public way to tell the two apart.
      try {
        items = items.with(key, fresh);
      } catch {
        items = items.with(fresh);
      }
    }
    return items;
  }
  if (isState(value)) {
    return stateVar(value)(Object.fromEntries(Object.entries(value).map(([key, prop]) => [key, withInertBoxes(prop)])));
  }
  return value;
}

/**
 * `states`, by state name, each with every DisposableBox at any depth replaced by a DisposableBox of a new stand-in for
 * its value (see withInertBoxes), so that a new object can start from states another object holds or held: whatever
 * either object drops, the engine disposes only the stand-in, whose dispose does nothing.
 */
export function inertStates(states: WalkStart): WalkStart {
  // A cast: withInertBoxes gives a state instance for a state instance.
  return Object.fromEntries(
    Object.entries(states).map(([name, instance]) => [name, withInertBoxes(instance)]),
  ) as WalkStart;
}

/**
 * A sample's payload as a step tells or answers it: each DisposableBox in it, at any depth of its arrays and plain
 * objects, holds a new stand-in for its value (see withInertBoxes). Every step gives the one sample, a reducer may take
 * a box from anywhere in a payload into a state, and the engine disposes the boxes a state drops.
 */
function inertPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(inertPayload);
  }
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inertPayload(item)]));
  }
  return withInertBoxes(value);
}

/** What the walk takes from the subject's definitions (see listStates and Listed). */
function listedOf<T extends object>({ definitions, actions }: WalkSubject<T>): Listed {
  const variants = listStates(definitions).flatMap((state) =>
    state.variants.map((variant) => ({ ...variant, state: state.name, id: `${state.name}.${variant.name}` })),
  );
  const outcomes = variants
    .flatMap((own) => {
      // The answering node is in its handler's variant, and no other node of its state takes the outcome.
      const others = variants.filter(({ state }) => state !== own.state);
      const rows = new Set([own, ...others].flatMap(({ outcomeRows }) => outcomeRows));
      return own.handlers
        .filter(({ on }) => on === "background")
        .map(({ id, outcomes }) => [id, outcomes.filter(({ name }) => rows.has(name))] as const);
    })
    .filter(([, answered]) => answered.length > 0);
  const facts = variants.map(({ id, facts }) => [id, facts.filter((fact) => !Object.hasOwn(actions, fact))] as const);
  return { facts: new Map(facts), outcomes: new Map(outcomes) };
}

/**
 * Checks that `samples` has a sample for each fact and each outcome of `listed`, a timedOut apart.
 * @throws Error naming each one it has none for
 */
function checkSamples(listed: Listed, samples: WalkSamples = { facts: {}, outcomes: {} }): void {
  const missing = [
    ...[...new Set([...listed.facts.values()].flat())]
      .filter((fact) => !(fact in samples.facts))
      .map((fact) => `the fact ${fact}`),
    ...[...listed.outcomes.values()]
      .flat()
      .filter(({ name, timeoutMs }) => timeoutMs === undefined && !(name in samples.outcomes))
      .map(({ name }) => `the outcome ${name}`),
  ];
  if (missing.length > 0) {
    throw new Error(`walk: the subject gives no sample for ${missing.join(", ")}`);
  }
}

/**
 * The facts the walk tells `object`: each one that a variant of its nodes has a row for, nested ones' included, once,
 * as a fact action with its sample's payload (see inertPayload), so told twice and checked as walk's doc says of a
 * fact. A factory made here gives the fact its name, by which its rows are found.
 */
function factMoves<T extends object>(
  object: T,
  listed: Listed,
  samples: WalkSamples | undefined,
): Array<[string, WalkAction<T>]> {
  const names = new Set(heldVariants(object).flatMap((id) => listed.facts.get(id) ?? []));
  return [...names].map((name) => [
    name,
    // A cast: a fact's payload is the sample as given, an object, or undefined for a fact that carries nothing.
    {
      fact: () =>
        defineFact<Record<string, unknown>>(name)(inertPayload(samples?.facts[name]) as Record<string, unknown>),
    },
  ]);
}

/** The moves that answer `call`, one per outcome, each named as the log names the answer, with its node:
 * "<handler id>:<outcome> at <node path>". */
function answerMoves(call: HeldCall): Array<[string, Answer]> {
  const answers = `${call.handler} at ${call.path}`;
  return call.outcomes.map((outcome) => [`${call.handler}:${outcome.name} at ${call.path}`, { answers, outcome }]);
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers): a background handler that `listed` has
 * outcomes for leaves its call open in `held`, under "<handler id> at <node path>", for a move to answer; every other
 * one does nothing, answering noOutcome, by a promise at the moments that answer by one. Returns what ends it; or
 * undefined, changing nothing, when a stand-in is in force on `target` already (see hasStandIn): the subject's dummies,
 * or this step's own stand-in, set when the build sent to the object.
 */
function holdOn(target: object, listed: Listed, held: Map<string, HeldCall>): Disposable | undefined {
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (handler, { on, path }) => {
    const outcomes = listed.outcomes.get(handler.id);
    if (outcomes === undefined) {
      return answersLater(on) ? async () => noOutcome : () => noOutcome;
    }
    return (_args, tools) => {
      // A cast: only a background handler has outcomes in `listed`, and the engine gives it both.
      const { answer, signal } = tools as { readonly answer: Factories; readonly signal: AbortSignal };
      return new Promise((settle) =>
        held.set(`${handler.id} at ${path}`, {
          handler: handler.id,
          path,
          outcomes,
          factories: answer,
          signal,
          settle,
        }),
      );
    };
  });
}

/**
 * Takes an answer move: answers its held call with its outcome, the outcome's sample as its data (see inertPayload);
 * a timedOut, which the engine answers on the work's own timer, by advancing `clock` from one timer to the next until
 * it has, each earlier timer of the object, another work's deadline included, running on the way.
 */
async function answerHeld(
  { answers, outcome }: Answer,
  held: Map<string, HeldCall>,
  clock: TestClock,
  samples: WalkSamples | undefined,
): Promise<void> {
  // A cast: a move names a call open where the move was taken, and the same moves from the same start leave the same
  // calls open.
  const call = held.get(answers) as HeldCall;
  held.delete(answers);
  if (outcome.timeoutMs === undefined) {
    call.settle(call.factories[outcome.name](inertPayload(samples?.outcomes[outcome.name])));
    return;
  }
  for (let due = clock.nextDue; !call.signal.aborted && due !== undefined; due = clock.nextDue) {
    await clock.advance(due - clock.now);
  }
}

/** An action under way in a step: its name, whether it ended, whether it threw nothing but a refusal, and, for a fact,
 * whether its last telling committed. */
interface Begun {
  name: string;
  ended: boolean;
  refusedOnly: boolean;
  lastTellingCommitted: boolean;
}

/**
 * Starts `action`, named `name`, on `object`: a fact's signal is sent under one lock, twice, or once when it is stale,
 * each send awaited to its end. Returns its record, which it keeps up to date; `commits` counts the nodes each
 * target's steps committed.
 */
function begin<T extends object>(
  object: T,
  [name, action]: [string, WalkAction<T>],
  commits: WeakMap<object, number>,
): Begun {
  const begun = { name, ended: false, refusedOnly: true, lastTellingCommitted: false };
  const signal = "fact" in action ? action.fact(object) : null;
  const act = async () => {
    if ("call" in action) {
      await action.call(object);
    } else if (signal !== null) {
      await using send = await lock(object);
      for (const _telling of action.stale ? [1] : [1, 2]) {
        const before = commits.get(object) ?? 0;
        await send(signal).done();
        begun.lastTellingCommitted = (commits.get(object) ?? 0) > before;
      }
    }
  };
  void act()
    .catch((error: unknown) => {
      begun.refusedOnly = error instanceof StateFlowError && error.code === "SF066";
    })
    .then(() => settled(object))
    .then(() => {
      begun.ended = true;
    });
  return begun;
}

/**
 * One step: a new object started from `start`, the moves `since` taken on it in order, the clock advanced after each,
 * and the checks walk's doc names. Returns the state reached or the failure.
 */
async function step<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  start: WalkStart,
  since: Array<[string, Move<T>]>,
  path: string[],
): Promise<Reached<T> | WalkFailure> {
  try {
    const clock = new TestClock();
    // The errors handlers gave, the world's answers: a mock's, a dummy's or an added handler's; a declared handler
    // that the walk stands in for gives none.
    const worlds = new WeakSet<Error>();
    // The targets a step of which ended in an Error of the engine's or a reducer's own: neither one a handler gave nor
    // a TransitionAborted, the timeout of a world that stayed silent. By target: the tap hears every flow of the page,
    // and the object's own dispatches while it is built.
    const failed = new WeakSet<object>();
    // How many nodes each target's steps have committed.
    const commits = new WeakMap<object, number>();
    const held = new Map<string, HeldCall>();
    using scope = new DisposableStack();
    scope.defer(
      addFlowTap({
        dispatched() {},
        handled(_target, _kind, _call, { error }) {
          if (error !== null) {
            worlds.add(error);
          }
        },
        ended(target, { result: { error }, changes }) {
          commits.set(target, (commits.get(target) ?? 0) + changes.length);
          if (error !== null && !(error instanceof TransitionAborted) && !worlds.has(error)) {
            failed.add(target);
          }
        },
      }),
    );
    // The walk stands in on the object and on each target its build sends to. It does not stand in page-wide: another
    // walk may run meanwhile, and its objects keep their own stand-ins.
    let object: T;
    {
      using building = new DisposableStack();
      onFirstDispatch(building, (target) => scope.use(holdOn(target, listed, held)));
      object = subject.build({ start: inertStates(start), timers: clock });
    }
    scope.use(holdOn(object, listed, held));
    const begun: Begun[] = [];
    for (const [name, move] of since) {
      if ("answers" in move) {
        await answerHeld(move, held, clock, subject.samples);
      } else {
        begun.push(begin(object, [name, move], commits));
      }
      await clock.advance(subject.stepTime);
    }
    // A call that ended unanswered, its node gone from the variant or its timedOut answered, has its signal aborted.
    const open = [...held.values()].filter(({ signal }) => !signal.aborted);
    if (open.length === 0 && !begun.every(({ ended }) => ended)) {
      return { check: "settles", path };
    }
    if (!begun.every(({ refusedOnly }) => refusedOnly)) {
      return { check: "throws only a refusal", path };
    }
    if (failed.has(object)) {
      return { check: "no engine Error", path };
    }
    if (begun.some(({ lastTellingCommitted }) => lastTellingCommitted)) {
      return { check: "a repeated or stale fact changes nothing", path };
    }
    for (const [name, holds] of Object.entries(subject.invariants)) {
      if (!holds(object)) {
        return { check: name, path };
      }
    }
    const waits = open.length > 0;
    const running = begun.filter(({ ended }) => !ended).map(({ name }) => name);
    return {
      // At rest no call is open and every action ended (see "settles"), so the print alone tells the state apart.
      key: JSON.stringify([
        printStates(object),
        open.map(({ handler, path: node }) => `${handler} at ${node}`),
        running,
      ]),
      path,
      start: waits ? start : statesOf(object),
      since: waits ? since : [],
      moves: [
        ...Object.entries(subject.actions),
        ...factMoves(object, listed, subject.samples),
        ...open.flatMap(answerMoves),
      ],
    };
  } catch {
    return { check: "nothing throws outside the action", path };
  }
}

/** The step that takes the move `name` from `from` (see Reached). */
function stepFrom<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  from: Reached<T>,
  move: [string, Move<T>],
): Promise<Reached<T> | WalkFailure> {
  return step(subject, listed, from.start, [...from.since, move], [...from.path, move[0]]);
}

/** The generator mulberry32: each call returns the next draw, an unsigned 32-bit integer. */
function mulberry32(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/**
 * Walks `subject` with every declared handler of its objects standing in (see replaceHandlers): breadth first to
 * `options.depth` moves, then `options.runs` random runs of `options.runLength` moves each from the first state; it
 * stops at the first failure. Before the first step it reads the subject's definitions (see listStates) and throws an
 * Error naming each fact and each background outcome it moves by that `subject.samples` has no sample for. It asks
 * for them even when the build gives the object dummies, which answer no call with them: it reads the definitions
 * before it builds an object.
 *
 * The moves from a state, in this order: the subject's actions; each fact that a variant of its states has a row for,
 * nested states' included, once, in the order of the nodes and of their rows, named by the fact's name and told with
 * its sample as a fact action is told, except a fact an action is named after; and, while a background handler's call
 * is open, each outcome of it that its own variant or another state has a row for, named
 * "<handler id>:<outcome> at <node path>". Every other declared handler stands in by doing nothing (noOutcome): one
 * inside a step, a transition's, whose transition so ends a turn after its send, and a background one whose outcomes
 * no row takes. An object whose build gives it dummies (see dummies) keeps them, so its handlers answer as the subject
 * scripts them, its background ones included; a handler an adder registered runs as it would. The stand-ins are those
 * of the object and of the targets its build sends to: another target the object sends to keeps its handlers.
 *
 * A step builds a new object from the states it starts from, on a TestClock of its own at time 0, each DisposableBox of
 * them holding a stand-in of its value (see withInertBoxes), and takes its moves in order, moving the clock
 * `subject.stepTime` ms (TestClock.advance) after each. An action is started and runs on: a fact's signal, computed
 * when the action starts, is sent under one lock, twice, or once when it is stale, each send awaited to its end. An
 * answer gives the call the outcome, with the sample as its data (each DisposableBox in the sample, at any depth of
 * its arrays and plain objects, holding a stand-in, as the engine disposes what a state drops); a timedOut is the
 * engine's to answer on the work's timer, so its move advances the clock from one timer to the next until it has,
 * running each earlier timer of the object on the way, another work's deadline included. A new object runs no
 * background handler for the states it starts from, so the step from a state where a call is open starts from the
 * last state at rest on its path and takes the moves made since then again, the same moves leaving the same calls
 * open. Then it checks, in this order, naming the first that fails:
 * - "settles": every action ended and `settled()` resolved, unless a call the walk answers is open: an action may
 *   wait for that answer, a `done()` for the fold of the work its send started. While one is open no action is
 *   checked, one that hangs for a reason of its own included: it fails at the first state at rest after it, on the
 *   path that answered the call, or, beyond the depth, not at all. A declared transition's stand-in answers at once,
 *   so the transition ends a turn after its send; only a work that does not answer, a call the dummies leave open, a
 *   mock's or an added handler's, keeps one pending: it fails here, or, when its timeout falls within `stepTime`,
 *   ends at it (SF035) as a world's failure;
 * - "throws only a refusal": no action threw anything but expect()'s refusal, a StateFlowError of code SF066;
 * - "no engine Error": no step of the object, a muted one and one made while it was built included, ended in an Error
 *   of the engine's or a reducer's own. Only a dummy, a mock or an added handler gives an Error, and that Error is the
 *   world's answer, and a TransitionAborted is the timeout of a world that stayed silent: an object handles both. An
 *   Error that merges a handler's with a reducer's counts, and so do two handlers' Errors merged in one step;
 * - "a repeated or stale fact changes nothing": the last telling of each fact, its second or a stale fact's only one,
 *   committed nothing: no step of the object that ended between that send and the end its `done()` awaits, a
 *   transition's end included, lists a change (FlowTapStep.changes);
 * - each invariant, by its name, in the order of their keys, after the checks above.
 * A throw outside the actions, from the builder, a fact's function, a timer's callback, an invariant or the print,
 * fails the step where it happens as "nothing throws outside the action".
 *
 * The report: `seed` as the generator took it; `states` counts the states seen, told apart as the order below says;
 * `steps` the steps taken (the first state's, those of facts that did not apply, and one that failed, included);
 * `depth` the longest path of a step; `fixedPoint` whether breadth first reached every state there is before its
 * bound; `failure` the first failure, null when none: breadth first, its path is a shortest one; in a random run, the
 * path the run took. `walkPath(subject, failure.path)` runs that path alone and fails alike.
 *
 * Limits. Time and timers do not carry from a step to the next: a timer still pending when a step ends is gone. The
 * walk forks states, not the world: a boxed value is one value for every object started from a state that holds it,
 * so an action that changes such a value itself, outside a handler, changes it for all of them, and its path may not
 * fail alone; and the engine never disposes a value a step started with, only one the step itself boxed. A stand-in
 * is made per DisposableBox, so a value the states hold both in one and elsewhere is one number in the print of the
 * step that boxed it and two in every later step's, and `states` counts both prints. A running action is told by its
 * name alone, so two states whose running actions share their names count as one, though they may go on differently;
 * and while a call is open the "settles" check waits for the next state at rest (see "settles" above).
 *
 * The order, for an implementation that must take the same steps given the same subject and seed. States at rest are
 * told apart by their canonical print (docs/canonical-print.md); a state where a call is open, by its print, the calls
 * open ("<handler id> at <node path>", in the order they opened) and the names of the actions still running, in the
 * order they started, as what its object does next depends on them too. Actions and invariants go in the order of
 * their record's keys, as ECMAScript's Object.keys gives them: names that are array indices (canonical decimal
 * integers below 2^32 - 1) first, ascending, then the others in the order they were written. The first state is the
 * builder's object after nothing happened. Breadth first: states are expanded in the order they were first reached,
 * each by taking every move from it in order; a state not seen before is queued; a state `depth` moves from the first
 * is not expanded. It is a fixed point when no queued state is `depth` moves from the first. Random: the generator
 * is mulberry32, seeded once per walk with ToUint32(seed) (truncated toward zero, then modulo 2^32); each draw, in
 * 32-bit wrapping arithmetic, is `s = s + 0x6d2b79f5; t = imul(s ^ (s >>> 15), s | 1);
 * t = (t + imul(t ^ (t >>> 7), t | 61)) ^ t; draw = (t ^ (t >>> 14)) >>> 0`, so seed 1 draws 2693262067, 11749833,
 * 2265367787 first. Run 0 draws first, then run 1, and so on. Each run starts at the first
 * state; each of its `runLength` turns takes move number `draw mod n` of the n moves from where the run stands and
 * moves to the state it reaches. A state with no moves ends the run there, drawing nothing.
 */
export async function walk<T extends object>(
  subject: WalkSubject<T>,
  options: { depth: number; runs: number; runLength: number; seed: number },
) {
  const listed = listedOf(subject);
  checkSamples(listed, subject.samples);
  const seed = options.seed >>> 0; // ToUint32
  const report = {
    seed,
    states: 0,
    steps: 0,
    depth: 0,
    fixedPoint: false,
    failure: null as WalkFailure | null,
  };
  const seen = new Set<string>();
  // One step's result, counted; returns the state reached and whether it is new, or null on a failure.
  const count = (result: Reached<T> | WalkFailure) => {
    report.steps += 1;
    report.depth = Math.max(report.depth, result.path.length);
    if ("check" in result) {
      report.failure = result;
      return null;
    }
    const isNew = !seen.has(result.key);
    seen.add(result.key);
    report.states = seen.size;
    return { reached: result, isNew };
  };
  const first = count(await step(subject, listed, {}, [nothing], []));
  if (first === null) {
    return report;
  }
  const queue = [first.reached];
  // A for-of over an array also visits the elements pushed while it runs: the queue grows as it is expanded.
  for (const from of queue) {
    for (const move of from.path.length < options.depth ? from.moves : []) {
      const taken = count(await stepFrom(subject, listed, from, move));
      if (taken === null) {
        return report;
      }
      if (taken.isNew) {
        queue.push(taken.reached);
      }
    }
  }
  // Breadth first queues states in the order of their paths' lengths, so the last one queued is the farthest; the
  // queue holds the first state at least.
  report.fixedPoint = (queue.at(-1) as Reached<T>).path.length < options.depth;
  const draw = mulberry32(seed);
  for (let run = 0; run < options.runs; run++) {
    let at = first.reached;
    for (let turn = 0; turn < options.runLength && at.moves.length > 0; turn++) {
      // The index is below the length.
      const move = at.moves[draw() % at.moves.length] as [string, Move<T>];
      const taken = count(await stepFrom(subject, listed, at, move));
      if (taken === null) {
        return report;
      }
      at = taken.reached;
    }
  }
  return report;
}

/**
 * Runs `path`, names of moves (see walk), alone from the first state, each step as the walk takes it; returns the
 * first failure, or null.
 * @throws Error as walk does when a sample is missing
 */
export async function walkPath<T extends object>(
  subject: WalkSubject<T>,
  path: readonly string[],
): Promise<WalkFailure | null> {
  const listed = listedOf(subject);
  checkSamples(listed, subject.samples);
  let result = await step(subject, listed, {}, [nothing], []);
  for (const name of path) {
    if ("check" in result) {
      return result;
    }
    // A path names a move from each state it passes.
    const move = result.moves.find(([named]) => named === name) as [string, Move<T>];
    result = await stepFrom(subject, listed, result, move);
  }
  return "check" in result ? result : null;
}
