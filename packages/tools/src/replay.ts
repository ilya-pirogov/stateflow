/** The words stand-in, fake value, held call and at rest are defined at the top of index.ts. */
import {
  Box,
  type DispatchFn,
  DisposableBox,
  declaredTree,
  defineSignal,
  definitionOf,
  disposeFlow,
  type FlowConfig,
  FrozenMap,
  FrozenSet,
  Items,
  isState,
  listStates,
  lock,
  noOutcome,
  replaceHandlers,
  type StateInstance,
  settled,
  sync,
} from "@state-flow/core";
import { advanceUntil, type Build, TestClock } from "./clock";
import { handlersOff } from "./handlers-off";
import type { HeldCall } from "./held-calls";
import { statesOf } from "./print";
import { type Call, type Recorded, recordSessions, type Step } from "./recorder";
import { answersLater, type Factories, onFirstDispatch } from "./stand-ins";

/**
 * The fake value in place of a boxed value or a referenced one: a class, so the print writes it as a reference again.
 * Its dispose does nothing, so a DisposableBox can hold it. It holds nothing else, as a record holds nothing of the
 * value.
 */
class FakeValue {
  [Symbol.dispose](): void {}
}

/**
 * Replays `record` (docs/session-record.md; recordSessions writes it) on the object `build` returns, answering each
 * handler from the record. `differences` lists every difference between the replay's record and `record`, in the order
 * of the session: the start states, then each step (whether it was an abort, its handler calls, its signal, payload, or
 * the states at its dispatch), and the states at the end. An empty list means none. A step's states are those its
 * dispatch found, so a changed commit is named by the step after it, or by the states at the end. `replayed` is the
 * replay's own record, as recordSessions writes one: what the object did this time, for a caller that checks the states
 * it reached, since the object itself is disposed by then.
 *
 * `definitions` are the definitions the flow is applied with: the record names each variant and each Items' definition,
 * which are looked up in them and in the definitions their `.holds()` declare, at any depth (see declaredTree). `build`
 * gets the flow's config to pass to applyFlow: the record's start states rebuilt, as `FlowConfig.start` takes them, and
 * a new TestClock as its timers, which this drives. A boxed or referenced value in those states is a fake value that
 * holds nothing. When the object's own code reads such a value outside a row (an event's listener), `build` first gives
 * the fake value what that code reads, with `Object.assign(box.deref(), members)`: the fake value stays the one object
 * its number names. Dispatches the object makes while it is built stand for the record's first steps and are compared,
 * not sent again; the rest are sent in order under one lock held for the whole replay, so nothing the object starts on
 * its own sends in between. When an abort is sent, how the clock moves and how each handler call is answered are in the
 * format file's Replay and Time. The handlers of each target the replay dispatches to are replaced, from its first
 * dispatch on (see replaceHandlers). The object is disposed (`disposeFlow`) once it is at rest, so nothing it set to
 * run later runs after.
 *
 * A record holds no key function, so when it holds a keyed set the object is built twice: first with no start, every
 * handler off (see handlersOff) and a clock of its own, to read the keyed sets its states hold at any depth, and
 * disposed at once; each keyed set of the record is rebuilt with the key function of that object's keyed sets of its
 * definition. A record with no keyed set builds the object once. What `build` does outside the flow, as a listener it
 * adds to an outside object or a counter it moves, it does once more for the first object.
 *
 * @throws Error before the replay's object is built, naming the reason: the record's `cannotReplay` is set; the record
 *   names an outcome that its handler, as `definitions` declare it, does not declare; the record names a variant or a
 *   definition that neither `definitions` nor what they hold has (one renamed since the recording); or a keyed set of
 *   the record cannot take the key function of the first object's (see parsePrint). Rejects with what a step's
 *   dispatch throws on replay, as a dispatch that threw in the session (a string form that throws) does again.
 */
export async function replay(
  record: string,
  definitions: Parameters<typeof listStates>[0],
  build: Build,
): Promise<{ differences: string[]; replayed: string }> {
  const recorded = JSON.parse(record) as Recorded;
  if (recorded.cannotReplay !== null) {
    throw new Error(`replay: cannot replay this record: ${recorded.cannotReplay}`);
  }
  const outcomes = declaredOutcomes(definitions);
  const undeclared = [...new Set(undeclaredIn(recorded, outcomes))];
  if (undeclared.length > 0) {
    throw new Error(
      `replay: cannot replay this record: the definitions given declare no outcome ${undeclared.join(", ")}`,
    );
  }
  const named = namesOf(definitions);
  // The Items of a first object, built only when the decode meets a keyed set, so a record with none builds once.
  let firstObjectSets: Array<Items<any, unknown>> | undefined;
  const keyFunctionFor = (of: string) => {
    firstObjectSets ??= itemsBuiltBy(build);
    return sharedKeyFunction(
      of,
      firstObjectSets,
      "the object build returns must hold a keyed set of that definition in its initial states, " +
        "all of them built with one key function",
    );
  };
  const fakes = new Map<number, FakeValue>();
  const start = decode(recorded.start, named, fakes, keyFunctionFor) as NonNullable<FlowConfig["start"]>;
  // The recorded calls of each variant and kind, in the session's order: while the replay commits what the session did,
  // it makes the same calls in the same order, so each call takes the next one. A call sits in the step last dispatched
  // when the session told it, so a work's answer waits until the replay has sent that step: `sent` resolves once it
  // has, and a work answered right away would settle before an abort it answered.
  const queues = new Map<string, Array<[Call, Promise<void>]>>();
  const steps = recorded.steps.map((step): ReplayStep => {
    // assigned by the promise's executor, which runs at once
    let markSent!: () => void;
    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });
    for (const call of decode(step.calls, named, fakes, keyFunctionFor) as Call[]) {
      const queue = queues.get(`${call.kind} ${call.variant}`) ?? [];
      queue.push([call, sent]);
      queues.set(`${call.kind} ${call.variant}`, queue);
    }
    return {
      abort: step.abort,
      signal: step.signal,
      payload: decode(step.payload, named, fakes, keyFunctionFor),
      markSent,
    };
  });
  // The open call of each background handler on each node, by `<handler id> at <path>`: it takes the answer of the
  // record's step that names them when the replay reaches that step.
  const backgroundCalls = new Map<string, HeldCall>();
  using world = new DisposableStack();
  onFirstDispatch(world, (target) => world.use(answerFromRecord(target, queues, backgroundCalls)));
  using recording = recordSessions();
  const clock = new TestClock();
  const target = build({ start, timers: clock });
  // disposed when this returns, before the stack undoes what it took before this line: the stand-ins
  world.defer(() => disposeFlow(target));
  const made = (JSON.parse(recording.record(target)) as Recorded).steps.length;
  for (const step of steps.slice(0, made)) {
    step.markSent();
  }
  let replayed: string;
  {
    // Asked for before the clock moves, so the replay is first in line for the lock. A transition the build started
    // holds the lock back until it ends, which the clock's moves bring about.
    const taking = lock(target);
    await settle(clock, sync(target));
    await using send = await taking;
    await sendSteps(steps.slice(made), target, send, clock, outcomes, backgroundCalls);
    await settle(clock, sync(target));
    // Read while the lock is held: a send of the object's own that waited for the lock is not in it.
    replayed = recording.record(target);
  }
  // What the object queued behind the lock runs now, to its end, a transition it declares included, before the
  // dispose: a send to a disposed flow is refused, and a transition pending at the dispose is cut.
  await settle(clock, settled(target));
  return { differences: differences(recorded, JSON.parse(replayed) as Recorded), replayed };
}
/** A record's step as the replay sends it: `markSent` tells the calls recorded in it that it was sent. */
type ReplayStep = { abort: boolean; signal: string; payload: unknown; markSent: () => void };
/**
 * Sends `steps` in order through `send`, the replay's lock on `target`, each once the steps before it settled (see
 * settle): a step that holds a background handler's answer is not sent but answers that handler's open call in
 * `backgroundCalls`. `deadlines` are the declared outcomes, each with a timedOut's deadline (see declaredOutcomes).
 */
async function sendSteps(
  steps: ReplayStep[],
  target: object,
  send: DispatchFn,
  clock: TestClock,
  deadlines: Map<string, number | undefined>,
  backgroundCalls: Map<string, HeldCall>,
): Promise<void> {
  for (const step of steps) {
    // An abort was sent while the transition it aborts was pending: only what is due now runs before it, the
    // answers given to the step before it among them.
    await (step.abort ? clock.idle() : settle(clock, sync(target)));
    const { handler, path, outcome, data } = step.payload as {
      handler?: string;
      path?: string;
      outcome?: string;
      data?: unknown;
    };
    if (step.signal === `${handler}:${outcome}`) {
      // A background handler's answer, a step of its own: its open call on the node the step names answers it now.
      // With no call open there, the replay went another way, and the step is left to the differences.
      const call = backgroundCalls.get(`${handler} at ${path}`);
      backgroundCalls.delete(`${handler} at ${path}`);
      // The outcome is declared: a record that names one its handler does not declare was refused before the build.
      const deadline = deadlines.get(step.signal);
      if (call !== undefined && deadline === undefined) {
        // An outcome without a factory is a threw: a timedOut is taken below, and a name the handler does not declare
        // was refused before the build. The call rejects with the recorded error, and the engine answers the threw
        // again.
        call.settle(
          (call.answer[outcome as string] ?? (() => Promise.reject((data as { error: unknown }).error)))(data),
        );
      } else if (call !== undefined) {
        // A timedOut, which its declaration tells by its deadline: the engine answers it on the background handler's
        // own timer and aborts its signal then, which the clock reaches as it moves from one timer to the next.
        await advanceUntil(clock, () => call.signal.aborted);
      }
    } else {
      // a factory made here gives the signal its name, by which its rows are found
      send(defineSignal<Record<string, unknown>>(step.signal)(step.payload as Step["payload"]), { abort: step.abort });
    }
    step.markSent();
  }
}
/**
 * Moves `clock` from one timer to the next, each move after what is due ran, until `ended` resolves: the engine's
 * `sync(target)`, no transition pending, or its `settled(target)`, nothing left to deliver and the locks asked for
 * served. So a pending transition ends by its timeout, or an accepted abort by the end of its wait, as their timers
 * say, and no real time passes for the simulated time moved. A flow on other timers sets none on `clock` and ends on
 * its own time, which this waits for.
 */
async function settle(clock: TestClock, ended: Promise<void>): Promise<void> {
  let pending = true;
  void ended.then(() => {
    pending = false;
  });
  await clock.idle(); // the stand-ins' answers settle on microtasks, which idle runs before it returns
  await advanceUntil(clock, () => !pending);
  await ended;
}
/**
 * What each name in a record, a print or a list of handlers names: each definition of `definitions` and of what
 * their `.holds()` declare (see declaredTree) by its name, and each variant by its id "<state>.<variant>", since a
 * definition's own enumerable values are its variants and the string form of each is that name or id. The function it
 * returns throws for a name that none of them has.
 */
function namesOf(definitions: Parameters<typeof listStates>[0]): (name: string) => any {
  const byName = new Map<string, unknown>(
    [...declaredTree(definitions)]
      .flatMap((definition) => [definition, ...Object.values(definition)])
      .map((named) => [String(named), named]),
  );
  // `any`: whether a name is a definition's or a variant's is known only from where it is read
  return (name) => {
    if (!byName.has(name)) {
      throw new Error(`${name} is named, which the definitions given do not hold`);
    }
    return byName.get(name);
  };
}

/**
 * The value `print`, one canonical print (docs/canonical-print.md; printStates and printValue write it), holds, as a
 * flow takes it: a state rebuilt by its variant in `definitions` (the definitions the flow is applied with, and those
 * their `.holds()` declare), an Items as its definition's, a variant as the one named, an Error as a new Error of its
 * name and message, and each boxed or referenced value a new fake value, one per number, in a box of the kind
 * written. Plain JSON is a print of itself, except for a key that starts with "$", which the print writes with one
 * more and this reads back with one less. A print holds no key function, so a keyed set is rebuilt with the key
 * function of the keyed sets of its definition in `sets`; a print with no keyed set needs none.
 * @throws Error naming a variant or a definition the print names that neither `definitions` nor what they hold has;
 *   or naming the definition of a keyed set of which `sets` holds no keyed set, or keyed sets with different key
 *   functions, or one whose key function files an item elsewhere than the print has it
 */
export function parsePrint(
  print: string,
  definitions: Parameters<typeof listStates>[0],
  sets: ReadonlyArray<Items<any, unknown>> = [],
): any {
  const named = namesOf(definitions);
  const keyFunctionFor = (of: string) =>
    sharedKeyFunction(
      of,
      sets,
      "pass parsePrint a keyed set of that definition as its third argument, or several built with one key function",
    );
  return decode(JSON.parse(print), named, new Map(), keyFunctionFor);
}

/**
 * The one key function of the keyed sets of the definition named `of` in `sets`. A print holds no key function, so a
 * keyed set of it is rebuilt with this one; it throws, naming the definition and ending in `advice`, when `sets` holds
 * no keyed set of it, or keyed sets of it with different key functions.
 */
function sharedKeyFunction(
  of: string,
  sets: ReadonlyArray<Items<any, unknown>>,
  advice: string,
): NonNullable<Items<any, unknown>["key"]> {
  const [key, ...others] = new Set(
    sets.filter((set) => set.key !== undefined && String(definitionOf(set)) === of).map((set) => set.key),
  );
  if (key === undefined) {
    throw new Error(
      `${of}: a keyed set of it is rebuilt, and no keyed set of it is found to take its key function from; ${advice}`,
    );
  }
  if (others.length > 0) {
    throw new Error(
      `${of}: a keyed set of it is rebuilt, and the keyed sets of it found have different key functions; ${advice}`,
    );
  }
  return key;
}

/**
 * Every Items the states of a new object of `build` hold, at any depth. The object is built with no start, every
 * declared handler standing in (see handlersOff) and a clock of its own that never moves, and is disposed before this
 * returns, so only its constructor runs.
 */
function itemsBuiltBy(build: Build): Array<Items<any, unknown>> {
  using _off = handlersOff();
  const target = build({ timers: new TestClock() });
  const held = Object.values(statesOf(target)).flatMap(itemsIn);
  disposeFlow(target);
  return held;
}
/** Every Items `value` is or holds: an Items and those its items hold, a state's in its props, at any depth. */
function itemsIn(value: unknown): Array<Items<any, unknown>> {
  if (value instanceof Items) {
    return [value, ...[...value.values()].flatMap(itemsIn)];
  }
  return isState(value) ? Object.values(value).flatMap(itemsIn) : [];
}

/**
 * `value`, a part of a parsed record, as the flow takes it (docs/session-record.md); `named` gives what a name in it
 * names, and `keyFunctionFor` the key function a keyed set of the definition a name names is rebuilt with (see
 * sharedKeyFunction).
 */
function decode(
  value: unknown,
  named: (name: string) => any,
  fakes: Map<number, FakeValue>,
  keyFunctionFor: (of: string) => NonNullable<Items<any, unknown>["key"]>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => decode(item, named, fakes, keyFunctionFor));
  }
  // null, a boolean, a number or a string: Object() wraps a primitive in a new object and returns an object as it is
  if (Object(value) !== value) {
    return value;
  }
  const x = value as Record<string, any>;
  // A form's tag is its first key: the print writes it first, and a key of the data that starts with "$" is written
  // with one more "$", so it is never a tag.
  switch (Object.keys(x)[0]) {
    case "$number":
      return Number(x.$number);
    case "$bigint":
      return BigInt(x.$bigint);
    case "$undefined":
      return undefined;
    case "$error":
      return Object.assign(new Error(x.$error.message), { name: x.$error.name });
    case "$box":
      return Box.of(decode({ $ref: x.$box }, named, fakes, keyFunctionFor));
    case "$disposableBox":
      return DisposableBox.of(decode({ $ref: x.$disposableBox }, named, fakes, keyFunctionFor) as FakeValue);
    case "$variant":
      return named(x.$variant);
    case "$ref": {
      const fake = fakes.get(x.$ref) ?? new FakeValue();
      fakes.set(x.$ref, fake);
      return fake;
    }
    case "$map":
      return new FrozenMap(decode(x.$map, named, fakes, keyFunctionFor) as Array<[unknown, unknown]>);
    case "$set":
      return new FrozenSet(decode(x.$set, named, fakes, keyFunctionFor) as unknown[]);
    case "$state":
      return named(x.$state)(decode(x.props, named, fakes, keyFunctionFor));
    case "$items": {
      const entries = decode(x.$items, named, fakes, keyFunctionFor) as Array<[unknown, StateInstance]>;
      if (x.keyed === true) {
        const empty: Items<any, unknown> = named(x.of).items({ key: keyFunctionFor(x.of) });
        const set = entries.reduce((items, [, item]) => items.with(item), empty);
        // The key function found may not be the one the set was built with, which a print cannot hold: a different one
        // files some item elsewhere than the print has it.
        const misfiled = entries.find(([key, item]) => set.get(key) !== item);
        if (misfiled !== undefined) {
          throw new Error(
            `${x.of}: a keyed set of it is rebuilt, and the key function found does not file the item printed under ` +
              `${String(misfiled[0])} there: the printed set was built with another`,
          );
        }
        return set;
      }
      // A print without the keyed mark is a map.
      const empty: Items<any, unknown> = named(x.of).items();
      return entries.reduce((items, [key, item]) => items.with(key, item), empty);
    }
  }
  // An object of data: a key the print wrote with one more "$" gets its own back.
  return Object.fromEntries(
    Object.entries(x).map(([key, held]) => [
      key.startsWith("$$") ? key.slice(1) : key,
      decode(held, named, fakes, keyFunctionFor),
    ]),
  );
}
/**
 * Each outcome that a definition of `definitions`, or one their `.holds()` name, declares (see listStates), as a
 * record names it: a background handler's answer by its step's signal, "<handler id>:<outcome>", and an answer inside
 * a step by its call, "<moment> <state>.<variant>:<outcome>"; with a timedOut's deadline, undefined for any other.
 */
function declaredOutcomes(definitions: Parameters<typeof listStates>[0]): Map<string, number | undefined> {
  const handlers = listStates(definitions).flatMap((definition) =>
    definition.variants.flatMap((variant) =>
      variant.handlers.map((handler) => ({ ...handler, variant: `${definition.name}.${variant.name}` })),
    ),
  );
  return new Map(
    handlers.flatMap(({ id, on, variant, outcomes }) =>
      outcomes.flatMap(({ name, timeoutMs }) => [
        [`${id}:${name}`, timeoutMs] as const,
        [`${on} ${variant}:${name}`, timeoutMs] as const,
      ]),
    ),
  );
}
/** The outcomes `recorded` names, as declaredOutcomes names them, that `declared` does not hold: a background
 * handler's answers and the outcomes declared handlers answered inside a step. */
function undeclaredIn(recorded: Recorded, declared: Map<string, number | undefined>): string[] {
  return recorded.steps.flatMap((step) => {
    const { handler, outcome } = step.payload as { handler?: string; outcome?: string };
    const answers = step.signal === `${handler}:${outcome}` ? [step.signal] : [];
    const calls = step.calls.flatMap(({ kind, variant, outcome: given }) =>
      given !== null && "outcome" in given ? [`${kind} ${variant}:${given.outcome}`] : [],
    );
    return [...answers, ...calls].filter((name) => !declared.has(name));
  });
}
/**
 * Stands in for every handler `target`'s flow declares (see replaceHandlers), answering from the record: the n-th call
 * of a variant and moment gets the n-th outcome recorded for them, by the outcome's name, null as noOutcome, an Error
 * as its throw, an unsettled work and a transition handler's timedOut as no answer; a transition handler's only once
 * the replay sent the step its recorded call is in. A call with none left answers as an unscripted dummy does (see
 * dummies): the replay went another way than the session. A background handler's call waits in `backgroundCalls`, under
 * its handler and node, for the step that holds its answer; a later call of it on the node takes the place of one whose
 * run the engine dropped.
 */
function answerFromRecord(
  target: object,
  queues: Map<string, Array<[Call, Promise<void>]>>,
  backgroundCalls: Map<string, HeldCall>,
): Disposable {
  return replaceHandlers(target, (handler, { on, path }) => (_args, tools) => {
    const { answer } = tools as { readonly answer: Factories };
    if (on === "background") {
      const { signal } = tools as { readonly signal: AbortSignal };
      return new Promise((settle) => backgroundCalls.set(`${handler.id} at ${path}`, { answer, signal, settle }));
    }
    // A handler's id is "<state>.<variant>.<name>", and a call is recorded under its variant's.
    const variant = handler.id.slice(0, handler.id.lastIndexOf("."));
    const next = queues.get(`${on} ${variant}`)?.shift();
    if (next === undefined) {
      return answersLater(on) ? new Promise(() => {}) : noOutcome;
    }
    const [{ outcome }, sent] = next;
    // The outcome the handler answered, by its name, or none; or what it gave that answered none.
    const given = () => {
      if (outcome === null) {
        return noOutcome;
      }
      // A transition handler's timedOut has no factory: the engine answers it again on the handler's own timer, so the
      // call waits, as an unsettled work does.
      return "outcome" in outcome
        ? ((answer[outcome.outcome] ?? (() => new Promise(() => {}))) as (data: unknown) => unknown)(outcome.data)
        : unanswered(outcome);
    };
    return answersLater(on) ? sent.then(given) : given();
  });
}
/**
 * What a recorded call that answered no outcome gave the flow: for an unsettled work, a promise that never settles; for
 * an Error, its throw.
 */
function unanswered(outcome: Exclude<NonNullable<Call["outcome"]>, { outcome: string }>): Promise<never> {
  if ("unsettled" in outcome) {
    return new Promise(() => {});
  }
  throw Object.assign(new Error(outcome.error.message), { name: outcome.error.name });
}
/** Each part where `replayed` differs from `recorded`, with both sides as JSON. */
function differences(recorded: Recorded, replayed: Recorded): string[] {
  const found: string[] = [];
  const compare = (where: string, was: unknown, is: unknown): void => {
    const [before, now] = [JSON.stringify(was), JSON.stringify(is)];
    if (before !== now) {
      found.push(`${where}:\n  recorded ${before}\n  replayed ${now}`);
    }
  };
  compare("start", recorded.start, replayed.start);
  for (let i = 0; i < Math.max(recorded.steps.length, replayed.steps.length); i++) {
    compare(`step ${i}`, recorded.steps[i], replayed.steps[i]);
  }
  compare("stop", recorded.stop, replayed.stop);
  return found;
}
