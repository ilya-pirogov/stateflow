/**
 * How a step of the walk reaches a state: a new object, started from a route's states at rest, takes the route's
 * moves, and the step returns what it saw for the walk to check.
 */
import { addFlowTap, lock, StateFlowError, type StateInstance, settled, TransitionAborted } from "@state-flow/core";
import { TestClock } from "./clock";
import { answerHeld, holdOn, isAnswer, type WalkCall } from "./held-calls";
import { inertStates } from "./inert-boxes";
import { onFirstDispatch } from "./stand-ins";
import type { ListedOutcome, Move, WalkAction, WalkSubject } from "./walk-types";

/** How a step reaches a state: a new object started from `restStates`, by state name, takes `replayMoves` in order. */
export interface Route<T> {
  restStates: Record<string, StateInstance>;
  replayMoves: Array<[string, Move<T>]>;
}

/**
 * An action under way in a step: its name, whether it ended, whether it threw nothing except a refusal, and, for a
 * fact, whether its last send committed.
 */
interface Begun {
  name: string;
  ended: boolean;
  threwOnlyRefusals: boolean;
  lastSendCommitted: boolean;
}

/**
 * Starts `action`, named `name`, on `object`, and returns at once: a fact's signal, computed now, is sent under one
 * lock and each send awaited to its end. The record it returns fills in later, as the clock advances and the action
 * runs; run reads it once the step took its moves. `commits` counts the nodes each target's steps committed.
 */
function startAction<T extends object>(
  object: T,
  [name, action]: [string, WalkAction<T>],
  commits: WeakMap<object, number>,
): Begun {
  const begun = { name, ended: false, threwOnlyRefusals: true, lastSendCommitted: false };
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
      // A fact the world may say again is sent twice: the second send checks that a repeated fact commits nothing
      // (firstFailure's "a repeated or stale fact changes nothing"). A stale one, which must commit nothing at all,
      // is sent once.
      const sends = action.stale ? 1 : 2;
      for (let sent = 1; sent <= sends; sent++) {
        const before = commits.get(object) ?? 0;
        await send(signal).done();
        begun.lastSendCommitted = (commits.get(object) ?? 0) > before;
      }
    };
  }
  // The action ends once the target is at rest (settled): every step it started has been told `ended` to the taps
  // (core src/taps.ts), so `commits` counts them all.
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
export interface Observed<T> {
  object: T;
  begun: Begun[];
  /**
   * The calls still open. One that ended unanswered, its node gone from the variant or its timedOut answered, has its
   * signal aborted.
   */
  open: WalkCall[];
  /**
   * Whether a step of the object ended in an Error of the engine's or a row's own (see firstFailure's "no engine
   * Error", walk.ts).
   */
  failed: boolean;
}

/**
 * Runs a step along `route`: a new object started from its rest states (see inertStates), on a TestClock of its own,
 * takes its moves in order, the clock advanced `subject.stepTime` ms after each. A background handler that `outcomes`
 * lists by its id holds its call (see holdOn). What it sets up to stand in and to listen stays in `scope` until the
 * step is checked: an invariant runs the object's own code, which may send, and the object's handlers must still be
 * stood in for then.
 */
export async function run<T extends object>(
  subject: WalkSubject<T>,
  outcomes: ReadonlyMap<string, ListedOutcome[]>,
  { restStates, replayMoves }: Route<T>,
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
  // The engine's tap (core src/taps.ts) tells each handler's result, an Error included, in `handled`, before the step
  // that called it is told `ended` with the step's own Error and the nodes it committed; a late answer comes after.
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
    onFirstDispatch(building, (target) => scope.use(holdOn(target, outcomes, held)));
    object = subject.build({ start: inertStates(restStates), timers: clock });
  }
  scope.use(holdOn(object, outcomes, held));
  const begun: Begun[] = [];
  for (const [name, move] of replayMoves) {
    if (isAnswer(move)) {
      await answerHeld(move, held, clock, subject.samples);
    } else {
      begun.push(startAction(object, [name, move], commits));
    }
    await clock.advance(subject.stepTime);
  }
  const open = [...held.values()].filter(({ signal }) => !signal.aborted);
  return { object, begun, open, failed: failed.has(object) };
}
