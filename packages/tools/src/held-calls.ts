/**
 * The walk's stand-ins and the calls they hold. A held call is a background handler's call that the walk leaves open
 * until a move answers it, with one of the outcomes a row takes; every other declared handler's stand-in does nothing.
 */
import { replaceHandlers } from "@state-flow/core";
import { advanceUntil, type TestClock } from "./clock";
import { inertPayload } from "./inert-boxes";
import { type Factories, type HeldCall, hasStandIn, nothingFor } from "./stand-ins";
import type { WalkSamples } from "./walk";

/** An outcome the walk answers a background handler with, as listStates lists it: a timedOut with its deadline. */
export type ListedOutcome = { name: string; timeoutMs?: number };

/** A background handler's call that the walk holds open on the node `path` until a move answers it with one of
 * `outcomes`. */
export interface WalkCall extends HeldCall {
  handler: string;
  path: string;
  outcomes: ListedOutcome[];
}

/** A move that answers the held call `answers`, "<handler id> at <node path>", with `outcome`. */
export type Answer = { answers: string; outcome: ListedOutcome };

/** The moves that answer `call`, one per outcome, each named as the log names the answer, with its node:
 * "<handler id>:<outcome> at <node path>". */
export function answerMoves(call: WalkCall): Array<[string, Answer]> {
  const answers = `${call.handler} at ${call.path}`;
  return call.outcomes.map((outcome) => [`${call.handler}:${outcome.name} at ${call.path}`, { answers, outcome }]);
}

/**
 * Stands in for every declared handler of `target` (see replaceHandlers): a background handler that `outcomes` lists,
 * by its id, holds its call in `held`, under "<handler id> at <node path>"; every other one does nothing (see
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
        held.set(`${handler.id} at ${path}`, { handler: handler.id, path, outcomes: answered, answer, signal, settle }),
      );
    };
  });
}

/**
 * Takes an answer move: answers its held call with its outcome, the outcome's sample as its data (see inertPayload);
 * a timedOut, which the engine answers on the background handler's own timer, by advancing `clock` from one timer to
 * the next until it has, each earlier timer of the object, another handler's deadline included, running on the way.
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
    call.settle(call.answer[outcome.name](inertPayload(samples?.outcomes[outcome.name])));
    return;
  }
  await advanceUntil(clock, () => call.signal.aborted);
}
