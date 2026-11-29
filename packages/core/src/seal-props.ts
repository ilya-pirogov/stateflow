/**
 * Sealing an instance's props: the factory freezes their data and checks the nested states they hold, before it makes
 * the instance (factory in state.ts).
 *
 * The words it takes from other modules:
 * - a nested state (tree.ts): a state instance, or an Items of them, held directly in a prop that `.holds()` declares.
 *   The engine diffs it and runs its handlers.
 * - an Items (collections.ts): an immutable map or keyed set of one definition's instances.
 * - a Box (box.ts): a frozen wrapper of a live resource, whose content the engine never looks into.
 */
import { definitionOf, FrozenMap, FrozenSet, type Items, isItems } from "./collections";
import { isState, type StateInstance, type StateVariant } from "./state";
import { DEF, HOLDS, VARIANT } from "./symbols";
import { isImmutableValueLike, isPlainObject, StateFlowError } from "./utils";

/** Refuses a live value found in a prop's data: a raw Set or Map, or an unfrozen instance of any other class. */
function refuseLiveInstance(key: string, value: object): never {
  const name = (value as { constructor?: { name?: string } }).constructor?.name ?? "object";
  throw new StateFlowError(
    "SF078",
    `State prop \`${key}\` holds a non-plain class instance \`${name}\`; ` +
      "wrap live resources in `Box(...)` or expose frozen plain data.",
  );
}

/**
 * Refuses a state instance or an Items found inside a prop's data. A nested state is an instance or an Items held
 * directly in a prop, where the engine diffs it and runs its handlers; inside an array, an object, a FrozenMap or a
 * FrozenSet it would be data whose handlers never run.
 */
function refuseNestedState(key: string, value: object): never {
  throw new StateFlowError(
    "SF079",
    `State prop \`${key}\` holds ${String(value)} inside its data; ` +
      "a nested state goes directly in a prop, as an instance or in Items (def.items()).",
  );
}

/**
 * The walk over data a caller froze already: it only refuses nested states, and freezes and judges nothing, since
 * frozen data is trusted as immutable. It goes into arrays, plain objects, FrozenMap keys and values, and FrozenSet
 * elements; never into a Box, whose content is a live resource, nor into any other frozen object.
 */
function checkFrozenValue(key: string, v: unknown, seen: WeakSet<object>): void {
  if (v === null || typeof v !== "object" || seen.has(v)) {
    return;
  }
  if (isState(v) || isItems(v)) {
    refuseNestedState(key, v);
  }
  seen.add(v);
  if (v instanceof FrozenMap) {
    for (const [k, item] of v) {
      checkFrozenValue(key, k, seen);
      checkFrozenValue(key, item, seen);
    }
  } else if (v instanceof FrozenSet) {
    for (const item of v) {
      checkFrozenValue(key, item, seen);
    }
  } else if (Array.isArray(v) || isPlainObject(v)) {
    for (const k of Object.keys(v)) {
      checkFrozenValue(key, (v as Record<string, unknown>)[k], seen);
    }
  }
}

/** The freezing walk over a prop's data: freezes it deep, and refuses a live value (SF078) and a nested state inside it
 * (SF079). */
function freezeValue(key: string, v: unknown, seen: WeakSet<object>): void {
  if (v === null || typeof v !== "object") {
    return; // primitive
  }
  // A value that is frozen already is trusted as immutable: a Box or a FrozenSet or FrozenMap, each frozen by its
  // constructor, a state instance, an Items, or a frozen default that many instances share. It is neither frozen nor
  // refused. Only the walk that refuses a nested state inside it runs.
  if (Object.isFrozen(v)) {
    checkFrozenValue(key, v, seen);
    return;
  }
  if (seen.has(v)) {
    return; // cycle guard
  }
  // A fast path: plain objects and arrays are most of a state's data, so they are checked first, Array.isArray before
  // the dearer isPlainObject, which walks the prototype chain. It skips the prototype look-ups of isImmutableValueLike
  // below (the "large nested POD" case of state.bench.ts measures it).
  if (Array.isArray(v) || isPlainObject(v)) {
    seen.add(v);
    for (const k of Object.keys(v)) {
      freezeValue(key, (v as Record<string, unknown>)[k], seen);
    }
    Object.freeze(v);
    return;
  }
  if (isImmutableValueLike(v)) {
    Object.freeze(v); // an Error, a RegExp, a URL or an event, not frozen yet
    return;
  }
  refuseLiveInstance(key, v);
}

/**
 * Throws SF102 when `value`, the prop `prop` of an instance of `variant`, is a nested state or an Items whose
 * definition the definition's `.holds()` does not declare there:
 * - in a prop `.holds()` leaves out;
 * - of another definition than the one it names there;
 * - anywhere, when the definition declares nothing it holds.
 * An Items is checked by its definition, not item by item, since with() takes only instances of that definition.
 */
function checkHeld(variant: StateVariant, prop: string, value: StateInstance | Items<unknown, unknown>): void {
  const held = isState(value) ? value[VARIANT][DEF] : definitionOf(value);
  const declared = variant[DEF][HOLDS][prop];
  // Called here, when an instance is built, not when `.holds()` is: it may name a definition built after this one.
  if (held !== declared?.()) {
    throw new StateFlowError(
      "SF102",
      `${String(variant)}: ${prop} holds ${String(held)}; ` +
        `${String(variant[DEF])} declares ${declared === undefined ? "none" : String(declared())} there`,
    );
  }
}

/**
 * Seals the props `inst` that `variant`'s parser returned. The factory calls it after the parser, and freezes `inst`
 * itself afterwards. For each own enumerable prop:
 * - a state instance or an Items held directly is a nested state, built and frozen already: it is checked against
 *   what `variant` declares it holds (see checkHeld);
 * - any other data is frozen in place, deep except under a value that is frozen already (see freezeValue). A nested
 *   state deeper in it is refused.
 * Each prop is read from its own data property, as the tree reads a position (heldIn in tree.ts). A getter the parser
 * defines is never called: it is a value derived from the props, no position, and holds no data to seal. So what it
 * returns is neither frozen nor checked (SF078, SF079, SF102). Inside a prop's data, the walks read values plainly.
 */
export function sealProps(variant: StateVariant, inst: object): void {
  const seen = new WeakSet<object>();
  for (const key of Object.keys(inst)) {
    const value: unknown = Object.getOwnPropertyDescriptor(inst, key)?.value;
    if (isState(value) || isItems(value)) {
      checkHeld(variant, key, value);
    } else {
      freezeValue(key, value, seen);
    }
  }
}
