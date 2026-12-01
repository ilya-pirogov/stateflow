/**
 * The walk's stand-ins and the calls they hold. A held call is a background handler's call that the walk leaves open
 * until a move answers it, with one of the outcomes a row takes; every other declared handler's stand-in does nothing.
 */
import { replaceHandlers } from "@state-flow/core";
import { advanceUntil, type TestClock } from "./clock";
import { inertPayload } from "./inert-boxes";
import { type Factories, hasStandIn, nothingFor } from "./stand-ins";
import type { Answer, ListedOutcome, Move, WalkSamples } from "./walk-types";

/**
 * A background handler's call that the walk or replay holds open, to answer it from its own moves or record: its answer
 * factories, its AbortSignal, which tells when the engine ended it, and `settle`, which answers it. Unlike a dummy's
 * OpenCall (dummies.ts), it is a background handler's only, and the tool answers it, not the test.
 */
export interface HeldCall {
  readonly answer: Factories;
  readonly signal: AbortSignal;
  readonly settle: (answered: unknown) => void;
}

/** A background handler's call that the walk holds open on the node `path` until a move answers it with one of
 * `outcomes`. */
export interface WalkCall extends HeldCall {
  handler: string;
  path: string;
  outcomes: ListedOutcome[];
}

/** The key a held call is found by: `<handler id> at <node path>`. */
export function heldCallKey(handler: string, path: string): string {
  return `${handler} at ${path}`;
}

/** Whether `move` answers a held call, rather than being one of the actions. */
export function isAnswer<T>(move: Move<T>): move is Answer {
  return "answers" in move;
}

/** The moves that answer `call`, one per outcome, each named as the log names the answer, with its node:
 * "<handler id>:<outcome> at <node path>". */
export function answerMoves(call: WalkCall): Array<[string, Answer]> {
  const key = heldCallKey(call.handler, call.path);
  return call.outcomes.map((outcome) => {
    const moveName = `${call.handler}:${outcome.name} at ${call.path}`;
    return [moveName, { answers: key, outcome }];
  });
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers): a background handler that `outcomes` lists,
 * by its id, holds its call in `held`, under its key (see heldCallKey); every other one does nothing (see
 * nothingFor). Returns what ends it; or undefined, changing nothing, when a stand-in is in force on `target` already
 * (see hasStandIn): the subject's dummies, or this step's own stand-in, set when the build sent to the object.
 */
export function holdOn(
  target: object,
  outcomes: ReadonlyMap<string, ListedOutcome[]>,
  held: Map<string, WalkCall>,
): Disposable | undefined {
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (handler, { on, path }) => {
    const answered = outcomes.get(handler.id);
    if (answered === undefined) {
      return nothingFor(on);
    }
    return (_args, tools) => {
      // A cast: only a background handler has outcomes listed, and the engine gives it both.
      const { answer, signal } = tools as { readonly answer: Factories; readonly signal: AbortSignal };
      return new Promise((settle) =>
        held.set(heldCallKey(handler.id, path), {
          handler: handler.id,
          path,
          outcomes: answered,
          answer,
          signal,
          settle,
        }),
      );
    };
  });
}

/**
 * Takes an answer move: answers its held call with its outcome, the outcome's sample as its data (see inertPayload).
 * The engine answers a timedOut itself, on the background handler's own timer. So for one, it advances `clock` from
 * one timer to the next until the engine has answered. Each earlier timer of the object runs on the way, another
 * handler's deadline included.
 */
export async function answerHeld(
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
    // A cast: a move answers with an outcome its call's handler declares, so the call has that factory.
    call.settle((call.answer[outcome.name] as Factories[string])(inertPayload(samples?.outcomes[outcome.name])));
    return;
  }
  await advanceUntil(clock, () => call.signal.aborted);
}
