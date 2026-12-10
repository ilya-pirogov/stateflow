/**
 * The walk's stand-ins and the calls they hold. A held call is a waiting handler's call (a transition or a background
 * handler's) that the walk leaves open until a move answers it, with one of the outcomes it moves by. The walk holds it
 * whoever left it open: its own stand-in, or a target's dummies (dummies.ts), through holdCall. Every other declared
 * handler's stand-in does nothing.
 */
import { noOutcome, replaceHandlers } from "@state-flow/core";
import { advanceUntil, type TestClock } from "./clock";
import { inertPayload } from "./inert-boxes";
import { type Factories, hasStandIn, nothingFor } from "./stand-ins";
import type { Answer, ListedOutcome, Move, WalkSamples } from "./walk-types";

/**
 * A waiting handler's call that the walk or replay holds open, to answer it from its own moves or record: its answer
 * factories, its AbortSignal, which tells when the engine ended it, and `settle`, which answers it.
 */
export interface HeldCall {
  readonly answer: Factories;
  readonly signal: AbortSignal;
  readonly settle: (answered: unknown) => void;
}

/** A waiting handler's call that the walk holds open on the node `path` until a move answers it with one of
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

/** What a step of the walk holds, shared by every target it walks: the outcomes it moves by, by handler id, and its
 * held calls. */
interface Holding {
  outcomes: ReadonlyMap<string, ListedOutcome[]>;
  held: Map<string, WalkCall>;
}

/** By target, what the step that walked it last holds (holdOn records it). */
const holdings = new WeakMap<object, Holding>();

/**
 * Makes a held call of a waiting handler's call on `target` when the step holds its outcomes there, as holdOn recorded
 * for `target` in this step. `tools` is what the engine gave the call, `settle` what answers it. Returns what answers
 * the call from then on: `settle`, after the walk lets go of the call, so a call answered from either side gives no
 * move afterwards. Returns `settle` itself when the walk holds no call of the handler.
 */
export function holdCall(
  target: object,
  handler: string,
  path: string,
  tools: object,
  settle: (answered: unknown) => void,
): (answered: unknown) => void {
  const holding = holdings.get(target);
  const outcomes = holding?.outcomes.get(handler);
  if (holding === undefined || outcomes === undefined) {
    return settle;
  }
  const key = heldCallKey(handler, path);
  // A cast: the engine gives a transition and a background handler both.
  const { answer, signal } = tools as { readonly answer: Factories; readonly signal: AbortSignal };
  const call: WalkCall = {
    handler,
    path,
    outcomes,
    answer,
    signal,
    settle: (answered) => {
      // A later call of the handler on the node may hold the key by now: a background handler restarted.
      if (holding.held.get(key) === call) {
        holding.held.delete(key);
      }
      settle(answered);
    },
  };
  holding.held.set(key, call);
  // The engine aborts a call whose answer it no longer takes, and an accepted abort waits for a transition's work until
  // its timeout. So the walk answers an aborted call at once, as a handler that stops on its AbortSignal.
  signal.addEventListener("abort", () => call.settle(noOutcome));
  return call.settle;
}

/**
 * Records for `target` that this step holds the calls of the waiting handlers `outcomes` lists by id, in `held` under
 * their keys (see holdCall, heldCallKey). Then stands in for every declared handler of `target` (see replaceHandlers):
 * a listed handler's stand-in leaves its call open for holdCall, every other one does nothing (see nothingFor). Returns
 * what ends the stand-in. When a stand-in is in force on `target` already (see hasStandIn), it sets none and returns
 * undefined: the subject's dummies hold their calls through holdCall, and a stand-in the subject set itself never
 * calls holdCall, so it gives the walk no call.
 */
export function holdOn(
  target: object,
  outcomes: ReadonlyMap<string, ListedOutcome[]>,
  held: Map<string, WalkCall>,
): Disposable | undefined {
  holdings.set(target, { outcomes, held });
  if (hasStandIn(target)) {
    return undefined;
  }
  return replaceHandlers(target, (handler, { on, path }) =>
    outcomes.has(handler.id)
      ? (_args, tools) => new Promise((settle) => holdCall(target, handler.id, path, tools, settle))
      : nothingFor(on),
  );
}

/**
 * Whether `outcome` carries data, which the walk answers with the sample of its name. The listing holds no data type,
 * so this reads the declaration's kind and row: an ok outcome declared with data has a row at every moment, and a
 * `takes` row reads only what that declaration carries; a refusal may carry data with no row, for the failed step's
 * `failure` row. An ignored outcome carries none. answerHeld settles a timedOut and a transition's deadline before
 * asking.
 */
function carriesData({ kind, row }: ListedOutcome): boolean {
  return kind === "rejected" || (kind === "ok" && row === true);
}

/**
 * Takes an answer move: answers its held call with its outcome, with the outcome's sample when it carries data (see
 * carriesData, inertPayload). For a threw it rejects the call, and the engine answers the threw. The engine answers a
 * timedOut itself, on the handler's own timer, and ends a call of a transition handler that declares none at the
 * transition's deadline. So for either, it advances `clock` from one timer to the next until the engine has ended the
 * call. Each earlier timer of the object runs on the way, another handler's deadline included.
 */
export async function answerHeld(
  { answers, outcome }: Answer,
  held: Map<string, WalkCall>,
  clock: TestClock,
  samples: WalkSamples | undefined,
): Promise<void> {
  // A cast: a move names a call open where the move was taken, and the same moves from the same start leave the same
  // calls open. Answered or aborted, the call leaves `held` by itself (see holdCall).
  const call = held.get(answers) as WalkCall;
  if (outcome.threw) {
    call.settle(Promise.reject(new Error(`the walk failed ${call.handler}'s call`)));
    return;
  }
  if (outcome.timeoutMs === undefined) {
    const data = carriesData(outcome) ? inertPayload(samples?.outcomes[outcome.name]) : undefined;
    // A cast: a move answers with an outcome its call's handler declares, so the call has that factory.
    call.settle((call.answer[outcome.name] as Factories[string])(data));
    return;
  }
  await advanceUntil(clock, () => call.signal.aborted);
}
