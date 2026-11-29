/** The words world, stand-in, telling, held call and at rest are defined at the top of index.ts. */
import {
  addFlowTap,
  DisposableBox,
  defineFact,
  Items,
  isState,
  listStates,
  lock,
  replaceHandlers,
  type Signal,
  StateFlowError,
  type StateInstance,
  settled,
  stateVar,
  TransitionAborted,
} from "@state-flow/core";
import { advanceUntil, type Build, TestClock } from "./clock";
import { heldVariants } from "./coverage";
import { printStates, statesOf } from "./print";
import { type Factories, type HeldCall, hasStandIn, nothingFor, onFirstDispatch } from "./stand-ins";

/** The states a new object starts from, by state name, as FlowConfig.start takes them. */
type WalkStart = Record<string, StateInstance>;

/**
 * One thing that can happen to the object: a call of its public methods, or a fact the world states, which returns the
 * signal that states it, or null where it does not apply (a step that then does nothing). A fact marked `stale` is one
 * the object must not take at all, as the answer to a request it gave up.
 */
type WalkAction<T> = { call(object: T): unknown; stale?: never } | { fact(object: T): Signal | null; stale?: boolean };

/**
 * The payloads the walk tells and answers with, by name: one per fact that a variant of the definitions has a row
 * for, and one per outcome of a background handler that its own variant or another state has a row for; undefined
 * for one that carries nothing. A fact an action is named after needs none, nor does a timedOut, as the walk advances
 * the clock to it. The walk refuses to start while one is missing. A fact the definitions declare (defineFact) needs no
 * action: the walk tells it with its sample.
 */
export interface WalkSamples {
  readonly facts: Readonly<Record<string, object | undefined>>;
  readonly outcomes: Readonly<Record<string, object | undefined>>;
}

/** What the walk drives. */
export interface WalkSubject<T extends object> {
  /** A new object on the flow config given (see Build). The first object gets no start states, so every state starts
   * as usual. */
  build: Build<T>;
  /** Every definition the flow holds, as listStates takes them: the walk takes its facts and background outcomes from
   * them. */
  definitions: Parameters<typeof listStates>[0];
  /**
   * By name; a path names actions by them. A fact is what holds in the world, which the world may say again: told
   * again, it must commit nothing, since a commit, of an equal instance too, calls the variant's handlers again. A
   * signal whose row commits each time it is told (a tick, a progress, a removal that builds a new collection) is no
   * fact: send it from a call. A row that answers a repeated fact with equal props commits too, unless the flow counts
   * an equal answer as no change (FlowConfig.equalAnswers "value"); the builder passes the setting the flow ships with,
   * since one added for the walk alone hides the commits its users get. A throw from a call's own code counts as the
   * object's. An action whose world answers later sets a timer on the flow's timers and never moves the clock itself,
   * or its step may be checked before it ended. An action named after a declared fact is that fact's move: the walk
   * makes no move of its own for the fact and needs no sample of it.
   */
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

/** A background handler's call that the walk holds open on the node `path` until a move answers it with one of
 * `outcomes`. */
interface WalkCall extends HeldCall {
  handler: string;
  path: string;
  outcomes: ListedOutcome[];
}

/** A move that answers the held call `answers`, "<handler id> at <node path>", with `outcome`. */
type Answer = { answers: string; outcome: ListedOutcome };

/** What a step can take: one of the subject's actions, a fact the walk tells, or an answer. */
type Move<T> = WalkAction<T> | Answer;

/**
 * A state reached, by the path that reaches it, with the moves from it by name. `key` tells it apart from other states
 * (see judge).
 *
 * A background call the walk holds open (see holdOn) cannot be copied to a new object, so it is replayed: a step starts
 * a new object, and no background handler runs for the states an object starts from, so `restStates` and
 * `replayMoves` say how a step reaches this state again before it takes its next move:
 * - at rest, no call open: `restStates` is this state's own states and `replayMoves` is empty;
 * - while a background call is open: `restStates` is the states of the last state at rest on the path, and
 *   `replayMoves` the moves taken after it, this state's included, which leave the same calls open again.
 */
interface Reached<T> {
  key: string;
  path: string[];
  restStates: WalkStart;
  replayMoves: Array<[string, Move<T>]>;
  moves: Array<[string, Move<T>]>;
}

/** The move that gives the first state, with no name: the builder's object, after nothing happened to it. */
const nothing: [string, { call(): void }] = ["", { call() {} }];

/**
 * `value` with each DisposableBox replaced by a DisposableBox of a stand-in for its value, at any depth of nested
 * states and Items; every state instance is built anew by its variant's factory. The engine disposes a boxed value
 * once for all flows and refuses a state that holds one it disposed (SF028), and another object started from the same
 * state may have dropped, and so disposed, a value this one still holds. The stand-in is a Proxy: a new object that
 * reads as the value does, its keys and array-ness included, and whose dispose does nothing. A method it hands out is
 * bound to the value, so one that reads a private field of its class runs, and is the same function at every read, so
 * a listener added with one read is removed with another. The box stays a DisposableBox, as the
 * prop's type and a state's parser may require, and the print writes it as it writes the value.
 */
function withInertBoxes(value: unknown): unknown {
  if (value instanceof DisposableBox) {
    // Each method's bound copy, made at its first read and handed out at every read after.
    const bound = new Map<unknown, unknown>();
    const inert = new Proxy(value.deref() as object, {
      get: (target, key) => {
        if (key === Symbol.dispose) {
          return () => {};
        }
        const member: unknown = Reflect.get(target, key);
        if (typeof member !== "function") {
          return member;
        }
        const copy = bound.get(member) ?? member.bind(target);
        bound.set(member, copy);
        return copy;
      },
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
 * objects, holds a new stand-in for its value (see withInertBoxes). Every step gives the one sample, a row may take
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
 * as a fact action with its sample's payload (see inertPayload), so told twice (see begin) and checked as judge
 * checks a fact. A factory made here gives the fact its name, by which its rows are found.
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
function answerMoves(call: WalkCall): Array<[string, Answer]> {
  const answers = `${call.handler} at ${call.path}`;
  return call.outcomes.map((outcome) => [`${call.handler}:${outcome.name} at ${call.path}`, { answers, outcome }]);
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers): a background handler that `listed` has
 * outcomes for leaves its call open in `held`, under "<handler id> at <node path>", for a move to answer; every other
 * one does nothing (see nothingFor). Returns what ends it; or undefined, changing nothing, when a stand-in is in force
 * on `target` already (see hasStandIn): the subject's dummies, or this step's own stand-in, set when the build sent to
 * the object.
 */
function holdOn(target: object, listed: Listed, held: Map<string, WalkCall>): Disposable | undefined {
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (handler, { on, path }) => {
    const outcomes = listed.outcomes.get(handler.id);
    if (outcomes === undefined) {
      return nothingFor(on);
    }
    return (_args, tools) => {
      // A cast: only a background handler has outcomes in `listed`, and the engine gives it both.
      const { answer, signal } = tools as { readonly answer: Factories; readonly signal: AbortSignal };
      return new Promise((settle) =>
        held.set(`${handler.id} at ${path}`, { handler: handler.id, path, outcomes, answer, signal, settle }),
      );
    };
  });
}

/**
 * Takes an answer move: answers its held call with its outcome, the outcome's sample as its data (see inertPayload);
 * a timedOut, which the engine answers on the background handler's own timer, by advancing `clock` from one timer to
 * the next until it has, each earlier timer of the object, another handler's deadline included, running on the way.
 */
async function answerHeld(
  { answers, outcome }: Answer,
  held: Map<string, WalkCall>,
  clock: TestClock,
  samples: WalkSamples | undefined,
): Promise<void> {
  // A cast: a move names a call open where the move was taken, and the same moves from the same start leave the same
  // calls open.
  const call = held.get(answers) as WalkCall;
  held.delete(answers);
  if (outcome.timeoutMs === undefined) {
    call.settle(call.answer[outcome.name](inertPayload(samples?.outcomes[outcome.name])));
    return;
  }
  await advanceUntil(clock, () => call.signal.aborted);
}

/** An action under way in a step: its name, whether it ended, whether it threw nothing except a refusal, and, for a
 * fact, whether its last telling committed. */
interface Begun {
  name: string;
  ended: boolean;
  threwOnlyRefusals: boolean;
  lastTellingCommitted: boolean;
}

/**
 * Starts `action`, named `name`, on `object`: a fact's signal, computed now, is sent under one lock, twice, or once
 * when it is stale, each send awaited to its end. Returns its record, which it keeps up to date; `commits` counts the
 * nodes each target's steps committed.
 */
function begin<T extends object>(
  object: T,
  [name, action]: [string, WalkAction<T>],
  commits: WeakMap<object, number>,
): Begun {
  const begun = { name, ended: false, threwOnlyRefusals: true, lastTellingCommitted: false };
  let act: () => Promise<unknown>;
  if ("call" in action) {
    act = async () => action.call(object);
  } else {
    const signal = action.fact(object);
    act = async () => {
      if (signal === null) {
        return;
      }
      await using send = await lock(object);
      const tellings = action.stale ? 1 : 2;
      for (let telling = 1; telling <= tellings; telling++) {
        const before = commits.get(object) ?? 0;
        await send(signal).done();
        begun.lastTellingCommitted = (commits.get(object) ?? 0) > before;
      }
    };
  }
  void act()
    .catch((error: unknown) => {
      begun.threwOnlyRefusals = error instanceof StateFlowError && error.code === "SF066";
    })
    .then(() => settled(object))
    .then(() => {
      begun.ended = true;
    });
  return begun;
}

/** What a step saw once it took its moves (see run). */
interface Observed<T> {
  object: T;
  begun: Begun[];
  /** The calls still open: one that ended unanswered, its node gone from the variant or its timedOut answered, has its
   * signal aborted. */
  open: WalkCall[];
  /** Whether a step of the object ended in an Error of the engine's or a row's own (see judge's "no engine Error"). */
  failed: boolean;
}

/**
 * Runs a step: a new object started from `restStates`, each DisposableBox in them holding a stand-in of its value
 * (see inertStates), on a TestClock of its own, the moves `replayMoves` taken on it in order, the clock advanced
 * `subject.stepTime` ms after each. What it sets up to stand in and to listen stays in `scope` until the step is
 * judged: an invariant runs the object's own code, which may send, and the object's handlers must still be stood in
 * for then.
 */
async function run<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  restStates: WalkStart,
  replayMoves: Array<[string, Move<T>]>,
  scope: DisposableStack,
): Promise<Observed<T>> {
  const clock = new TestClock();
  // The errors handlers gave, the world's answers: a dummy's; a handler that the walk stands in for gives none.
  const worldErrors = new WeakSet<Error>();
  // The targets a step of which ended in an Error of the engine's or a row's own: neither one a handler gave nor a
  // TransitionAborted, the timeout of a world that stayed silent. By target: the tap hears every flow of the page, and
  // the object's own dispatches while it is built.
  const failed = new WeakSet<object>();
  // How many nodes each target's steps have committed.
  const commits = new WeakMap<object, number>();
  const held = new Map<string, WalkCall>();
  scope.defer(
    addFlowTap({
      dispatched() {},
      handled(_target, _kind, _call, { error }) {
        if (error !== null) {
          worldErrors.add(error);
        }
      },
      ended(target, { result: { error }, changes }) {
        commits.set(target, (commits.get(target) ?? 0) + changes.length);
        if (error !== null && !(error instanceof TransitionAborted) && !worldErrors.has(error)) {
          failed.add(target);
        }
      },
    }),
  );
  // The walk stands in on the object and on each target its build sends to. It does not stand in page-wide: another
  // walk may run meanwhile, and its objects keep their own stand-ins.
  let object: T;
  // A block, so the tap that stands in on the targets the build sends to ends before the object's own stand-in is set.
  {
    using building = new DisposableStack();
    onFirstDispatch(building, (target) => scope.use(holdOn(target, listed, held)));
    object = subject.build({ start: inertStates(restStates), timers: clock });
  }
  scope.use(holdOn(object, listed, held));
  const begun: Begun[] = [];
  for (const [name, move] of replayMoves) {
    if ("answers" in move) {
      await answerHeld(move, held, clock, subject.samples);
    } else {
      begun.push(begin(object, [name, move], commits));
    }
    await clock.advance(subject.stepTime);
  }
  const open = [...held.values()].filter(({ signal }) => !signal.aborted);
  return { object, begun, open, failed: failed.has(object) };
}

/**
 * Judges what a step that reached `path` saw: the state reached, or the first check that failed, the checks in the
 * order below, each by its name. A throw anywhere in the step fails the check "nothing throws outside the action"
 * (see step).
 */
function judge<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  { object, begun, open, failed }: Observed<T>,
  restStates: WalkStart,
  replayMoves: Array<[string, Move<T>]>,
  path: string[],
): Reached<T> | WalkFailure {
  // Every action ended and `settled()` resolved, unless a background call the walk answers is open, for which an
  // action may wait. A call the dummies leave open keeps its transition pending and fails here, unless its timeout
  // falls within `stepTime`.
  if (open.length === 0 && !begun.every(({ ended }) => ended)) {
    return { check: "settles", path };
  }
  // No action threw anything except expect()'s refusal (SF066).
  if (!begun.every(({ threwOnlyRefusals }) => threwOnlyRefusals)) {
    return { check: "throws only a refusal", path };
  }
  // No step of the object, one made while it was built included, ended in an Error of the engine's or a row's own: a
  // dummy's Error is the world's answer, and a TransitionAborted the timeout of a silent world.
  if (failed) {
    return { check: "no engine Error", path };
  }
  // The last telling of each fact committed nothing (FlowTapStep.changes).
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
    // States at rest are told apart by their canonical print (docs/canonical-print.md): at rest no call is open and
    // every action ended (see "settles"). A state where a call is open also by the calls open and the names of the
    // actions still running.
    key: JSON.stringify([printStates(object), open.map(({ handler, path: node }) => `${handler} at ${node}`), running]),
    path,
    restStates: waits ? restStates : statesOf(object),
    replayMoves: waits ? replayMoves : [],
    // The moves from the state, in this order: the subject's actions, in the order of Object.keys; each fact that a
    // variant of its states has a row for, nested states' included, once, named by the fact's name and told with its
    // sample, except a fact an action is named after; and, while a background handler's call is open, each outcome of
    // it that its own variant or another state has a row for, named "<handler id>:<outcome> at <node path>", a
    // timedOut taken by moving the clock to it.
    moves: [
      ...Object.entries(subject.actions),
      ...factMoves(object, listed, subject.samples),
      ...open.flatMap(answerMoves),
    ],
  };
}

/**
 * One step: a new object started from `restStates`, the moves `replayMoves` taken on it (see run), and the checks of
 * judge. Returns the state reached or the failure.
 */
async function step<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  restStates: WalkStart,
  replayMoves: Array<[string, Move<T>]>,
  path: string[],
): Promise<Reached<T> | WalkFailure> {
  try {
    using scope = new DisposableStack();
    return judge(
      subject,
      listed,
      await run(subject, listed, restStates, replayMoves, scope),
      restStates,
      replayMoves,
      path,
    );
  } catch {
    // The builder, a fact's function, a timer's callback, an invariant or the print threw.
    return { check: "nothing throws outside the action", path };
  }
}

/** The step that takes `move` from `from` (see Reached). */
function stepFrom<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  from: Reached<T>,
  move: [string, Move<T>],
): Promise<Reached<T> | WalkFailure> {
  return step(subject, listed, from.restStates, [...from.replayMoves, move], [...from.path, move[0]]);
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
 * stops at the first failure. Every declared handler that no move answers does nothing (noOutcome), unless the build
 * gives the object dummies, which answer as the subject scripts them. Each step is checked as judge says. Before the
 * first step it throws an Error naming each fact and each background outcome it moves by that `subject.samples` has no
 * sample for, even when the build gives the object dummies that answer no call with them.
 *
 * The report: `seed` as the generator took it, ToUint32(seed); `states` the states seen; `steps` the steps taken (the
 * first state's, those of facts that did not apply, and one that failed, included); `depth` the longest path of a step;
 * `fixedPoint` whether breadth first reached every state there is before its bound; `failure` the first failure, null
 * when none: breadth first, its path is a shortest one; in a random run, the path the run took.
 * `walkPath(subject, failure.path)` runs that path alone and fails alike.
 *
 * Not seen. Time and timers do not carry from a step to the next. The walk forks states, not the world: a boxed value
 * is one value for every object started from a state that holds it, so an action that changes such a value itself
 * changes it for all of them, and its path may not fail alone; the engine never disposes a value a step started with.
 * A value the states hold both in a DisposableBox and elsewhere prints as two values in every step after the one that
 * boxed it, and `states` counts both prints. A running action is told by its name alone, so two states whose running
 * actions share their names count as one. While a call is open the "settles" check waits for the next state at rest.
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
  // Breadth first expands states in the order they were first reached, each by every move from it in order, so a seed
  // repeats a walk. A for-of over an array also visits the elements pushed while it runs: the queue grows as it is
  // expanded.
  for (const from of queue) {
    if (from.path.length >= options.depth) {
      continue;
    }
    for (const move of from.moves) {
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
  // A random run draws from mulberry32, seeded once per walk, run 0 first; each turn takes move number `draw mod n` of
  // the n moves from where it stands, and a state with no moves ends the run.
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
