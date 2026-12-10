import { doNothingOn, onFirstDispatch } from "./stand-ins";

// The handlersOff scopes that are open, and the stand-ins they set: every target sent to while one is open keeps its
// stand-in until the last of them ends. A set, not a count, so that ending a scope twice takes nothing away from
// another scope.
const openScopes = new Set<Disposable>();
let standIns: DisposableStack | undefined;

/**
 * Turns off the handlers. Until the scope ends, each target sent to stands in for every declared handler from its first
 * send on (see replaceHandlers): each answers noOutcome, so no implementation runs and a handler needs none. A target
 * that already has a stand-in, a test's dummies, keeps it; dummies made after a target's first send in the scope
 * replace its stand-in, and leave none once disposed. While several scopes are open, the stand-ins stay until the last
 * of them ends, in whatever order they end. Ending a scope twice changes nothing. Open it with `using`: a scope a
 * failed test left open keeps the stand-ins for the tests after it. Under it a declared transition ends on a later turn
 * than its send, since its handler's stand-in answers by a promise.
 */
export function handlersOff(): Disposable {
  const scope: Disposable = {
    [Symbol.dispose]: () => {
      openScopes.delete(scope);
      if (openScopes.size === 0) {
        standIns?.dispose();
      }
    },
  };
  if (openScopes.size === 0) {
    const opened = new DisposableStack();
    onFirstDispatch(opened, (target) => opened.use(doNothingOn(target)));
    standIns = opened;
  }
  openScopes.add(scope);
  return scope;
}
