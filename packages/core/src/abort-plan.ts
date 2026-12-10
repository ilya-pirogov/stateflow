/**
 * The two faces of an accepted abort's draft that differ from a send's, since an abort ends some pending transitions
 * and leaves the others pending. prepareAbort (abort.ts) replaces them before the checks run (see Draft in plan.ts).
 *
 * Its words, defined at the top of index.ts: a plan, a face, a declared transition, its next, temp and failed states,
 * pending, an accepted abort, the failed step, a transitional variant.
 */
import type { StateFlowMeta } from "./meta";
import type { FlowSnapshot } from "./state";
import type { Transition } from "./transition";
import { endFace, type Face, findTransitional, instanceAt } from "./tree";

/**
 * The afterEndsFace of an abort's dispatch: `face` with each pending transition but `aborted` at its next state, as
 * its end puts it there (see endFace in tree.ts). An aborted node stays as the abort's answers put it, so checkPlan
 * refuses answers that leave it in a transitional variant (SF021).
 */
export function abortAfterEndsFace(meta: StateFlowMeta, face: Face, aborted: readonly Transition[]): Face {
  const kept = meta.pending.filter((t) => !aborted.includes(t));
  return kept.reduce((reached, t) => endFace(reached, t.declared, t.declared.next), face);
}

/**
 * The face the failed step of a dispatch on `committed` commits: `failedFace` unchanged when nothing is aborted.
 * Otherwise each transition of `aborted` goes to its failed state where `failedFace` would leave its node in a
 * transitional variant. `movedAbortedToFailed` says whether one did; failPath (failed-step.ts) then gives the
 * failure's data the kind "aborted".
 *
 * The plan checks this face against the DisposableBox rules. Its check on asynchronous variants reads the failedFace
 * instead (findAsynchronousEntryError in plan.ts), which is enough:
 * - An aborted transition's failed end changes only its declaring node, and the plan that declared it checked it.
 * - Every other node is as the failedFace has it.
 */
export function abortFailedStepFace(
  meta: StateFlowMeta,
  committed: FlowSnapshot,
  failedFace: Face,
  aborted: readonly Transition[],
): { face: Face; movedAbortedToFailed: boolean } {
  // A node is looked at once the kept transitions reached their next states, as checkPlan looks at it.
  const failedAfterEnds = abortAfterEndsFace(meta, failedFace, aborted);
  let stepFace = failedFace;
  let movedAbortedToFailed = false;
  // An aborted node keeps its temp state in the failedFace when the abort's answer names no failed state. A
  // transitional variant commits only as a temp state (checkPlan in plan.ts, SF021), so such a node goes to its
  // transition's failed state.
  for (const { declared } of aborted) {
    const { path } = declared.node;
    const node = instanceAt(failedAfterEnds, path);
    // A node that a failed state above it removed is no longer there, so it cannot be left transitional.
    // findTransitional finds a node in a transitional variant at or below `node`. The committed node only speeds the
    // walk.
    const leftTransitional = node !== undefined && findTransitional(instanceAt(committed, path), node, path) !== null;
    if (leftTransitional) {
      stepFace = endFace(stepFace, declared, declared.failed);
      movedAbortedToFailed = true;
    }
  }
  return { face: stepFace, movedAbortedToFailed };
}
