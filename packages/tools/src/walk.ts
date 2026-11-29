/**
 * The walk: it takes every move from each state it reaches, breadth first and then at random, and checks each step.
 * - a move: one of the subject's actions, a fact the walk sends with its sample, or an answer to a held call;
 * - a held call: a background handler's call that a tool's stand-in leaves open, to answer it later (held-calls.ts);
 * - at rest: a target with no action running, no call open and no transition pending.
 */
import { defineFact, listStates, type Signal } from "@state-flow/core";
import type { Build } from "./clock";
import { heldVariants } from "./coverage";
import { answerMoves, type ListedOutcome } from "./held-calls";
import { inertPayload } from "./inert-boxes";
import { printStates, statesOf } from "./print";
import { type Move, type Observed, type Route, run } from "./reach";

/**
 * One thing that can happen to the object: a call of its public methods, or a fact the world states, which returns the
 * signal that states it, or null where it does not apply (a step that then does nothing). A fact marked `stale` is one
 * the object must not take at all, as the answer to a request it gave up; `stale?: never` keeps the mark off a call.
 */
export type WalkAction<T> =
  | { call(object: T): unknown; stale?: never }
  | { fact(object: T): Signal | null; stale?: boolean };

/**
 * The payloads the walk sends and answers with, by name: one per fact that a variant of the definitions has a row
 * for, and one per outcome of a background handler that its own variant or another state has a row for; undefined
 * for one that carries nothing. A fact an action is named after needs none, nor does a timedOut, as the walk advances
 * the clock to it. The walk refuses to start while one is missing. A fact the definitions declare (defineFact) needs no
 * action: the walk sends it with its sample.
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
   * By name; a path names actions by them. A fact is what holds in the world, which the world may say again: sent
   * again, it must commit nothing, since a commit, of an equal instance too, calls the variant's handlers again. A
   * signal whose row commits each time it is sent (a tick, a progress, a removal that builds a new collection) is no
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

/**
 * A state reached, by the path that reaches it, with the route a step takes to it again and the moves from it by name.
 * `key` tells it apart from other states (see judge).
 */
interface Reached<T> extends Route<T> {
  key: string;
  path: string[];
  moves: Array<[string, Move<T>]>;
}

/**
 * The route to the first state: the builder's object takes one move with no name that does nothing, so its step, as
 * every other, advances the clock and waits for the object to settle. `never`: the move reads no object, so the route
 * fits any walk.
 */
const firstRoute: Route<never> = { restStates: {}, replayMoves: [["", { call() {} }]] };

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
 * The facts the walk sends `object`: each one that a variant of its nodes has a row for, nested ones' included, once,
 * as a fact action with its sample's payload (see inertPayload), so sent twice (see begin) and checked as judge checks
 * a fact. A factory made here gives the fact its name, by which its rows are found.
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

/**
 * Judges what a step that reached `path` saw: the state reached, or the first check that failed, the checks in the
 * order below, each by its name. A throw anywhere in the step fails the check "nothing throws outside the action"
 * (see step).
 */
function judge<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  { object, begun, open, failed }: Observed<T>,
  route: Route<T>,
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
  // The last send of each fact committed nothing (FlowTapStep.changes).
  if (begun.some(({ lastSendCommitted }) => lastSendCommitted)) {
    return { check: "a repeated or stale fact changes nothing", path };
  }
  for (const [name, holds] of Object.entries(subject.invariants)) {
    if (!holds(object)) {
      return { check: name, path };
    }
  }
  const running = begun.filter(({ ended }) => !ended).map(({ name }) => name);
  return {
    // States at rest are keyed by their canonical print (docs/canonical-print.md): at rest no call is open and every
    // action ended (see "settles"). A state where a call is open also by the calls open and the names of the actions
    // still running.
    key: JSON.stringify([printStates(object), open.map(({ handler, path: node }) => `${handler} at ${node}`), running]),
    path,
    // A held call cannot be copied to a new object: while one is open, a step reaches this state again by the route
    // that reached it, from the last state at rest; at rest, from this state's own states.
    ...(open.length > 0 ? route : { restStates: statesOf(object), replayMoves: [] }),
    // The moves from the state, in this order: the subject's actions, in the order of Object.keys; each fact that a
    // variant of its states has a row for, nested states' included, once, named by the fact's name and sent with its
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

/** One step: a new object along `route` (see run), and the checks of judge. Returns the state reached or the failure. */
async function step<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  route: Route<T>,
  path: string[],
): Promise<Reached<T> | WalkFailure> {
  try {
    using scope = new DisposableStack();
    return judge(subject, listed, await run(subject, listed.outcomes, route, scope), route, path);
  } catch {
    // The builder, a fact's function, a timer's callback, an invariant or the print threw.
    return { check: "nothing throws outside the action", path };
  }
}

/** The step that takes `move` from `from`, along `from`'s route. */
function stepFrom<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  from: Reached<T>,
  move: [string, Move<T>],
): Promise<Reached<T> | WalkFailure> {
  const route = { restStates: from.restStates, replayMoves: [...from.replayMoves, move] };
  return step(subject, listed, route, [...from.path, move[0]]);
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
 * Walks `subject` with every declared handler of its objects standing in (see holdOn): breadth first to
 * `options.depth` moves, then `options.runs` random runs of `options.runLength` moves each from the first state,
 * stopping at the first failure; each step is checked as judge says. A handler no move answers does nothing
 * (noOutcome), unless the build gives the object dummies. `walkPath(subject, failure.path)` fails alike.
 * Not seen: time and timers do not carry from a step to the next. A boxed value is one value for every object started
 * from a state that holds it, so an action that changes it changes it for all and its path may not fail alone; the
 * engine never disposes it. A running action is known by its name alone, so states whose running actions share their
 * names count as one. While a call is open the "settles" check waits for the next state at rest.
 * @throws Error before the first step, naming each fact and background outcome it moves by that `subject.samples`
 *   has no sample for, even when the build's dummies answer no call with them
 */
export async function walk<T extends object>(
  subject: WalkSubject<T>,
  options: { depth: number; runs: number; runLength: number; seed: number },
) {
  const listed = listedOf(subject);
  checkSamples(listed, subject.samples);
  const seed = options.seed >>> 0; // ToUint32
  const report = {
    // As the generator took it, ToUint32(seed).
    seed,
    // The states seen, each once: a value held both boxed and elsewhere prints as two values after the step that boxed
    // it, and counts so.
    states: 0,
    // Every step taken: the first state's, those of facts that did not apply, and one that failed, included.
    steps: 0,
    // The longest path of a step.
    depth: 0,
    // Whether breadth first reached every state there is before its bound.
    fixedPoint: false,
    // The first failure, null when none: breadth first, its path is a shortest one; in a random run, the run's path.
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
  const first = count(await step(subject, listed, firstRoute, []));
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
  let result = await step(subject, listed, firstRoute, []);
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
