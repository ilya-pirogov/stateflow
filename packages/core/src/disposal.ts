/**
 * The DisposableBoxes the engine disposes: those a step, a transition's work, a background handler's answer or
 * disposeFlow drops (disposeCarried), and the values disposed already, which a plan may not place again (plan.ts).
 *
 * Its words: a step and a plan (flow.ts); a transition's work (transition.ts); a background handler (BackgroundSpec in
 * outcomes.ts).
 */
import { DisposableBox, madeDisposableBoxes } from "./box";
import type { StateFlowMeta } from "./meta";
import type { OutcomeWithData } from "./reducers";
import type { FlowSnapshot } from "./state";
import { addPlaces, type Place, placesIn, topLevel } from "./tree";

/** The values of the DisposableBoxes the engine disposed, each once (see disposeCarried); a WeakSet, so it holds none
 * of them alive. A plan that places one again is refused (see findFaceBoxError in plan.ts). */
export const disposedValues = new WeakSet<object>();

/**
 * Disposes each DisposableBox a step carried that `kept`, the committed states after it, does not hold (see
 * DisposableBox): those that the top-level instances of the snapshots `dropped` hold where `kept` holds another
 * instance, and those of `outcomesWithData`, the outcomes with data the step's handlers answered, a data that is a box
 * included. `dropped` is the side of the step that did not stay: what it planned, and after a commit the states before
 * it too. A failed step's `dropped` and `outcomesWithData` include what the refused step before it carried. Each value
 * is disposed once, through `Symbol.dispose`, or else `Symbol.asyncDispose`, not awaited; a throw or a rejection goes
 * to console.error. Skipped while no DisposableBox was made: no state or result can hold one then.
 */
export function disposeCarried(
  meta: StateFlowMeta,
  dropped: readonly FlowSnapshot[],
  outcomesWithData: readonly OutcomeWithData[],
  kept: FlowSnapshot,
): void {
  if (madeDisposableBoxes === 0) {
    return;
  }

  const carried: Place[] = [];
  for (const snapshot of dropped) {
    for (const state in snapshot) {
      if (snapshot[state] !== kept[state]) {
        addPlaces(snapshot[state], topLevel(state), carried);
      }
    }
  }

  // An outcome's data may be a box itself, placed here under the outcome's name, or hold boxes in its props as a node
  // does. A string is skipped: for-in would read each of its characters as a prop.
  for (const { call, name, data } of outcomesWithData) {
    if (data instanceof DisposableBox) {
      carried.push({ box: data, path: call.path, prop: name });
    } else if (typeof data === "object") {
      addPlaces(data, call.path, carried);
    }
  }

  // Every node of the committed states counts, so they are read only when the step carried a box.
  if (carried.length === 0) {
    return;
  }

  const held = new Set(placesIn(kept).map((place) => place.box.deref()));
  for (const { box } of carried) {
    const value = box.deref();
    if (held.has(value) || disposedValues.has(value)) {
      continue;
    }
    disposedValues.add(value);

    // DisposableBox.of took a value that has one of the two. The executor runs at once, so a sync dispose is called
    // now; its throw, like an async dispose's rejection, rejects the promise, which nothing awaits.
    new Promise((resolve) => resolve((value[Symbol.dispose] ?? value[Symbol.asyncDispose]).call(value))).catch(
      (err: unknown) => console.error(`[SF/${meta.name}] the dispose of ${String(box)} failed:`, err),
    );
  }
}
