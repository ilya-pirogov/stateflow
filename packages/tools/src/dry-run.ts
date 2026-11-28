import {
  addFlowTap,
  dispatch,
  type FlowTapStep,
  noOutcome,
  ResultKind,
  replaceHandlers,
  type Signal,
  sync,
} from "@state-flow/core";
// index.ts re-exports this module; the cycle is safe, as this module uses what it imports only inside its functions.
import { doNothingOn, onFirstDispatch } from "./dummies";
import { TestClock } from "./index";
import { printValue, statesOf } from "./print";
import { inertStates, type WalkSubject } from "./walk";

/**
 * What `signal` would do to `target` now, without touching it: the first step of its dispatch, as the engine's reducers
 * decide it. The signal is dispatched to a second object that `build` returns from `target`'s committed states as they
 * are at the call (each DisposableBox holding a stand-in, see inertStates) and a TestClock that never moves, so it
 * costs one build per question. The answer is plain data:
 * - `result`: the step's kind (ResultKind's name), its message (an Error's message for an Error) and its code, as the
 *   tap's FlowTapStep.result gives them; for a declared transition, the temp step's, "InTransition";
 * - `transition`: "temp" when the step is a declared transition's first, absent otherwise;
 * - `changes`: each node the step would commit, in the engine's pre-order: `node` its path as the log names it, `old`
 *   and `next` the canonical print (docs/canonical-print.md) of each side;
 * - `handlers`: the declared handlers the step would call, in the order the engine calls them: its exit, update, enter
 *   and commit handlers, then the transition and background handlers it starts; each `{ variant, kind, name }` as
 *   listHandlers names it. Which node a call is on is not given. A handler an adder registered is not listed;
 * - `fired`: `{ node, observer }` for each observer, event and watch of the second object whose callback the step
 *   would ask for, named as the log names them (a session record's `fired` has the same form), so those the
 *   builder registers. One added to `target` after it was built (observe, watch) is not seen: the engine lists none.
 * Not in it: anything a declared handler would answer (a refusal, an outcome, the failed step it would bring), anything
 * after the first step (a transition's end, a queued send, what an observer's callback would send), and what the
 * build sends. A handler an adder registered runs on the second object as it would, so what it answers is in `result`
 * and what it does to the world is done.
 * How: every target the build sends to stands in for its declared handlers from its first send (see replaceHandlers),
 * answering noOutcome, unless it has a stand-in already; a transition the build declares ends a turn after its send,
 * once its work answered, and dryRun waits for that end. Then a stand-in on the second object records each call and
 * answers noOutcome; a transition handler's call is left open, so the transition's end never runs. Only targets sent
 * to while the build runs stand in: another caller's objects keep their handlers. Every tap of the page (addFlowTap:
 * a recorder, coverage) is told the dispatch.
 * @throws Error "dryRun: a transition is pending on the target; ask again once sync(target) resolved" when one is:
 *   its committed states hold the temp, and its next step is the transition's end, which no reducer decides.
 * @throws Error "dryRun: a transition the build declared is still pending: its work did not answer" when a work
 *   waits for something no stand-in answers: a call a test's dummies leave open, a mock's, or an added handler's.
 * @throws StateFlowError when `target` is no flow or its flow is disposed (sync's)
 */
export async function dryRun(target: object, signal: Signal, build: WalkSubject<object>["build"]) {
  const start = inertStates(statesOf(target));
  // The engine says a transition is pending only through sync's promise. With none pending that promise is settled
  // when sync returns, so its reaction, queued first, settles the race; a target with no flow rejects it.
  const idle = await Promise.race([sync(target).then(() => true), Promise.resolve().then(() => false)]);
  if (!idle) {
    throw new Error("dryRun: a transition is pending on the target; ask again once sync(target) resolved");
  }
  // The build's stand-ins outlast the build: a transition it declares ends after it, once its work answered.
  using scope = new DisposableStack();
  let second: object;
  {
    using building = new DisposableStack();
    onFirstDispatch(building, (sentTo) => scope.use(doNothingOn(sentTo)));
    second = build({ start, timers: new TestClock() });
  }
  // A stand-in answers at once, so the transitions the build declared have ended once the promise reactions queued so
  // far have run, which idle() on a clock with no timers waits for; the clock of `second` never moves.
  const built = await Promise.race([sync(second).then(() => true), new TestClock().idle().then(() => false)]);
  if (!built) {
    throw new Error("dryRun: a transition the build declared is still pending: its work did not answer");
  }
  const handlers: Array<{ variant: string; kind: string; name: string }> = [];
  // Replaces the build's stand-in on `second`, if any: the engine keeps the latest (see replaceHandlers).
  scope.use(
    replaceHandlers(second, (handler, { on }) => () => {
      // A HandlerRef's id is "<state>.<variant>.<name>".
      const dot = handler.id.lastIndexOf(".");
      handlers.push({ variant: handler.id.slice(0, dot), kind: on, name: handler.id.slice(dot + 1) });
      return on === "transition" ? new Promise(() => {}) : noOutcome;
    }),
  );
  let first: FlowTapStep | undefined;
  scope.defer(
    addFlowTap({
      dispatched() {},
      handled() {},
      ended(stepTarget, step) {
        if (stepTarget === second) {
          first ??= step;
        }
      },
    }),
  );
  // A bare dispatch to an object with no transition pending and no lock held runs at once, and the tap is told the
  // first step's end inside it.
  dispatch(second, signal);
  const { result, transition, changes, fired } = first as FlowTapStep;
  return {
    result: {
      kind: ResultKind[result.kind],
      message: result.message ?? result.error?.message ?? null,
      code: result.code,
    },
    transition,
    changes: changes.map(({ stateName, old, next }) => ({
      node: stateName,
      old: printValue(old),
      next: printValue(next),
    })),
    handlers,
    fired: fired.map(({ stateName, observerName }) => ({ node: stateName, observer: observerName })),
  };
}
