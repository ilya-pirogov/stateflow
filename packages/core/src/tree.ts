/**
 * The tree of a flow's states: a top-level state's instance and, at positions in its props, the nested states it
 * holds, at any depth. Pure functions over frozen instances: where a node is, how a node is rebuilt around changed
 * nested states, how the rows' answers compose into a snapshot, and how two snapshots differ node by node. Nothing
 * here touches a target or calls a handler.
 *
 * The words it takes from other modules:
 * - an answer (reducers.ts): what one row decided for its node, with the node's instance before the signal. Its next,
 *   temp and failed states (StateResult in result.ts) are its three sides.
 * - a step (step.ts): one change of a target's states, whose handlers run before it commits.
 * - to fold (reducers.ts): to take an outcome with data into its node by its variant's row.
 * - a transitional or an asynchronous variant (state.ts): one a node holds only as a declared transition's temp state,
 *   or enters only as its next state.
 *
 * A face is the snapshot that one side of the answers would commit: the committed snapshot with that side of every
 * answer composed in (see {@link face}). With `{ audio: unmuted, video: playing }` committed and `audio`'s row
 * answering muted, the face of the next states is `{ audio: muted, video: playing }`.
 *
 * To adopt is to put an instance a row built from another one onto that other one as a step has changed it since (see
 * {@link adopt}). A row answered `{ ...panel, title }` from the panel it saw, and the step has since folded a new level
 * into `panel.knob`. The adopted answer is a panel with the new title that holds the knob as the step left it.
 *
 * An instance's origin is the instance a row built, or the one built from the target's initial props. The engine's
 * rebuild of a node around changed nested states keeps its base's origin (see {@link rebuild}). Any other new instance
 * is its own origin.
 */
import { DisposableBox } from "./box";
import { type Items, isItems, keyString, replaceItem } from "./collections";
import type { Answer, Decided } from "./reducers";
import { type AnyDefinition, type FlowSnapshot, instantiate, isState, type StateInstance } from "./state";
import { DEF, HOLDS, IS_ASYNC, IS_TRANSITIONAL, VARIANT } from "./symbols";

/** Where a nested state sits in its parent: held directly in a prop, or under a key of the Items in a prop. */
export type Position = { readonly prop: string } | { readonly prop: string; readonly key: unknown };

/** A node of the tree: a top-level state's name and the positions that lead from it to the node. */
export type Path = { readonly state: string; readonly positions: readonly Position[] };

/** One handler call of a step. */
export type HandlerCall = {
  path: Path;
  /** The node's path as the log names it (see {@link pathName}). */
  name: string;
  /** The node's instance; for an exit, the instance it leaves. */
  instance: StateInstance;
  /** The node's key in its parent's Items; undefined at the top level and for a single nested state. */
  key: unknown;
};

/** One node a step changes, for its log entry. An undefined side is a position empty on that side. */
export type StateChange = {
  path: Path;
  /** The node's path as the log names it (see {@link pathName}): the state's name for a top-level state. */
  stateName: string;
  /** The node before the step. */
  old: StateInstance | undefined;
  /** The node after the step. */
  next: StateInstance | undefined;
};

/** What a step does to one tree, collected by {@link diffNode}. */
export type TreeDiff = { exit: HandlerCall[]; update: HandlerCall[]; enter: HandlerCall[]; changes: StateChange[] };

/** The path of the top-level state `state`. */
export function topLevel(state: string): Path {
  return { state, positions: [] };
}

/** The path of the node at `position` below the node at `path`. */
export function below(path: Path, position: Position): Path {
  return { state: path.state, positions: [...path.positions, position] };
}

/** The path of the node that holds the node at `path`; undefined for a top-level state. */
export function above(path: Path): Path | undefined {
  return path.positions.length === 0 ? undefined : { state: path.state, positions: path.positions.slice(0, -1) };
}

/** A nested state's key in its parent's Items; undefined for a single nested state. */
export function positionKey(position: Position): unknown {
  return "key" in position ? position.key : undefined;
}

/** Whether two keys are one key of a Map: SameValueZero, which Array.prototype.includes uses too. */
export function sameKey(a: unknown, b: unknown): boolean {
  return [a].includes(b);
}

/** Whether two paths lead to one node: one state, and position by position one prop and one key or none. */
export function samePath(a: Path, b: Path): boolean {
  return (
    a.state === b.state &&
    a.positions.length === b.positions.length &&
    a.positions.every((position, i) => {
      const other = b.positions[i];
      return (
        position.prop === other.prop &&
        "key" in position === "key" in other &&
        sameKey(positionKey(position), positionKey(other))
      );
    })
  );
}

/** Whether the node at `path` is the node at `ancestor` or below it. */
export function within(path: Path, ancestor: Path): boolean {
  return samePath(ancestor, { state: path.state, positions: path.positions.slice(0, ancestor.positions.length) });
}

/** How the log names the node at `path`: `media`, `media.transport`, `media.producers[cam]`. */
export function pathName(path: Path): string {
  return (
    path.state + path.positions.map((p) => ("key" in p ? `.${p.prop}[${keyString(p.key)}]` : `.${p.prop}`)).join("")
  );
}

/**
 * The value `x` holds in its own data property `prop`; undefined for a getter. A getter is a value the parser derived
 * from the props. The engine never calls it, so it is no position, and a rebuild keeps it.
 */
function heldIn(x: object, prop: string): unknown {
  return Object.getOwnPropertyDescriptor(x, prop)?.value;
}

/**
 * The positions of the nested states `x` holds in the props its definition's `.holds()` declares; none for undefined.
 * They come in the order of its own props, and within an Items prop in the Items' order. Every other prop is data:
 * building an instance refuses a nested state there (see `.holds()`).
 */
export function childPositions(x: StateInstance | undefined): Position[] {
  const positions: Position[] = [];
  if (x === undefined) {
    return positions;
  }
  const holds = x[VARIANT][DEF][HOLDS];
  // The props' order, not the declaration's: positions keep the order of the props they are in.
  for (const prop of Object.keys(x)) {
    if (!(prop in holds)) {
      continue;
    }
    // A declared prop holds its state, its Items, or null or undefined, which is no position.
    const value = heldIn(x, prop);
    if (isState(value)) {
      positions.push({ prop });
    } else if (isItems(value)) {
      for (const key of value.keys()) {
        positions.push({ prop, key });
      }
    }
  }
  return positions;
}

/** The nested state `x` holds at `position`, or undefined when it holds none there. */
export function valueAt(x: StateInstance | undefined, position: Position): StateInstance | undefined {
  const value = x === undefined ? undefined : heldIn(x, position.prop);
  if ("key" in position) {
    return isItems(value) ? (value.get(position.key) as StateInstance | undefined) : undefined;
  }
  return isState(value) ? value : undefined;
}

/** Whether `a` and `b` hold the same nested states, the same objects, at the same positions. */
export function sameNestedStates(a: StateInstance, b: StateInstance): boolean {
  const positions = childPositions(a);
  return (
    positions.length === childPositions(b).length &&
    positions.every((position) => valueAt(b, position) === valueAt(a, position))
  );
}

/** The node at `path` in `snapshot`; undefined when a position on the way holds none. */
export function instanceAt(snapshot: FlowSnapshot, path: Path): StateInstance | undefined {
  return heldAt(snapshot[path.state], path.positions);
}

/** The node that `positions` lead to from `x`, `x` itself for none; undefined when a position on the way holds none. */
export function heldAt(x: StateInstance | undefined, positions: readonly Position[]): StateInstance | undefined {
  return positions.reduce<StateInstance | undefined>((node, position) => valueAt(node, position), x);
}

/**
 * The definitions `states` and those their `.holds()` declare, at any depth, each once, in pre-order. These are the
 * definitions a flow of `states` can hold, as a tool reads them without an instance.
 */
export function declaredTree(states: readonly AnyDefinition[]): Set<AnyDefinition> {
  const defs = new Set<AnyDefinition>();
  for (const def of states) {
    addDeclaredTree(def, defs);
  }
  return defs;
}

/**
 * Adds to `defs` the definition `def` and those its `.holds()` declares, at any depth, each once. A state may hold
 * itself, directly or through other states, so the walk stops at a definition already added.
 */
function addDeclaredTree(def: AnyDefinition, defs: Set<AnyDefinition>): void {
  if (defs.has(def)) {
    return;
  }
  defs.add(def);
  for (const held of Object.values(def[HOLDS])) {
    addDeclaredTree(held(), defs);
  }
}

/** A DisposableBox a node holds. */
export type Place = {
  box: DisposableBox<any>;
  /** Where the node that holds it is. */
  path: Path;
  /** The node's own prop that holds it. */
  prop: string;
};

/**
 * Adds to `places` each DisposableBox that `x`, the node at `path`, holds in an own enumerable string-keyed prop. It
 * adds those of the nested states it holds in its props too, directly or in an Items, at any depth.
 * - Each prop is read once, through its descriptor, so no getter runs (see heldIn).
 * - A box inside an array or an object in a prop is not looked for.
 * - `x` may also be an outcome's data, read the same way.
 */
export function addPlaces(x: object | null | undefined, path: Path, places: Place[]): void {
  // for-in visits the enumerable string keys, inherited ones too, which have no own descriptor; and it builds no array.
  for (const prop in x) {
    const value: unknown = Object.getOwnPropertyDescriptor(x, prop)?.value;
    if (value instanceof DisposableBox) {
      places.push({ box: value, path, prop });
    } else if (isState(value)) {
      addPlaces(value, below(path, { prop }), places);
    } else if (isItems(value)) {
      value.forEach((item, key) => {
        addPlaces(item as StateInstance, below(path, { prop, key }), places);
      });
    }
  }
}

/** Every DisposableBox the nodes of `snapshot` hold (see {@link addPlaces}), the states in the snapshot's order. */
export function placesIn(snapshot: FlowSnapshot): Place[] {
  const places: Place[] = [];
  for (const state in snapshot) {
    addPlaces(snapshot[state], topLevel(state), places);
  }
  return places;
}

/** The origin of each instance {@link rebuild} made (see {@link originOf}). A WeakMap: it holds no instance alive. */
const rebuiltFrom = new WeakMap<StateInstance, StateInstance>();

/**
 * The origin of `x` (see the module's header). Two instances of one origin differ only in their nested states, so a
 * rebuild is no decision of the step's on that node. findLostChange and failureOutcomes (step.ts) use it to tell a
 * rebuild from a decision.
 */
export function originOf(x: StateInstance): StateInstance {
  return rebuiltFrom.get(x) ?? x;
}

/**
 * A new instance of `base`'s variant with `base`'s props and, at each given position, the given nested state. Every
 * position must hold a nested state in `base`. The result has `base`'s origin.
 *
 * It runs no user code, so it cannot throw where a step has no branch for a throw:
 * - The props passed the parser and sealProps when `base` was built. So they are copied by their descriptors, a getter
 *   as a getter and none called.
 * - They go onto an object with the prototype the parser's output had, which the factory requires to be
 *   Object.prototype or null.
 * - An Items position is swapped with {@link replaceItem}, which keeps the Items' order and runs no key function.
 * - The instance is made by {@link instantiate}, as the factory makes it.
 */
export function rebuild(base: StateInstance, subs: ReadonlyArray<readonly [Position, StateInstance]>): StateInstance {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(base);
  // instantiate defined these on `base` and defines them on the copy anew.
  for (const own of [Symbol.toStringTag, Symbol.toPrimitive, VARIANT]) {
    delete descriptors[own];
  }
  for (const [position, child] of subs) {
    // A position is a data property (see heldIn), so its descriptor holds the nested state or the Items.
    const held: unknown = descriptors[position.prop].value;
    descriptors[position.prop] = {
      value: "key" in position ? replaceItem(held as Items<AnyDefinition, unknown>, position.key, child) : child,
      enumerable: true,
    };
  }
  const result = instantiate(base[VARIANT], Object.create(Object.getPrototypeOf(base), descriptors));
  rebuiltFrom.set(result, originOf(base));
  return result;
}

/**
 * `snapshot` with `x` at `path`, frozen. The nodes above `path` are rebuilt around it (see {@link rebuild}), so they
 * keep their origin. Every position of `path` must hold a nested state in `snapshot`. When `x` is the node there
 * already, nothing changes: the result is `snapshot` itself.
 */
export function replaceAt(snapshot: FlowSnapshot, path: Path, x: StateInstance): FlowSnapshot {
  if (instanceAt(snapshot, path) === x) {
    return snapshot;
  }
  const replaceIn = (node: StateInstance, depth: number): StateInstance => {
    if (depth === path.positions.length) {
      return x;
    }
    const position = path.positions[depth];
    return rebuild(node, [[position, replaceIn(valueAt(node, position) as StateInstance, depth + 1)]]);
  };
  return Object.freeze({ ...snapshot, [path.state]: replaceIn(snapshot[path.state], 0) });
}

/**
 * The node `d` as a face composes it, with each decided node below composed into it at its position.
 * - Its base is `pick` of its own answer, or else `held`: what its composed parent holds at its position, the committed
 *   node at the top level.
 * - So an answer below lands inside whatever an answer above it put there, and a node an answer above replaced stays
 *   replaced.
 * - Every position of `d.below` exists in the base: findConflict in plan.ts checked it first (see
 *   {@link findLostAnswer}).
 */
export function compose(d: Decided, pick: (answer: Answer) => StateInstance, held: StateInstance): StateInstance {
  const base = d.answer !== null ? pick(d.answer) : held;
  const subs: Array<[Position, StateInstance]> = [];
  for (const { position, decided } of d.below) {
    const was = valueAt(base, position) as StateInstance;
    const composed = compose(decided, pick, was);
    if (composed !== was) {
      subs.push([position, composed]);
    }
  }
  return subs.length > 0 ? rebuild(base, subs) : base;
}

/** The snapshot `committed` with every decided top-level state composed (see {@link compose}), frozen. */
export function face(
  committed: FlowSnapshot,
  decided: ReadonlyMap<string, Decided>,
  pick: (answer: Answer) => StateInstance,
): FlowSnapshot {
  const composed: Record<string, StateInstance> = { ...committed };
  for (const [state, d] of decided) {
    composed[state] = compose(d, pick, committed[state]);
  }
  return Object.freeze(composed);
}

/**
 * The first node below `d`, at any depth, whose own row answered and which `x` loses; null when `x` keeps every one.
 * `x` is what a row answered for `d`'s node. It keeps an answered node when it holds, at that node's position, the
 * instance the node's row ran on.
 * - `x` may replace a node on the way that did not answer, as long as the replacement holds the answered node. The
 *   answer below then still lands in it.
 * - Removing that node or the answered one, or holding a copy of it, loses the answer: two rows would decide one state.
 */
export function findLostAnswer(x: StateInstance | undefined, d: Decided): Decided | null {
  for (const { position, decided } of d.below) {
    const held = valueAt(x, position);
    if (decided.answer !== null) {
      // Holding the answered node itself keeps everything below it as well.
      if (held !== decided.answer.before) {
        return decided;
      }
    } else {
      const lost = findLostAnswer(held, decided);
      if (lost !== null) {
        return lost;
      }
    }
  }
  return null;
}

/**
 * The path of the first node at or below `before` that the step changed and that `x` would decide again; null when
 * there is none. `before` is the node at `path` before the step, and `cur` that node as the step left it. `x` is
 * another state's answer to an outcome with data, built from `before`.
 * - A node the step left as it was (`cur` is `before`) loses nothing.
 * - A node the step removed, or gave an instance of another origin, the step decided: an answer there decides it twice.
 * - Below a node the step only rebuilt, a child that `x` keeps as `before` holds it loses nothing: adopt brings in the
 *   step's version (answerOutcome in step.ts). A child that `x` replaced or dropped goes through these rules again at
 *   its own path.
 *
 * For example, the step folds a new level into `panel.knob`, and rebuilds `panel` around it. Another state's row
 * answers `{ ...panel, title }` from the panel before the step: it keeps the old knob, so nothing is lost. Had it
 * answered a knob of its own, findLostChange would return the path of `panel.knob`.
 */
export function findLostChange(
  x: StateInstance | undefined,
  before: StateInstance,
  cur: StateInstance | undefined,
  path: Path,
): Path | null {
  if (cur === before) {
    return null;
  }
  if (cur === undefined || originOf(cur) !== originOf(before)) {
    return path;
  }
  for (const position of childPositions(before)) {
    const child = valueAt(before, position) as StateInstance;
    const kept = valueAt(x, position);
    const lost = kept === child ? null : findLostChange(kept, child, valueAt(cur, position), below(path, position));
    if (lost !== null) {
      return lost;
    }
  }
  return null;
}

/**
 * Whether each instance asked about is in a transitional variant or holds a node in one, at any depth. An instance is
 * frozen and holds the same nested states for life, so the answer never changes. A WeakMap, so it holds no instance
 * alive.
 */
const transitionalWithin = new WeakMap<StateInstance, boolean>();

/** Whether `x` or a node below it, at any depth, is in a transitional variant (see {@link transitionalWithin}). */
function holdsTransitional(x: StateInstance): boolean {
  let holds = transitionalWithin.get(x);
  if (holds === undefined) {
    holds =
      x[VARIANT][IS_TRANSITIONAL] ||
      childPositions(x).some((position) => holdsTransitional(valueAt(x, position) as StateInstance));
    transitionalWithin.set(x, holds);
  }
  return holds;
}

/**
 * The path of the first node in a transitional variant at or below `next`, the node at `path`, in pre-order; null when
 * there is none. `prev` is the node at `path` in the snapshot `next` was made from, undefined for none.
 * - Where `next` is `prev` itself, the walk goes below it only when it holds a transitional node (see
 *   {@link holdsTransitional}). A committed snapshot can hold one: an aborted transition's temp state, or a temp state
 *   kept because the step after it threw.
 * - Fast path: transitionalWithin records an instance only when a later dispatch finds it unchanged. Recording every
 *   new instance measured slower.
 * - With `keptNodesAreAdopted`, the walk never goes below an instance `next` keeps from `prev`. findAnswerError in
 *   step.ts sets it: there `next` is another state's answer to an outcome, and adopt puts the step's own version in
 *   place of what it kept.
 */
export function findTransitional(
  prev: StateInstance | undefined,
  next: StateInstance,
  path: Path,
  keptNodesAreAdopted = false,
): Path | null {
  if (prev === next && (keptNodesAreAdopted || !holdsTransitional(next))) {
    return null;
  }
  if (next[VARIANT][IS_TRANSITIONAL]) {
    return path;
  }
  for (const position of childPositions(next)) {
    const found = findTransitional(
      valueAt(prev, position),
      valueAt(next, position) as StateInstance,
      below(path, position),
      keptNodesAreAdopted,
    );
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** A node a step enters in an asynchronous variant. */
export type AsynchronousEntry = {
  path: Path;
  entered: StateInstance;
};

/**
 * The first node that the step from `prev` to `next`, the node at `path` before and after, enters in an asynchronous
 * variant, in pre-order; null when it enters none.
 * - A step enters a node where it puts another variant there, of the node's definition or of another, or fills an
 *   empty position (see {@link diffNode}).
 * - The same instance enters nothing, here or below.
 * A node in an asynchronous variant is entered only as the next state of a declared transition, whose work is its
 * transition handlers.
 */
export function findAsynchronousEntry(
  prev: StateInstance | undefined,
  next: StateInstance,
  path: Path,
): AsynchronousEntry | null {
  if (next[VARIANT][IS_ASYNC] && prev?.[VARIANT] !== next[VARIANT]) {
    return { path, entered: next };
  }
  if (prev === next) {
    return null;
  }
  for (const position of childPositions(next)) {
    const found = findAsynchronousEntry(
      valueAt(prev, position),
      valueAt(next, position) as StateInstance,
      below(path, position),
    );
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** {@link findAsynchronousEntry} over every top-level state of `to`, from the same state of `from`, in `to`'s order. */
export function findAsynchronousEntryIn(from: FlowSnapshot, to: FlowSnapshot): AsynchronousEntry | null {
  for (const state of Object.keys(to)) {
    const found = findAsynchronousEntry(from[state], to[state], topLevel(state));
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** {@link findTransitional} over every top-level state of `to`, from the same state of `from`, in `to`'s order. */
export function findTransitionalIn(from: FlowSnapshot, to: FlowSnapshot): Path | null {
  for (const state of Object.keys(to)) {
    const found = findTransitional(from[state], to[state], topLevel(state));
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/**
 * `x`, an instance a row built from `built`, with what it shares with `built` taken from `cur`. `cur` is `built` as a
 * step committed it, with the answers below it and the outcomes folded into them in place. Runs no user code.
 * - When `x` is `built` itself, the result is `cur`.
 * - A child the row kept as it was (`...s`) comes as it stands in `cur`.
 * - A node the row built anew stays, with the same rule applied below it.
 * - Where `cur` holds no node at a position of `x`, `x`'s own child stays. The failed step of an abort may have
 *   dropped it (failedStepFace in plan.ts).
 */
export function adopt(x: StateInstance, built: StateInstance, cur: StateInstance): StateInstance {
  if (x === built) {
    return cur;
  }
  const subs: Array<[Position, StateInstance]> = [];
  for (const position of childPositions(x)) {
    const child = valueAt(x, position) as StateInstance;
    const builtChild = valueAt(built, position);
    const curChild = valueAt(cur, position);
    const adopted = builtChild === undefined || curChild === undefined ? child : adopt(child, builtChild, curChild);
    if (adopted !== child) {
      subs.push([position, adopted]);
    }
  }
  return subs.length > 0 ? rebuild(x, subs) : x;
}

/**
 * Adds to `diff` what the step from `prev` to `next`, the node at `path` before and after, does there and below:
 * - the same instance does nothing, here or below;
 * - another instance of the same variant updates, an engine rebuild around changed nested states included;
 * - anything else exits `prev` if there is one and enters `next` if there is one: another variant, a position that
 *   appears or empties, another definition at a position.
 * Then it goes to the positions of `prev`, and to those only `next` has, in order. Calls and changes come in
 * pre-order: the caller reverses each tree's exits so that children exit first.
 */
export function diffNode(
  prev: StateInstance | undefined,
  next: StateInstance | undefined,
  path: Path,
  key: unknown,
  diff: TreeDiff,
): void {
  if (prev === next) {
    return;
  }
  const name = pathName(path);
  diff.changes.push({ path, stateName: name, old: prev, next });
  if (prev !== undefined && next !== undefined && prev[VARIANT] === next[VARIANT]) {
    diff.update.push({ path, name, instance: next, key });
  } else {
    if (prev !== undefined) {
      diff.exit.push({ path, name, instance: prev, key });
    }
    if (next !== undefined) {
      diff.enter.push({ path, name, instance: next, key });
    }
  }
  for (const position of childPositions(prev)) {
    const at = below(path, position);
    diffNode(valueAt(prev, position), valueAt(next, position), at, positionKey(position), diff);
  }
  for (const position of childPositions(next)) {
    if (valueAt(prev, position) === undefined) {
      diffNode(undefined, valueAt(next, position), below(path, position), positionKey(position), diff);
    }
  }
}
