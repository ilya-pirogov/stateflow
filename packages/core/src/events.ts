/**
 * The declared events (see `.events()` of the state builder), decided at a delivery point (a lock's release, a commit
 * made while no lock is held or being taken, a declared transition's temp step and the step that ends it), the
 * release's log entry, and the listeners. step.ts calls tellCommit after a commit and flow.ts tellRelease at a lock's
 * release; both diff the states with prepareStep (plan.ts), and a release writes its entry with finishEntry (run.ts).
 *
 * Its words, defined at the top of index.ts: a step, the temp step, the lock, a delivery point.
 */
import { ResultCollector } from "./log-entry";
import type { StateFlowLogEntry } from "./logger";
import { prepareSnapshot, type StateFlowMeta, stateMeta } from "./meta";
import { prepareStep } from "./plan";
import { Verdict } from "./result";
import { finishEntry } from "./run";
import type { Signal } from "./signal";
import {
  type AnyDefinition,
  type EventContext,
  type EventRef,
  type FlowSnapshot,
  getName,
  type StateInstance,
} from "./state";
import { DEF, EVENTS, MESSAGE_KIND, VARIANT } from "./symbols";
import { positionKey, type StateChange, topLevel } from "./tree";

/** The node a declared event was decided for, as its listener gets it: its path, as the log names it, and its key in
 * its parent's Items, undefined elsewhere. */
type EventPlace = { readonly path: string; readonly key: unknown };

/** A listener of a declared event (see listen). */
export type Listener = (payload: unknown, at: EventPlace) => void;

/** The message of the log entry a lock's release writes for the declared events it decided: no one sends it, it only
 * names what wrote the entry, as a signal names a step's. */
const RELEASE: Signal = Object.freeze({
  [MESSAGE_KIND]: "release" as const,
  [Symbol.toStringTag]: "release",
  [Symbol.toPrimitive]: () => "release",
});

/**
 * Tells the declared events of what committed since the last delivery point (see `.events()` of the state builder):
 * `changes` is the node diff from `meta.statesAtLastDelivery`, the states at that point, to `after`, the committed
 * ones. For each state, in the flow's order, it tells the events of every node that differs, in pre-order (see
 * tellNode), or, for a top-level state that did not change, its own events (see unchangedTopLevel); nothing when
 * nothing changed. `after` then becomes `meta.statesAtLastDelivery`. Returns what it decided, for the delivery point's
 * log entry.
 */
function tellEvents(
  meta: StateFlowMeta,
  after: FlowSnapshot,
  changes: readonly StateChange[],
): StateFlowLogEntry["events"] {
  const before = meta.statesAtLastDelivery;
  meta.releaseWritesEntry = false;
  if (changes.length === 0) {
    return [];
  }
  meta.statesAtLastDelivery = after;
  const read = (name: string) => ({ before: before[name], after: after[name] });
  const decided: StateFlowLogEntry["events"] = [];
  for (const def of meta.states) {
    const state = getName(def);
    const tree = changes.filter((change) => change.path.state === state);
    const nodes = tree.length > 0 ? tree : [unchangedTopLevel(state, after)];
    for (const node of nodes) {
      decided.push(...tellNode(meta, node, read));
    }
  }
  return decided;
}

/**
 * `state`, a top-level state that did not change, as a change from its instance in `after` to the same instance. A
 * top-level state's builders run at every delivery point that found anything changed: they read the other top-level
 * states through `ctx.read`, so a change of another state may concern them.
 */
function unchangedTopLevel(state: string, after: FlowSnapshot): StateChange {
  return { path: topLevel(state), stateName: state, old: after[state], next: after[state] };
}

/**
 * Tells the events of `change`'s definition, in declaration order, built from its instance before and after. Each
 * payload goes to the event's listeners (see deliverEvent). Returns each event that gave one, and each whose builder
 * threw, with the throw, which also goes to console.error: a builder cannot break what committed.
 *
 * A prop that `.holds()` gives a list may hold an instance of another definition after the change. Then the node of
 * the one ended and a node of the other began: the old definition's builders get `(old, undefined)`, then the new
 * one's `(undefined, next)`.
 */
function tellNode(meta: StateFlowMeta, change: StateChange, read: EventContext["read"]): StateFlowLogEntry["events"] {
  const { path, stateName: nodeName, old, next } = change;
  if (old !== undefined && next !== undefined && old[VARIANT][DEF] !== next[VARIANT][DEF]) {
    return [
      ...tellNode(meta, { ...change, next: undefined }, read),
      ...tellNode(meta, { ...change, old: undefined }, read),
    ];
  }
  const last = path.positions[path.positions.length - 1];
  const ctx: EventContext = Object.freeze({ key: last === undefined ? undefined : positionKey(last), read });
  const decided: StateFlowLogEntry["events"] = [];
  // A change has an instance on at least one side.
  const def = ((next ?? old) as StateInstance)[VARIANT][DEF] as AnyDefinition;
  for (const [name, build] of Object.entries(def[EVENTS])) {
    // AnyDefinition types `events` as empty; build() puts one ref under every builder's name.
    const event: EventRef = Reflect.get(def.events, name);
    try {
      const payload = build(old, next, ctx);
      if (payload !== undefined) {
        decided.push({ event: event.id, stateName: nodeName });
        deliverEvent(meta, event, payload, { path: nodeName, key: ctx.key });
      }
    } catch (err) {
      decided.push({ event: event.id, stateName: nodeName, error: String(Verdict.error(err)) });
      console.error(`[SF/${meta.name}] the builder of ${event.id} on ${nodeName} threw:`, err);
    }
  }
  return decided;
}

/**
 * Delivers `payload` of `event` to each of its listeners on its own turn of the flow's timers, counted in the
 * deliveries settled waits for, and only while the listener is registered. A listener's throw goes to console.error.
 */
function deliverEvent(meta: StateFlowMeta, event: EventRef, payload: unknown, at: EventPlace): void {
  for (const listener of meta.listeners.get(event) ?? []) {
    meta.deliveriesWaiting += 1;
    meta.timers.setTimeout(() => {
      meta.deliveriesWaiting -= 1;

      // Its disposer takes it off.
      if (!meta.listeners.get(event)?.has(listener)) {
        return;
      }
      try {
        listener(payload, at);
      } catch (err) {
        console.error(`[SF/${meta.name}] a listener of ${event.id} threw:`, err);
      }
    }, 0);
  }
}

/**
 * Tells the declared events of a step's commit when the commit is a delivery point (see tellEvents), and returns them
 * for the step's entry, none otherwise; `committed` is what it committed, `changes` its own diff,
 * `ofTransition` says it is a step of a declared transition: its temp step, or the step that ends it (its next state,
 * its failed state, whichever handler refused, or an accepted abort's step), and `muted` that the step's own entry is
 * not written:
 * - with no lock held or being taken (see StateFlowMeta.lockHolder), every commit is a delivery point;
 * - under a lock, a step of a declared transition is one too. The lock's release waits for its transitions, so the
 *   application must see the temp state while their work runs, and where the work ended before the holder's next send
 *   changes it;
 * - any other commit under a lock is told at that lock's release (see tellRelease).
 */
export function tellCommit(
  meta: StateFlowMeta,
  committed: FlowSnapshot,
  changes: readonly StateChange[],
  ofTransition: boolean,
  muted: boolean,
): StateFlowLogEntry["events"] {
  if (meta.lockHolder === null) {
    // The step's own diff is the diff from the states last told, since with no lock every commit before it was told at
    // once or at its lock's release; diffing them again costs about 3 % of "sync reducer dispatch" in state.bench.ts.
    return tellEvents(meta, committed, changes);
  }
  if (ofTransition) {
    return tellEvents(meta, committed, prepareStep(meta, meta.statesAtLastDelivery, committed).changes);
  }
  if (!muted) {
    meta.releaseWritesEntry = true;
  }
  return [];
}

/** Tells the declared events a lock's release decides (see tellEvents), and writes them to a log entry of their own,
 * of kind `release`, when it decided any and a step whose own entry is written committed since the last delivery
 * point: what only muted steps committed is told and not logged, as a muted step's own events are. */
export function tellRelease(target: object, meta: StateFlowMeta): void {
  const after = prepareSnapshot(target, meta);
  const writesEntry = meta.releaseWritesEntry;
  // Only the node diff of the steps the lock committed is read: nothing runs.
  const decided = tellEvents(meta, after, prepareStep(meta, meta.statesAtLastDelivery, after).changes);
  if (writesEntry && decided.length > 0) {
    const collector = new ResultCollector(meta.name, RELEASE);
    collector.logEvents(decided);
    finishEntry(meta, collector, meta.statesAtLastDelivery, Verdict.ok());
  }
}

/**
 * Listens to a declared event of the target's flow (see `.events()` of the state builder): each payload the engine
 * decides for `event` reaches `listener` on a later turn of the flow's timers, with the path of the node it was decided
 * for, as the log names it, and the node's key. Only while the listener is registered: once the returned Disposable
 * removed it, a payload decided before does not reach it. A throw from the listener goes to console.error. Await
 * settled(target) after releasing your lock to have every payload delivered.
 *
 * @throws StateFlowError when the target is no flow, or its flow is disposed
 *
 * @example
 * ```ts
 * using opened = listen(mediaCtrl, microphone.events.opened, ({ fallback }) => showFallbackHint(fallback));
 * ```
 */
export function listen<P>(
  target: object,
  event: EventRef<P>,
  listener: (payload: P, at: EventPlace) => void,
): Disposable {
  const meta = stateMeta(target);
  const listeners = meta.listeners.get(event) ?? new Set();
  meta.listeners.set(event, listeners);
  // A registration of its own per call: one function listened to twice hears each payload twice, and each Disposable
  // removes only its own registration.
  const registration: Listener = (payload, at) => listener(payload as P, at);
  listeners.add(registration);
  return {
    [Symbol.dispose]: () => {
      listeners.delete(registration);
    },
  };
}
