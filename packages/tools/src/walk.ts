/**
 * The walk: it takes every move from each state it reaches, breadth first and then at random, and checks each step.
 * - a move (walk-types.ts): one of the subject's actions, a fact the walk sends with its sample, or an answer to a held
 *   call;
 * - a held call: see held-calls.ts;
 * - at rest: a target with no action running, no call open and no transition pending.
 */
import { declaredOutcomeNames, declaredTree, defineFact, listStates } from "@state-flow/core";
import { heldVariants } from "./coverage";
import { answerMoves, heldCallKey } from "./held-calls";
import { inertPayload } from "./inert-boxes";
import { printStates, statesOf } from "./print";
import { type Route, run } from "./reach";
import { rowsByHandler } from "./report";
import { answersLater } from "./stand-ins";
import type { ListedOutcome, Move, Observed, WalkAction, WalkSamples, WalkSubject } from "./walk-types";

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
   * The outcomes the walk answers each waiting handler with, by its id. One that has none is not here.
   * - a transition handler: every outcome it declares, and the silence that lasts to its transition's deadline (see
   *   deadline);
   * - a background handler: those a row takes, the rows the engine runs for it: its own variant's or that of a state
   *   that declares no outcome of the name, under `outcomes`; the row its declaration carries; a row under `takes`
   *   that names the handler.
   */
  outcomes: Map<string, ListedOutcome[]>;
}

/**
 * A state reached, by the path that reaches it, with the route a step takes to it again and the moves from it by name.
 * `key` tells it apart from other states (see reachedState).
 */
interface Reached<T> extends Route<T> {
  key: string;
  path: string[];
  moves: Array<[string, Move<T>]>;
}

/**
 * The route of the first step: the builder's object takes one move with no name that does nothing. So the first step,
 * as every other, advances the clock and waits for the object to settle. The move reads no object, so it takes `never`:
 * its `call` is a method, whose parameter TypeScript checks both ways, so it fits a walk of any object.
 */
const firstStepNoOp: Route<never> = { restStates: {}, replayMoves: [["", { call() {} }]] };

/**
 * The walk's own entry among a transition handler's outcomes: the world stays silent until the transition's deadline,
 * where the engine ends the call. A row gives that deadline when it declares the transition, so no definition lists
 * it: the entry has no time to give, and the walk reads only that `timeoutMs` is there (see answerHeld). Each handler
 * of one transition whose call is held offers it, and they take the same step.
 */
const deadline: ListedOutcome = { name: "(deadline)", timeoutMs: Number.POSITIVE_INFINITY };

/** What the walk takes from the subject's definitions (see listStates and Listed). */
function listedOf<T extends object>({ definitions, actions }: WalkSubject<T>): Listed {
  const variants = listStates(definitions).flatMap((state) =>
    state.variants.map((variant) => ({ ...variant, state: state.name, id: `${state.name}.${variant.name}` })),
  );
  // By state name, the outcome names the state declares; listStates lists each of these states.
  const declares = new Map([...declaredTree(definitions)].map((def) => [String(def), declaredOutcomeNames(def)]));
  const takenByHandler = new Set(
    variants.flatMap((variant) => rowsByHandler(variant).map(([handler, outcome]) => `${handler}:${outcome}`)),
  );
  const outcomes = variants
    .flatMap((own) => {
      // A row under `outcomes` takes an outcome by its name alone, whichever way its handler is declared. The
      // answering node takes it by its own variant's row; a node of a state that declares the name takes no other
      // node's outcome of it, so the other takers are the states that do not.
      const takenByName = (name: string) =>
        [own, ...variants.filter(({ state }) => !declares.get(state)?.has(name))].some(({ outcomeRows }) =>
          outcomeRows.includes(name),
        );
      const taken = (id: string, name: string) => takenByHandler.has(`${id}:${name}`) || takenByName(name);
      // A transition handler answers with every outcome it declares: its kind ends the transition, whatever rows
      // exist. A background handler answers with those a row takes.
      return own.handlers
        .filter(({ on }) => answersLater(on))
        .map(
          ({ id, on, outcomes }) =>
            [id, on, outcomes.filter(({ name }) => on === "transition" || taken(id, name))] as const,
        );
    })
    .filter(([, , answered]) => answered.length > 0)
    .map(([id, on, answered]) => [id, on === "transition" ? [...answered, deadline] : answered] as const);
  const facts = variants.map(({ id, facts }) => [id, facts.filter((fact) => !Object.hasOwn(actions, fact))] as const);
  return { facts: new Map(facts), outcomes: new Map(outcomes) };
}

/**
 * Checks that `samples` has a sample for each fact and each outcome of `listed`, a timedOut and a transition's
 * deadline apart.
 * @throws Error naming each one it has none for
 */
function checkSamples(listed: Listed, samples: WalkSamples = { facts: {}, outcomes: {} }): void {
  const missing = [
    ...[...new Set([...listed.facts.values()].flat())]
      .filter((fact) => !(fact in samples.facts))
      .map((fact) => `the fact ${fact}`),
    ...[
      ...new Set(
        [...listed.outcomes.values()]
          .flat()
          .filter(({ timeoutMs }) => timeoutMs === undefined)
          .map(({ name }) => name),
      ),
    ]
      .filter((name) => !(name in samples.outcomes))
      .map((name) => `the outcome ${name}`),
  ];
  if (missing.length > 0) {
    throw new Error(`walk: the subject gives no sample for ${missing.join(", ")}`);
  }
}

/**
 * The facts the walk sends `object`: each one that a variant of its nodes has a row for, nested ones' included, once.
 * Each is a fact action with its sample's payload (see inertPayload), so it is sent twice (see startAction) and checked
 * as firstFailure checks a fact. A factory made here gives the fact its name, by which its rows are found.
 */
function factMoves<T extends object>(
  object: T,
  listed: Listed,
  samples: WalkSamples | undefined,
): Array<[string, WalkAction<T>]> {
  // heldVariants: the "<state>.<variant>" of every node the object holds, nested ones included.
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
 * The first check that failed in a step that reached `path`, each check by its name, in the order below; null when
 * none did. A throw anywhere in the step fails the check "nothing throws outside the action" (see step).
 */
function firstFailure<T extends object>(
  subject: WalkSubject<T>,
  { object, begun, open, failed }: Observed<T>,
  path: string[],
): WalkFailure | null {
  // Every action ended and `settled()` resolved, unless a call the walk holds is open, for which an action may wait. A
  // call the dummies leave open that the walk does not hold, of a handler with no outcome to move by, keeps its
  // transition pending and fails here, unless its timeout falls within `stepTime`.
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
  return null;
}

/**
 * The key that tells a reached state apart: the canonical print of the states the object holds (printStates,
 * docs/canonical-print.md), the calls open and the names of the actions still running. At rest only the print varies:
 * no call is open and every action ended (see "settles").
 */
function keyOf<T extends object>({ object, begun, open }: Observed<T>): string {
  // Each name once, in the order the actions started: while a held transition keeps the lock, an action sent again
  // waits behind the first, and a key that counted each would tell no end of states apart.
  const running = [...new Set(begun.filter(({ ended }) => !ended).map(({ name }) => name))];
  return JSON.stringify([printStates(object), open.map(({ handler, path }) => heldCallKey(handler, path)), running]);
}

/**
 * The route by which a step reaches a state again, `route` being the one that reached it. A held call cannot be copied
 * to a new object, so while one is open the route stays `route`, from the last state at rest. At rest it starts from
 * the states the object holds, by name (statesOf), and takes no move.
 */
function routeTo<T extends object>({ object, open }: Observed<T>, route: Route<T>): Route<T> {
  return open.length > 0 ? route : { restStates: statesOf(object), replayMoves: [] };
}

/** The state a step reached along `route` at `path`: its key, the route to reach it again, and the moves from it. */
function reachedState<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  observed: Observed<T>,
  route: Route<T>,
  path: string[],
): Reached<T> {
  const { object, open } = observed;
  return {
    key: keyOf(observed),
    path,
    ...routeTo(observed, route),
    // The moves from the state, in this order:
    // - the subject's actions, in the order of Object.keys;
    // - each fact that a variant of its states has a row for, nested states' included, once, named by the fact's name
    //   and sent with its sample, except a fact an action is named after;
    // - while a held call is open, each outcome the walk answers its handler with (see Listed), named
    //   "<handler id>:<outcome> at <node path>", a timedOut taken by moving the clock to it.
    moves: [
      ...Object.entries(subject.actions),
      ...factMoves(object, listed, subject.samples),
      ...open.flatMap(answerMoves),
    ],
  };
}

/**
 * One step: a new object along `route` (see run), checked (see firstFailure). Returns the first failure, or else the
 * state reached.
 */
async function step<T extends object>(
  subject: WalkSubject<T>,
  listed: Listed,
  route: Route<T>,
  path: string[],
): Promise<Reached<T> | WalkFailure> {
  try {
    using scope = new DisposableStack();
    const observed = await run(subject, listed.outcomes, route, scope);
    return firstFailure(subject, observed, path) ?? reachedState(subject, listed, observed, route, path);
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
 * `options.depth` moves, then `options.runs` random runs of `options.runLength` moves each from the first state. It
 * stops at the first failure; each step is checked as firstFailure says. It holds the call of each transition or
 * background handler it moves by, whether its own stand-in or the object's dummies left it open. A dummy the build
 * scripts answers by its script. Every other handler does nothing (noOutcome), or what the build's dummies do.
 * `walkPath(subject, failure.path)` fails alike.
 *
 * Not seen:
 * - time and timers do not carry from a step to the next;
 * - a boxed value is one value for every object started from a state that holds it. An action that changes it
 *   changes it for all, so its path may not fail alone. The engine never disposes it;
 * - a running action is known by its name alone, once however often it runs, so states whose running actions share
 *   their names count as one;
 * - while a call is open, the "settles" check waits for the next state at rest.
 *
 * @throws Error before the first step, naming each fact and outcome it moves by that `subject.samples` has no sample
 *   for, even when the build's dummies script the handler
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
  const first = count(await step(subject, listed, firstStepNoOp, []));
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
  let result = await step(subject, listed, firstStepNoOp, []);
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
