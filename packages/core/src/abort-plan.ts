/**
 * What an accepted abort changes in the plan of a dispatch (see plan.ts). An abort ends some pending transitions and
 * leaves the others pending (see abortTransition in abort.ts). So its plan differs at two places:
 * - No node may stay in a transitional variant once the transitions it leaves pending reached their next states
 *   (faceWithKeptAtNext).
 * - Its failed step ends an aborted transition at its failed state where the failedFace would leave the node in a
 *   transitional variant (failedStepFace).
 * Every other dispatch aborts nothing, and no transition is pending while it runs: a send made meanwhile waits in the
 * queue (see queueBehindTransition in queue.ts). So for it both functions give back the face they are handed.
 *
 * Its words, defined at the top of index.ts: a plan, a face, a declared transition, its next, temp and failed states,
 * pending, the queue, an accepted abort, the failed step, a transitional variant.
 */
import type { StateFlowMeta } from "./meta";
import type { FlowSnapshot } from "./state";
import type { Transition } from "./transition";
import { endFace, type Face, findTransitional, instanceAt } from "./tree";

/**
 * `snapshot` with each transition a dispatch keeps pending at its next state, as its end puts it there (see endFace in
 * tree.ts). The dispatch keeps every pending transition but `aborted`.
 */
export function faceWithKeptAtNext(meta: StateFlowMeta, snapshot: Face, aborted: readonly Transition[]): Face {
  const kept = meta.pending.filter((t) => !aborted.includes(t));
  return kept.reduce((reached, t) => endFace(reached, t.declared, t.declared.next), snapshot);
}

/**
 * The face the failed step of a dispatch on `committed` commits, and whether it ended an aborted transition:
 * - `face`: `failedFace`, with each transition of `aborted` at its failed state where `failedFace` would leave its node
 *   in a transitional variant.
 * - `movedAbortedToFailed`: whether it moved an aborted transition to its failed state. failPath (failed-step.ts) then
 *   gives FAILURE's data the kind "aborted".
 */
export function failedStepFace(
  meta: StateFlowMeta,
  committed: FlowSnapshot,
  failedFace: Face,
  aborted: readonly Transition[],
): { face: Face; movedAbortedToFailed: boolean } {
  // A node left in a transitional variant is refused, since such a variant commits only as a temp state (SF021,
  // checkPlan in plan.ts). An aborted node keeps its temp state in the failedFace when the abort's answer names no
  // failed state, so its transition ends at its failed state here. As in checkPlan, a node is looked at once the
  // kept transitions reached their next states. A node that is no longer there, since a failed state above it removed
  // it, cannot be left transitional, so its transition needs no failed end.
  const atNexts = faceWithKeptAtNext(meta, failedFace, aborted);
  let stepFace = failedFace;
  let movedAbortedToFailed = false;
  for (const { declared } of aborted) {
    const { path } = declared.node;
    const node = instanceAt(atNexts, path);
    if (node !== undefined && findTransitional(instanceAt(committed, path), node, path) !== null) {
      stepFace = endFace(stepFace, declared, declared.failed);
      movedAbortedToFailed = true;
    }
  }
  return { face: stepFace, movedAbortedToFailed };
}
