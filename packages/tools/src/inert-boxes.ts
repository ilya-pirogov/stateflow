/**
 * Boxes that do nothing: copies of states and payloads in which every DisposableBox holds an inert proxy of its
 * value, a Proxy whose dispose does nothing. The engine disposes a boxed value once for all flows, so the objects the walk
 * and dryRun start from one state must not dispose what another still holds.
 */
import { DisposableBox, Items, isState, type StateInstance, stateVar } from "@state-flow/core";

/**
 * `value` with each DisposableBox replaced by a DisposableBox of an inert proxy of its value, at any depth of nested
 * states and Items. Every state instance is built anew by its variant's factory.
 *
 * The engine refuses a state that holds a value it disposed (SF028). Another object started from the same state may
 * have dropped a value this one still holds, and so disposed it. The inert proxy:
 * - reads as the value does, its keys and array-ness included;
 * - hands out each method bound to the value, so a method that reads a private field of its class runs;
 * - hands out the same function at every read of a method, so a listener added with one read is removed with another;
 * - stays in a DisposableBox, as the prop's type and a state's parser may require. The print writes it as the value.
 */
function withInertBoxes(value: unknown): unknown {
  if (value instanceof DisposableBox) {
    // Each method's bound copy, made at its first read and handed out at every read after.
    const bound = new Map<unknown, unknown>();
    const inert = new Proxy(value.deref() as object, {
      get: (target, key) => {
        if (key === Symbol.dispose) {
          return () => {};
        }
        const member: unknown = Reflect.get(target, key);
        if (typeof member !== "function") {
          return member;
        }
        const copy = bound.get(member) ?? member.bind(target);
        bound.set(member, copy);
        return copy;
      },
    });
    return DisposableBox.of(inert as Disposable);
  }
  if (value instanceof Items) {
    let items = value;
    for (const [itemKey, item] of value) {
      const fresh = withInertBoxes(item) as never;
      // A keyed set has a key function and takes the item alone. A map has none and takes each item's key.
      items = value.key === undefined ? items.with(itemKey, fresh) : items.with(fresh);
    }
    return items;
  }
  if (isState(value)) {
    return stateVar(value)(Object.fromEntries(Object.entries(value).map(([key, prop]) => [key, withInertBoxes(prop)])));
  }
  return value;
}

/**
 * `states`, by state name, with every DisposableBox at any depth holding a new inert proxy of its value (see
 * withInertBoxes), so that a new object can start from states another object holds or held: whatever either object
 * drops, the engine disposes only the inert proxy.
 */
export function inertStates(states: Record<string, StateInstance>): Record<string, StateInstance> {
  // A cast: withInertBoxes gives a state instance for a state instance.
  return Object.fromEntries(
    Object.entries(states).map(([name, instance]) => [name, withInertBoxes(instance)]),
  ) as Record<string, StateInstance>;
}

/**
 * A sample's payload as a step sends or answers it: each DisposableBox in it, at any depth of its arrays and plain
 * objects, holds a new inert proxy of its value (see withInertBoxes). Every step gives the one sample, a row may take a
 * box from anywhere in a payload into a state, and the engine disposes the boxes a state drops.
 */
export function inertPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(inertPayload);
  }
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inertPayload(item)]));
  }
  return withInertBoxes(value);
}
