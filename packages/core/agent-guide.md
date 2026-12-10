# StateFlow: a guide for coding agents

This file ships inside `@state-flow/core` and describes the version it ships with. Most exports carry their contract in the doc comment on their declaration, in the declaration file of the module that defines it (`dist/*.d.ts`; `dist/index.d.ts` only re-exports); read those where this guide is short. Some have none; for those, the type is the contract. Every rule below says why it holds.

## The model

A state file says what a thing is, what it can be and what happens to it. Its rows decide, purely and synchronously, what an instance becomes for a signal the application sends, a fact the world reports or an outcome a handler answers. Its flows declare each variant's handlers by name, each with the moment it runs at, the arguments it gets and the outcomes it may answer; a handler applies the decision to the world and answers one of those outcomes, and data from the world reaches props only as an outcome a row takes. So the whole logic of a product runs, and is tested, on dummies of its handlers before any real handler exists; the real handlers come last. Write a product in that order: the state file, its logic test on the tools' dummies, the class that sends to it, the real handlers and their test on a fake world.

## A complete example

A small microphone of its own, smaller than the README's and built to show what the rules below name: open asks the user under the lock (a declared transition), then opens the stream in the background, which may time out; mute, which only a live microphone takes, is applied by an update handler; the browser ending the track is a fact. The state file:

```typescript
// mic.state.ts
import { type DisposableBox, defineFact, defineFlow, defineSignal, defineState } from "@state-flow/core";
import { isIn, ok, rejected, StateResult, timedOut } from "@state-flow/core";

/** The browser's stream: disposing it stops the track. */
export type Stream = Disposable & { setMuted(muted: boolean): void };

type MicProps = { deviceId: string; stream: DisposableBox<Stream> | null; muted: boolean; error: string | null };

export const micSignals = {
  open: defineSignal<{ deviceId: string }>("open"),
  mute: defineSignal<{ muted: boolean }>("mute"),
  close: defineSignal("close"),
};
/** The browser ended the track; the code that holds the track sends it through the lock. */
export const micFacts = { streamEnded: defineFact("streamEnded") };

export const mic = defineState<MicProps>()
  .name("mic")
  .signals(micSignals)
  .facts(micFacts)
  .variant("off", { initial: true })
  .variant("asking", { transitional: true }) // the temp while the user is asked
  .variant("opening", { async: true }) // entered only as the next of a transition, whose work is `ask`
  .variant("live")
  .variant("failed")
  .events({
    failed: (before, after) => (isIn(after, "failed") && !isIn(before, "failed") ? { error: after.error } : undefined),
  })
  .build();

const off = (m: MicProps) => mic.off({ ...m, stream: null });
// A new stream opens unmuted.
const open = (m: MicProps, { deviceId }: { deviceId: string }) =>
  StateResult.transition(mic.opening({ ...m, deviceId, muted: false, error: null }), mic.asking(m), mic.failed(m), {
    timeoutMs: 30_000,
  });

defineFlow(mic.off, { signals: { open } });
defineFlow(mic.asking, { signals: { close: off } }); // the abort row
export const micOpening = defineFlow(mic.opening, {
  signals: { close: off },
  handlers: {
    ask: {
      on: "transition",
      args: (m) => ({ deviceId: m.deviceId }),
      outcomes: { allowed: ok(), denied: rejected() },
    },
    openStream: {
      on: "background",
      args: (m) => ({ deviceId: m.deviceId }),
      outcomes: {
        gotStream: ok<{ stream: DisposableBox<Stream> }>().row((m, { stream }) => mic.live({ ...m, stream })),
        slow: timedOut(5000).row((m) => mic.failed({ ...m, error: "the browser did not open the stream in time" })),
      },
    },
  },
});
export const micLive = defineFlow(mic.live, {
  signals: { close: off, mute: (m, { muted }) => ({ ...m, muted }) },
  facts: { streamEnded: (m) => mic.failed({ ...m, stream: null, error: "the track ended" }) },
  handlers: {
    // Props are one type for every variant; live always holds the stream gotStream put in, hence the cast.
    applyMute: {
      on: "update",
      args: (m) => ({ stream: m.stream as DisposableBox<Stream>, muted: m.muted }),
      outcomes: { applied: ok() },
    },
  },
});
defineFlow(mic.failed, {
  signals: { open },
  failure: (m, { reason }) => ({ ...m, error: reason ?? null }),
});
```

The class. Its constructor takes the registration of the handlers, none in a logic test, and the flow's config, which a test and the tools pass, and gives both to `applyFlow`:

```typescript
// mic.ts
import { applyFlow, dispatch, type FlowConfig, type InstanceOf, lock, type Result } from "@state-flow/core";
import type { Signal, StateManager } from "@state-flow/core";
import { mic, micSignals } from "./mic.state";

export class Microphone {
  /** applyFlow finds the field by the state's name and puts each new instance here. */
  mic: InstanceOf<typeof mic> = mic.off({ deviceId: "", stream: null, muted: false, error: null });

  constructor(handlers: (sm: StateManager) => void, config?: FlowConfig) {
    applyFlow(this, [mic], handlers, config);
  }

  /** Resolves once the microphone is live or failed, or the open was aborted. */
  async open(deviceId: string): Promise<Result> {
    return (await this.#send(micSignals.open({ deviceId }))).done();
  }

  async mute(muted: boolean): Promise<Result> {
    return this.#send(micSignals.mute({ muted }));
  }

  /** Closes from outside the lock, so it aborts an open whose user is still being asked. */
  close(): Promise<Result> {
    return dispatch(this, micSignals.close(), { abort: true }).done();
  }

  /** Sends under the lock. The lock's release waits for the transition the send started, so the lock is held while
   * the user is asked (close() aborts from outside it) and free while the stream opens. */
  async #send(signal: Signal): Promise<Result> {
    await using send = await lock(this);
    return send(signal);
  }
}
```

Its logic test, on dummies, with no handler written:

```typescript
// mic.test.ts
import { isIn, ResultKind } from "@state-flow/core";
import { dummies, standInBox, TestClock } from "@state-flow/tools";
import { expect, it } from "vitest";
import { Microphone } from "./mic";
import { mic, micLive, micOpening, type Stream } from "./mic.state";

const { ask, openStream } = micOpening;

it("open asks, then opens the stream in the background; mute reaches the track", async () => {
  const m = new Microphone(() => {}, { timers: new TestClock() });
  using world = dummies(m);
  const stream = standInBox<Stream>("stream");
  world.answer(ask, (_args, answer) => answer.allowed());
  world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));

  expect((await m.mute(true)).kind).toBe(ResultKind.Ignored); // only a live microphone takes mute
  await m.open("usb");
  await m.mute(true);
  expect(isIn(m.mic, "live")).toBe(true);
  expect(world.calls(micLive.applyMute)).toEqual([{ stream, muted: true }]);
});

it("close while the user is asked aborts the open", async () => {
  const clock = new TestClock();
  const m = new Microphone(() => {}, { timers: clock });
  using world = dummies(m); // ask's call stays open
  const opening = m.open("usb");
  await clock.idle();

  const closing = m.close();
  const [call] = world.pending(ask);
  call.resolve((answer) => answer.allowed()); // ends the abort's wait; the answer is dropped
  expect((await closing).kind).toBe(ResultKind.OK);
  expect((await opening).message).toBe("aborted by close");
  expect(isIn(m.mic, "off")).toBe(true);
});
```

## The state file

- `defineState<Props>().name(...).signals({...}).facts({...}).holds({...}).variant(...).events({...}).build()`, then `defineFlow(state.variant, { signals, facts, handlers, takes, failure })` once per variant (SF093): one object holds every row and every handler of a variant, so a reader finds what the variant does in one place. `handlers` declares the variant's handlers, each outcome with its row; `takes` holds the rows of other states' outcomes; `failure` the row of a failed step. defineFlow returns the refs of the handlers it declares: keep them as `export const <state><Variant> = defineFlow(...)`; a flow that declares none is called without keeping its result.
- A signal (`defineSignal`) is what the application asks for, a fact (`defineFact`) what the world reports: the engine takes both alike, and the log names which it was. `.signals()` compiles only with signals and `.facts()` only with facts. A fact is sent through the lock like a signal, by the code the world calls, such as a callback a handler set.
- A row returns props (the node keeps its variant), an instance of its own state (another variant's factory moves the node; its own variant's factory keeps it there, as an update), or a `StateResult`: `ok(next, failed?)`, `transition(next, temp, failed, options?)`, `call("<handler>", args)`, `ignored(reason)`, `rejected(reason)`, `error(error)`. Anything else, a promise included, is an Error result: rows are synchronous. A variant with no row for a message changes nothing; when no node of the flow has one, the send is Ignored (SF064).
- A row reads only its arguments: the instance, the payload, and its `ctx` (`ctx.read("<state>")` for another top-level state, typed when the state is defined `defineState<Props, Defs>()`; `ctx.parent` and `ctx.key` for a nested node). Every row of one message runs on the snapshot from before it, so their verdicts merge; a rejection from any of them refuses the whole step.
- Never read the clock, randomness or anything outside the arguments, never `deref()` a `Box` (SF001), never send (SF015): the same input must give the same answer, which is what lets a test run the logic alone.
- Name no variant `events`, which the definition's events take, nor `items`, `name`, `length`, `caller` or `arguments`, which the definition, a function, has already (SF091; a literal name does not compile).
- Put a live resource into props only in a `Box`, or in a `DisposableBox`, which the engine disposes once no committed state holds it; props are deep-frozen (SF078).
- Declare the props that hold nested states, `.holds({ <prop>: state })`: each is a prop typed as an instance of that state, null or its `Items` (or `.holds()` does not compile), and an instance or `Items` in any other prop throws when the instance is built (SF102), also in a state with no `.holds()`. So a tool lists a flow's whole tree from the definitions. `state.items()` makes an empty map, whose `with(key, item)` puts an item under a key; `state.items({ key: (item) => item.id })` an empty keyed set, whose `with(item)` files the item under its key. A map's `with(item)` throws (SF002), and so does a keyed set's `with(key, item)` (SF003). A key already taken keeps its place, a new one goes last, and `without(key)` removes one; an `Items` is immutable and reads as a `ReadonlyMap` (`get`, `has`, `size`, iteration) in insertion order. A state that holds itself, directly or through other states, names it by a function, `.holds({ children: () => folder })`, and has its type written out. A prop that holds one of several states names them in a list, `.holds({ driver: [webrtcDriver, hlsDriver] })` (or `() => [...]`): it is typed as an instance of one of them or null, never an `Items`, and a row that puts in an instance of another listed state exits the old node and enters the new one. The nodes the old one held are compared by position, as under a change of variant: one whose instance stays the same carries on.
- A move that must wait for the world under the lock is a declared transition, `StateResult.transition(next, temp, failed, options?)`: `temp` commits at once, the transition handlers of the `{ async: true }` variant that `next` enters do the work, then `next` or `failed` commits. Each handler of the work has exactly one bound: its own `timedOut(ms)` when it declares one, and the transition's `timeoutMs` (default 500 ms) when it declares none. A handler late past its `timedOut` ends the transition at its failed with that outcome; one late past `timeoutMs` ends it as a timeout (SF035), with no outcome. Work that must not hold the lock is a background handler. Several rows of one message, a parent's and its child's included, may each declare a transition: each ends at its own end.
- A variant takes another state's outcome under `takes: [{ from: () => [<state><Variant>.<handler>], rows: { <outcome>: (s, data, ctx) => ... } }]`: one row per outcome name, which takes that outcome of every handler `from` lists, its data typed as the union of theirs. `from` is a function: the engine calls it at `applyFlow`, once every module has loaded, or at the first send that reaches a flow defined after it, so the refs are read only then; a list of refs shared by several entries is a tuple written `as const`. A row may take only what a handler hands on: every outcome of a background handler, and the ok outcome with data of an enter, update or transition handler; a refusal reaches the failed state's `failure` row instead. A taken row returns the next instance or props only (SF056), and one variant takes one handler's outcome once (SF105). A node of the handler's own state in another variant takes it too when its `takes` names the handler. A row that names a handler of a state the target never holds compiles and never runs. Two flows that take each other's outcomes need a written type on one of them, as two consts that name each other do.
- Tell the application what happened through events declared on the state, `.events({ <name>: (before, after, ctx) => payload | undefined })`. The engine decides them at a commit made while no lock is held or being taken, at a declared transition's temp step and at the step that ends it, and at a lock's release, comparing the states of the last such point with the committed ones: a node changed twice under one lock tells once, and a variant entered and left between two points tells nothing. A nested state's events run once per node that changed. `before` is undefined for a nested node that did not exist at the last point and `after` for one that was removed; a top-level state's are always instances, and `isIn(undefined, ...)` is false. Where a position now holds an instance of another listed state, the old node ended and a new one began: the old state's builders get `(old, undefined)`, then the new one's `(undefined, next)`.

## Declared handlers

- A variant's handlers are declared in its defineFlow, `handlers: { <name>: { on, args, outcomes } }`, and two handlers anywhere may declare outcomes of one name. `args` builds the arguments from the node's instance and a row's ctx, under a row's rules (nothing outside its arguments, no `deref()`, no send), so a handler gets only what it needs; an exit handler's builder gets the instance its node leaves and a ctx on the states it leaves, so it reads the other states and its parent as they were, even where the same step changes them; a background handler's builder gets `(instance, { key })`, the node's key in its parent's `Items` and no other state. An update handler's builder runs in every step that leaves its node in the variant, so one that throws refuses every step, and a failed step commits with its Error: it reads a value another state may not hold as nullable. Props are one type for every variant, so a builder that reads a prop only its variant sets, such as a stream an outcome put in, narrows it with a cast and a comment that says why it holds there where a row guarantees the value, as the example's `applyMute` does (only `gotStream` enters `live`); where the handler can meet the value missing, it takes the nullable value and declares an outcome for that. `outcomes` lists what it may answer: `ok`, `ignored` or `rejected`, each with the type of its data, `rejected<{ name: string }>()`, and a comment where its name does not say what it means, and for a background or transition handler `timedOut(ms)`, which the engine answers; it compiles on no other handler, a transition handler's takes no row, and its `ms` takes what a transition's `timeoutMs` takes (SF076). A background handler may also declare `threw()`, which the engine answers when its run fails; it compiles on no other handler. An outcome with data may take its string form, `ok<{ id: string }>(({ id }) => id)`, or with no type argument `ok(({ id }: { id: string }) => id)`, whose data is typed by the form's parameter. A transition handler on a variant that is not `{ async: true }` does not compile, and its builder's parameter is reported as implicitly `any` as well.
- An outcome carries its row, `ok<D>().row((state, data, ctx) => ...)`, typed with no annotation: `state` is the node's props, `data` the declaration's `D`. By moment: an ok outcome with data of an enter, update or transition handler needs a row, which folds the data into the node in the same step (a transition's at its end) and returns props or an instance of the node's variant; their other outcomes take none. Every outcome of a background handler may have one, which decides the outcome's step as a signal's row does, so it may move the node, declare a transition or ask for a call; one that carries data or refuses needs it, and an ok or ignored one without a row changes nothing. An exit, commit or call handler's outcomes take no row: they fold nowhere. A missing row or a row where none is allowed is a type error at the outcome, and until it is fixed the flow's refs lose their types, so the handlers file reports errors of its own; fix the state file first. A declaration is a value: `.row()` returns a new one, so outcomes shared by several handlers take a different row in each.
- The moment, `on`, says when it runs and what a refusal does there:
  - `exit`, `update`, `enter`, then `call`, in that order, inside a step and before its commit, with the lock held: they answer at once, and a promise is an Error (SF050). A rejected outcome or a throw refuses the step: nothing commits, or the failed its row named.
  - `update` runs in a step that leaves its node in the variant when the arguments its builder makes on the step's states differ from those it made on the states before, or the builder throws on the states before, which cannot show the two are the same; a change of the node, of a nested state below it or of another state the builder reads counts, and entering a variant is no update. Arguments are compared by value, as `equalAnswers: "value"` compares props (a primitive by SameValueZero, `===` except that `NaN` equals `NaN`, a Box by `===` on what it wraps, so two boxes of `NaN` differ, a `FrozenSet` by its elements, a `FrozenMap` by its keys and equal values, an array or a plain record key by key, a nested state's instance, an `Items` or any other class instance only when it is the same object), so a fresh object of equal values is no change.
  - A value of another state reaches a background handler through the node's props: a row of the node takes it. What an outcome's fold puts into the node or below it is a change like a row's answer: a further round of the same step runs every update handler whose arguments it changed, of that node, of the nodes above it or of a node of another state whose builder reads it, the handler that answered included when its builder reads what its row wrote, and a running background handler restarts. The step commits once a round folds nothing and no state answers; after 100 rounds that still change arguments, as when a row changes on every answer what its handler's builder reads (a list it appends to, a counter), it is refused (SF104), and a failed step commits with that error. When another state takes the outcome of a handler whose builder reads what its own row writes, the handler's second answer is refused (SF030): keep what the row writes out of the arguments. A state that takes the outcome of an update handler whose builder reads that state is refused (SF030) in every step that changes what the builder reads of it, as that step already decides the state.
  - `call` runs when a row answers `StateResult.call("<name>", args)`, by the name of a call handler, declared `args: passedByCaller<Args>()`, of the row's own flow: the node stays as it is. A row of a signal, a fact or a background outcome may ask for one, a function written above the flow that a row uses included; the compiler checks the name and the arguments where the function is used as a row, and reports a wrong call in a background outcome's row at the handler's key. Its outcomes carry no data, so it folds nothing; a dispatch whose answers are calls only is OK.
  - `commit` runs right after a step that entered its variant committed; it answers ok or ignored without data, cannot refuse, and its promise is not awaited.
  - `transition`, declared only on an `{ async: true }` variant, is the work of a transition whose next enters it: it answers by a promise (SF052) while the lock stays held and the temp holds. A rejected outcome, a throw or the timeout ends the transition in its failed.
  - `background` starts once the step that entered its variant committed, with the lock free, and answers at once or by a promise; its answer is a step of its own, which the outcome's row decides, so it may move the node. A throw, a rejection, an answer no factory made or a builder's throw is answered by its `threw()`, whose row gets `{ error }`; without one it is recorded as `error` and changes nothing. It does not start for an initial or `start` instance, which no step entered. A step that changes its arguments before it answered, compared as an update handler's are, aborts it and starts it again (SF101); leaving the variant aborts it (SF096). A late answer is dropped and its boxes disposed; one that was waiting for its turn when its run ended is Ignored (SF095).
- Register each implementation once per target, in `applyFlow`'s setup, by the handler's ref: `sm.implement(<state><Variant>.<name>, ({ ...args }, { answer, signal }) => answer.<outcome>(data))`, typed from the declaration (`Implementation<typeof ref>`); a second registration throws (SF094). Every handler the flow declares, nested states' included, needs one: the target's first send throws, naming each that has none (SF103).
- Answer only through the factories `answer` holds: a value no factory of that handler made, another handler's outcome included, is an Error at that moment (SF053), as a throw is.
- A refused step's failed gets `{ kind, reason, error, handler, outcome, data }` through its flow's `failure` row, `handler` being the id of the handler that refused or threw: decide from `handler`, `outcome` and `data`, never from the reason's text. `data` is untyped: name its type once, `type Refusal = { status: number }`, and use it in the declaration, `rejected<Refusal>(...)`, and in the cast. The step into failed always commits: its own handlers cannot stop it, and their refusals make its result an Error (SF029). A background handler's rejected outcome refuses nothing by itself: its row says what it means.
- A handler never chooses a state, and never sends to or disposes its own target synchronously (SF016, SF043): a follow-up on the same target is another row's answer to the same message; a fact from the world later is sent through the lock.
- An exit handler runs in every step that leaves its variant, a refused step included, so it may run twice for one instance. Release what must be released once in a commit delegate, `answer.<outcome>().onCommit(release)`, which runs only when the step commits, or hold the resource in a `DisposableBox`.
- The `signal` an enter, update or call handler gets aborts when its step does not commit: release there what the call made. A transition handler's aborts on a timeout, an abort, a failed end or `disposeFlow`; a background handler's when its answer will not be taken. An exit or commit handler gets none: it releases, and makes nothing.

## Testing

- Build the product as production does, with no handler registered, and stand in for every declared handler of its target with the tools' `using world = dummies(target)` before its first send. `world.answer(handler, (args, answer) => answer.<outcome>(data))` scripts a handler from then on, and the script of a transition or background handler may be async, to await another object before it answers; `world.pending(handler)` lists the open calls of a transition or background handler, each with its `resolve`; `world.calls(handler)` gives every call's arguments. A dummy stands in on its own target only, and its dispose makes the next send check again that every handler is set; a later `dummies()` or `replaceHandlers` on the target replaces it. A background handler's answer that `resolve` gives is taken in a step of its own after `resolve` returns: await `done()` of the send that started it.
- Unscripted, a handler that runs inside its step answers `noOutcome`: the step goes on, nothing folds and no record names it. A transition or background handler leaves its call open until the test resolves it, which is the world not answering yet; under `walk` a move may answer it. A script that throws is a handler that threw, and the engine checks a script's answer as it checks an implementation's.
- `standInBox<T>(name)` stands in for a world object a state holds, an outcome's data or a `start` instance's props: a `DisposableBox` that counts how often the engine disposed it, `box.deref().disposals`.
- `recordEvents(target, ...events)` records each payload the target delivers for those declared events, as `[the event's id, payload]`; payloads arrive on later turns of the flow's timers, so assert after `settled(target)`, or after the clock's `idle()` for a flow on a `TestClock`, on which `settled()` resolves only while the clock is driven.
- A tool that stands in itself uses the engine's `replaceHandlers(target, (handler, { on, path }) => implementation)`, per target. A stand-in may answer `noOutcome` to do nothing: an OK that names no outcome and folds nothing, at every moment (a transition's work counts as OK, a background handler ends with no step); no typed implementation can return it. The engine checks a stand-in's answer as it checks an implementation's: another handler's outcome is an Error (SF053). The tools' `handlersOff()` stands in this way, answering `noOutcome`, on every target sent to until its scope ends, except a target with dummies, which keeps them; dummies made after a target's first send in the scope replace its stand-in.
- Start a test in the middle of a session with `applyFlow(target, states, setup, { start: { <state>: instance } })` instead of sending the messages that lead there: nothing runs for a start, no handler, no background handler and no log entry.
- Control time through the flow's `timers` option, a `TestClock` of the tools (`advance(ms)`, `idle()`, `send(target, signal)`), never the wall clock: a transition's timeout, a background handler's `timedOut` and every delivery of events and subscribers go through it. Wait for them with `idle()`, not `settled()`.
- An accepted abort waits for the aborted work, no longer than the last bound of a handler of the work that has not answered. On dummies that work is an open call: resolve it (`world.pending(handler)`), which ends the wait while the engine drops the answer, or move the clock past that bound. Under `walk`, the walk answers it as the abort starts. The example's second case resolves it.
- Assert the result's kind, its outcome records (`result.outcomesOf(ref)`) and the state that committed, refusals included.
- A logic test cannot notice a real handler that answers otherwise than its script. Test the real handlers on a fake world, one case per outcome each declares, and run the tools' `checkOutcomes(definitions, { tsconfig })`, which lists each outcome the definitions declare that nothing answers, of kind `unanswered`: one an implementation never answers (`registered` names its `implement` call), and every outcome of a handler no `implement` call registers (`registered` is empty). An `implement` call whose handler it cannot read, inside a generic helper, is a finding of kind `unread`.
- These tools check a whole product. `checkOutcomes(definitions, { tsconfig })` is above; `drawStates(definitions, { tsconfig })` draws a Mermaid diagram of the states from the rows' code. `walk({ build, definitions, actions, samples, invariants, stepTime }, { depth, runs, runLength, seed })` drives new objects through every move, the declared handlers standing in, and checks each invariant. Its moves answer every outcome a transition handler declares and each background outcome a row takes, each that carries data with its name's sample in `samples`, fail a held background call for its `threw()`, and move the clock to a held transition's deadline; it answers such a call on dummies too, unless the build scripts the handler; `using sessions = recordSessions()` records every session until its scope ends, `sessions.record(target)` gives one as text, and `replay(record, definitions, build)` runs it again on a new object and lists every difference. `walk` and `replay` build their objects through the tools' `Build`, `(flow: FlowConfig & { timers: TestClock }) => target`, which gives the flow a start state and a clock: that is why the class takes the flow's config and passes it to `applyFlow`, as the example's does.
- A record holds no key function: when it holds a keyed set, `replay` first builds an object with no start, its handlers off, reads the key functions of the keyed sets its states hold and disposes it. So the object `build` returns holds a keyed set of each definition a record's keyed sets have, in its initial states and with one key function, or the replay throws naming the definition. `parsePrint(print, definitions, sets)` takes those keyed sets as its third argument.

## Sending and reading a result

- Send through the lock: `await using send = await lock(target)`, then `send(signal)`. Locks are served in the order asked for, the holder's sends queue behind a pending transition, and the release waits until none is pending. Take the lock outside any `try` that has a `catch`: `lock()` rejects only for a target that is no flow (SF007), a bug a catch meant for a refused send would hide. `dispatch(target, signal)` sends without a lock and throws under a held lock or a pending transition (SF018, SF019): it serves a synchronous teardown, a send before any lock, and `{ abort: true }` on a transition whose lock another caller holds. `tryLock(target)` takes the lock only when no lock is held and no declared transition is pending, and returns `null` otherwise, without waiting: it serves a periodic check, which must judge on the states as they are and skips a busy turn.
- An abort from outside the lock, `dispatch(target, signal, { abort: true })`, ends a transition while its lock is held. The aborted send's `done()` resolves at the abort's step, to Rejected `aborted by <signal>`, but its caller returns only at its lock's release, which waits until no transition is pending on the target: after the abort's step and any transition that step declared.
  - The abort runs the signal's rows on the committed snapshot, where each pending node holds its temp, so the temp's rows are the abort rows. It ends the transition of each pending node at or above a node its rows answer, and of each pending node they replace or remove.
  - It is refused, and every transition continues, when its rows refuse, fail or change nothing, when they answer for no pending transition, or while another abort runs (SF036 to SF039, SF098).
  - Accepted, it waits for the aborted work, no longer than the last bound of a handler of the work that has not answered, then commits its own step; its own `done()` resolves to that step's result, or to the end of a transition its row declared.
  - With nothing pending it is a plain dispatch, or Rejected (SF017) while another caller holds the lock.
- Every send returns a `Result`. `kind` is `OK`, `Ignored`, `InTransition`, `Rejected` or `Error`; `ResultKind[result.kind]` is its name. A send that declares a transition with work returns `InTransition` at once; with no work its next commits inside the send. `await result.done()` resolves to the merge of the send's own result, or the end(s) of the transitions it declared, with the result of each step that took an answer of a background handler its step or its transitions' ends started, so `await send(signal).done()` fits every send.
- `result.outcomes`, and `outcomesOf(ref)` for one handler, are the records of the outcomes the send's handlers answered: on the send's result those of its step, on `done()`'s also each end's and each background answer's. The engine writes two kinds of record itself: `error` (the handler threw or gave no outcome the engine could take and declares no `threw()`, or its transition ended without its answer) and `dropped` (a background handler that ended unanswered): tell them by `kind`, since a declaration may name an outcome `error`.
- `done()` awaited inside the lock that started a background handler resolves: the answer's step runs under that lock. Awaited under a later lock of the same target it never resolves, nor does `settled(target)` under the caller's own lock: release the lock first.
- Ignored is not silent success: no row took the message. A caller for whom anything except OK is an error says so with `.expect(ResultKind.OK)`, which throws for another kind. It checks the kind the result has at the call, and `done()` checks the final result: an `InTransition` result is checked at `done()` only, and a send that waits for background handlers is checked by its own kind at the call and again at `done()`. To check the final result too, write `await send(signal).expect(ResultKind.OK).done()`; a caller that must not wait for the background work drops `.done()` and still gets the throw of a refused step. A kind only the final result has is expected on it: `(await send(signal).done()).expect(ResultKind.Rejected)`.
- `result.message` is an Ignored or Rejected result's text, `result.error` an Error result's error (its `message` is then null, so a caller that reports why a send failed reads both), `result.code` the code below when the engine wrote the text, and `result.outcomeName` the declared outcome it reports. A handler's answer gives its result its message, the outcome's name then `: ` and the data's string form where one is declared, the name alone without a form, and its record the string form alone, `outcomesOf(ref)[i].reason`; the log line of a background handler's answer is `<handler id>:<outcome>{<data>}`, the data by its string form or else by `serializeDebug`, the bare name for an outcome without data. A log entry carries the result as data in `finalResultData` (`kind`, `message`, `errors`, `code`): read that, never parse `finalResult`.
- Hear a declared event with `listen(target, state.events.<name>, (payload, { path, key }) => ...)`. `subscribeFlow` serves a UI binding that must see every commit.

## Error codes

Every error the engine raises, and every refusal whose text it writes, has a code. An error's message ends with ` [SFnnn] <fix>`, and `StateFlowError.code` holds the code (`TransitionAborted` is a `StateFlowError`); a refusal keeps its text, and `Result.code` names its code. Look the code up here. In a message below, `<name>` stands for what the engine fills in.

<!-- Generated from src/error-codes.json by src/.tests/agent-guide.spec.ts; to regenerate, run `npx vitest run -u agent-guide` in packages/core. -->

**SF001** Cannot deref a Box inside a reducer; read it in a handler or in a listener of an event.
- Cause: A reducer called deref() on a Box. Reducers are pure, and a Box holds a live resource.
- Fix: Read the Box in a handler or in a listener of an event; give the reducer what it needs as payload or props.

**SF002** Items of <definition>: a map takes with(key, item)
- Cause: with() on Items that are a map got one argument.
- Fix: Call with(key, item) on a map of items.

**SF003** Items of <definition>: a keyed set takes with(item) and keys it itself
- Cause: with() on Items that are a keyed set got a key as well as the item.
- Fix: Call with(item); the set's key function gives the key.

**SF004** Items of <definition> take its instances only, not <value>
- Cause: with() got a value that is not an instance of the definition the Items were made of.
- Fix: Pass an instance of that definition, made by one of its variants.

**SF005** FrozenSet is immutable; build a new FrozenSet instead of mutating.
- Cause: add, delete or clear was called on a FrozenSet held in state props.
- Fix: Build a new FrozenSet with the change and return it in the next props.

**SF006** FrozenMap is immutable; build a new FrozenMap instead of mutating.
- Cause: set, delete or clear was called on a FrozenMap held in state props.
- Fix: Build a new FrozenMap with the change and return it in the next props.

**SF007** <target> doesn't contain state flows
- Cause: A flow call got an object applyFlow never ran on.
- Fix: Call applyFlow(target, states, initializer) on the object before using it.

**SF008** <flow> is disposed
- Cause: A call reached a flow after disposeFlow: an Error from dispatch, lock or a read, a Rejected result from the send of a lock taken before.
- Fix: Stop using the object after disposeFlow; make a new one.

**SF009** Incorrect state definition
- Cause: The states given to applyFlow hold something that is not a state definition.
- Fix: List only definitions made by defineState()...build().

**SF010** State object <name> not found
- Cause: The object given to applyFlow has no property named after one of its states.
- Fix: Give the object a property with the state's name holding its initial props.

**SF011** <path> starts in a transitional variant, which commits only as the temp of a declared transition
- Cause: The initial instance, or the one FlowConfig.start gives, holds a variant marked transitional.
- Fix: Start in a variant that is not transitional.

**SF012** <path> starts in <variant>, whose entry is asynchronous; declare a transition into it
- Cause: A nested state of the initial instance would enter a variant marked async, which only a declared transition enters.
- Fix: Start in a synchronous variant and enter this one with StateResult.transition.

**SF015** Cannot dispatch from inside a reducer
- Cause: A reducer called dispatch or a lock's send. Reducers are pure.
- Fix: Return the change from the reducer; send from a handler or from outside the flow.

**SF016** Cannot dispatch to <flow> from inside its own dispatch
- Cause: A handler, a listener or a tap sent to the object whose step is running.
- Fix: Answer an outcome from the handler, or send after the dispatch returns.

**SF017** nothing to abort: no transition is pending and the lock is held
- Cause: A Rejected result: an abort was sent while no transition was pending and another caller held the lock.
- Fix: Expect it when an abort may race a transition's end; otherwise send without abort.

**SF018** Lock is held. Use `await using send = await lock(target)` for queued access
- Cause: dispatch was called while another caller held the object's lock.
- Fix: Take the lock with await lock(target) and send through it.

**SF019** A transition is pending on <flow>; use lock() to queue, or { abort: true }
- Cause: dispatch was called while a declared transition's work was running.
- Fix: Send through lock() to queue behind it, or send with { abort: true } to end it.

**SF020** Lock has been released
- Cause: A lock's send was called after the lock was released.
- Fix: Send only inside the lock's scope; take a new lock for a later operation.

**SF021** <path> would be left in <variant>, a transitional variant, which commits only as the temp of a declared transition
- Cause: A reducer's next leaves a node in a variant marked transitional.
- Fix: Return that variant as the temp of StateResult.transition, or another variant as next.

**SF022** <path>: its failed <instance> would leave <path> in a transitional variant
- Cause: The failed a reducer declared would leave a node in a variant marked transitional.
- Fix: Declare a failed that holds no transitional variant.

**SF023** <path> replaced or removed <path>, whose own reducer also answered
- Cause: A reducer replaced or removed a nested state whose own reducer answered the same signal, so two answers would decide it.
- Fix: Keep the nested state in the parent's answer, or let only one of the two reducers answer.

**SF024** <path> enters <variant>, whose entry is asynchronous; declare a transition
- Cause: A reducer's next enters a variant marked async without declaring a transition.
- Fix: Return StateResult.transition(next, temp, failed) to enter it.

**SF025** <path> enters <variant>, whose entry is asynchronous, <where>; declare a transition
- Cause: A failed step or a transition's failed end would enter a variant marked async.
- Fix: Declare a failed whose variants are synchronous.

**SF026** <place> holds <box> <where>, which the temp drops from <place>; the temp's commit disposes it
- Cause: An end of a transition holds a DisposableBox the temp leaves out, and the temp's commit disposes it.
- Fix: Keep the box in the temp too, or give the end a new box.

**SF027** <place> and <place> hold <box> <where>; a DisposableBox has one place in the states
- Cause: One DisposableBox stands in two places of the states a step would commit.
- Fix: Keep each DisposableBox in one prop; move it rather than copy it.

**SF028** <place> holds <box> <where>, which the engine disposed already
- Cause: A step would commit a DisposableBox the engine disposed when a state dropped it.
- Fix: Make a new box for the resource instead of reusing the disposed one.

**SF029** <the refusal of the failed step>
- Cause: A handler of the failed step, or a row folding into it, refused. A failed step commits whatever its handlers answer, so the refusal is an Error of the result.
- Fix: Make the failed variant's handlers succeed; report trouble there through state, not a refusal.

**SF030** <where> answered for <path>, which this step changes already; two answers would decide one state
- Cause: A row of another state answered for a node the step changes already. This also happens when an update handler whose arguments read what its own row writes runs again after its fold and another state takes its outcome: the second answer would decide that state again, so keep what the row writes out of the handler's arguments.
- Fix: Let one of the two decide that node: drop the row's change or the step's.

**SF031** <where> answered for a node the transition of <path> decides at its next or failed; two answers would decide one state
- Cause: A row of an outcome answered for a node a pending transition decides at its next or failed: in that transition's temp step, or by replacing or removing its node at another transition's end.
- Fix: Fold the outcome into the transition's next and failed, or into a node outside them.

**SF032** <where> would leave <path> in a transitional variant, which commits only as the temp of a declared transition
- Cause: A row's answer to an outcome leaves a node in a variant marked transitional.
- Fix: Return a variant that is not transitional from the row.

**SF033** <where>: <path> enters <variant>, whose entry is asynchronous; declare a transition
- Cause: A row's answer to an outcome enters a variant marked async, which only a declared transition enters.
- Fix: Enter that variant through a signal reducer that returns StateResult.transition.

**SF034** failed: <the refusal that ended the transition>
- Cause: The reason of a transition's AbortSignal (TransitionAborted of kind failed): a handler refused, or the end step did not commit.
- Fix: Read the refusal in the message; stop the work and release what it acquired.

**SF035** <path> did not reach <variant> within <timeoutMs> ms
- Cause: A transition's work outlasted its timeoutMs, or a handler that declares timedOut(ms) had not answered within ms (TransitionAborted of kind timeout); the failed end committed.
- Fix: Make the work answer sooner or raise timeoutMs; release what it acquired on abort.

**SF036** an abort of <path> is already in progress
- Cause: A Rejected result: an abort was sent while another abort was waiting for the work of the transitions it aborts.
- Fix: Send one abort per transition and wait for its result.

**SF037** <signal> changes nothing; the transition continues
- Cause: A Rejected result: an abort's reducers ignored it or changed nothing, so the transition goes on.
- Fix: Give the abort signal a reducer on the transition's temp that changes the state.

**SF038** <the abort reducer's refusal>; the transition continues
- Cause: A Rejected result: a reducer rejected the abort signal, so the transition goes on.
- Fix: Expect it where the abort may be refused, or let the reducer accept the abort.

**SF039** <the abort reducer's error>; the transition continues
- Cause: A reducer of the abort signal threw or broke a rule, so the transition goes on. The reducer's error is its cause.
- Fix: Fix the reducer's error named in the message.

**SF040** aborted by <signal>
- Cause: An abort was accepted: the transition's AbortSignal reason (TransitionAborted of kind aborted), and the Rejected outcome of the aborted send.
- Fix: Stop the work on abort and release what it acquired; expect Rejected where an abort may come.

**SF041** flow disposed during the abort of <path>
- Cause: disposeFlow ran while an accepted abort waited for its work.
- Fix: Expect it when the object may be disposed during an abort.

**SF042** Cannot dispose a flow from inside a reducer
- Cause: A reducer called disposeFlow. Reducers are pure.
- Fix: Dispose from a handler or from outside the flow.

**SF043** Cannot dispose <flow> from inside its own dispatch
- Cause: A handler of a running step called disposeFlow on its own object.
- Fix: Dispose after the dispatch returns.

**SF044** flow disposed during the transition of <path> to <variant>
- Cause: disposeFlow ran while a declared transition was pending; the transition's result is this Error.
- Fix: Expect it when the object may be disposed during a transition.

**SF045** flow disposed before <signal> was reduced
- Cause: disposeFlow ran while a send waited in the queue behind a transition.
- Fix: Expect it when the object may be disposed while sends are queued.

**SF046** flow disposed
- Cause: The reason of a transition's AbortSignal (TransitionAborted of kind disposed) when disposeFlow ran during its work.
- Fix: Stop the work on abort and release what it acquired.

**SF050** Handler '<handler>' returned a promise; enter, exit, update and call handlers are synchronous
- Cause: An enter, exit, update or call handler is async or returned a promise.
- Fix: Answer synchronously; put the waiting in a transition or background handler.

**SF052** Transition handler '<handler>' returned no promise
- Cause: A transition handler returned a value that is not a promise.
- Fix: Make the transition handler async, or return a promise of its outcome.

**SF053** Handler '<handler>' did not answer with one of its outcomes
- Cause: A handler returned, or its promise resolved to, a value no answer factory of its declaration made.
- Fix: Answer through the factories the implementation gets, answer.<outcome>().

**SF056** <where> returned <what>; it answers with next only
- Cause: A row by which another state takes an outcome returned StateResult.transition, a failed or StateResult.call.
- Fix: Return the next instance or props only from a row of another state's outcome.

**SF057** <where> returned <instance>, whose key <key> is not its own
- Cause: A reducer of an element of a keyed set returned an instance whose key differs from the element's.
- Fix: Keep the props the key is made of; add a new element to change the key.

**SF058** No state <name> in the flow
- Cause: A reducer's ctx.read named a state the flow does not hold.
- Fix: Read a state the flow was applied with, by its name.

**SF059** <where> returned a promise; reducers are synchronous
- Cause: A signal reducer or a row of an outcome is async or returned a promise.
- Fix: Return the next state synchronously; put the waiting in a transition handler.

**SF060** <where> returned no StateResult, instance or props
- Cause: A signal reducer returned something other than a StateResult, an instance or props.
- Fix: Return a StateResult, an instance of the state, or its props.

**SF061** <where> returned <instance>, not an instance of <definition>
- Cause: A reducer returned an instance of another state definition than its own.
- Fix: Return an instance of the reducer's own state, made by one of its variants.

**SF063** <where> changed a nested state; nested states change only through a step
- Cause: A row of an outcome returned props whose nested states differ from the ones it got.
- Fix: Keep the nested states as they are; change them with a signal their own reducers take.

**SF064** no reducer for <signal> in <variants>
- Cause: An Ignored result: no variant the states are in has a reducer for the signal.
- Fix: Add a reducer for the signal to the variant, or expect Ignored where it is not handled.

**SF065** Result is abstract: a reducer returns a StateResult, a handler answers an outcome
- Cause: Result was constructed directly.
- Fix: Return a StateResult from a reducer, and answer through the answer factories from a handler.

**SF066** <the result expect() refused: its signal, handler, kind, state, and error or message>
- Cause: expect() got a result of a kind it was not given. The result's error, when it has one, is its cause.
- Fix: Handle the outcome the message names, or list its kind in expect().

**SF067** a pending or declared transition result cannot be merged or copied
- Cause: merge was called on an InTransition result.
- Fix: Await done() and merge its outcome.

**SF068** StateResult.ok takes a state instance; a reducer returns props bare
- Cause: StateResult.ok got props or another value, not an instance.
- Fix: Pass an instance (variant(props)), or return the props bare.

**SF069** StateResult.ok: failed must be an instance of next's state
- Cause: The failed given to StateResult.ok is not an instance of next's definition.
- Fix: Pass a failed made by a variant of next's state.

**SF070** StateResult.transition takes a state instance as next; a reducer returns props bare
- Cause: StateResult.transition got props or another value as next.
- Fix: Pass an instance as next (variant(props)).

**SF071** StateResult.transition takes a state instance as temp, the instance the node holds while the work runs
- Cause: StateResult.transition got no instance as temp.
- Fix: Pass the instance the node holds during the work as temp.

**SF072** StateResult.transition takes failed, an instance of next's state, which the node takes when the work fails
- Cause: StateResult.transition got no instance as failed.
- Fix: Pass the instance the node takes when the work fails as failed.

**SF073** StateResult.transition: next, temp and failed must be instances of one state definition
- Cause: next, temp and failed of StateResult.transition are of different definitions.
- Fix: Make next, temp and failed with variants of the reducer's own state.

**SF074** StateResult.transition: the options are an object { timeoutMs }
- Cause: The options of StateResult.transition are not an object.
- Fix: Pass { timeoutMs } or leave the options out.

**SF075** StateResult.transition: the options take timeoutMs only, not <key>
- Cause: The options of StateResult.transition have a key other than timeoutMs.
- Fix: Pass timeoutMs only.

**SF076** <where>: timeoutMs must be a positive finite number <= <max>, got <value>
- Cause: A transition's timeoutMs, or the ms of timedOut(ms), is not a positive finite number up to the largest delay setTimeout honours.
- Fix: Pass a timeout above 0 and at most 2147483647.

**SF078** State prop `<key>` holds a non-plain class instance `<class>`; wrap live resources in `Box(...)` or expose frozen plain data.
- Cause: A state's props hold a Set, a Map, or an unfrozen instance of a class.
- Fix: Wrap a live resource in Box(...); use FrozenSet, FrozenMap or frozen plain data for data.

**SF079** State prop `<key>` holds <value> inside its data; a nested state goes directly in a prop, as an instance or in Items (def.items()).
- Cause: A state instance or Items sits inside an array, object or collection in a prop, where its handlers would never run.
- Fix: Put the nested state directly in a prop, alone or in def.items().

**SF080** Not a state
- Cause: A value that is not a state instance was given where one is needed.
- Fix: Pass a state instance, made by a variant.

**SF081** Initial state variant not found
- Cause: A state definition has no variant marked { initial: true }, and no start was given for it.
- Fix: Mark one variant { initial: true }, or give the state in FlowConfig.start.

**SF082** <variant>: the parser returned something other than a plain object (prototype Object.prototype or null); the engine copies props without a constructor when it rebuilds a node
- Cause: A state's parser returned a class instance or another non-plain value.
- Fix: Return a plain object from the parser.

**SF083** State Flow object not found
- Cause: A state definition was called on a value that is no snapshot or ctx holding that state.
- Fix: Call the definition on a snapshot of the flow or on a reducer's ctx.

**SF084** State not found: <name>
- Cause: The snapshot holds no instance of this definition under its name (another definition may share the name).
- Fix: Read a state the flow was applied with.

**SF085** Only one initial state variant is allowed
- Cause: A second variant of one state was marked { initial: true }.
- Fix: Mark one variant initial.

**SF086** <variant>: an initial variant cannot be transitional
- Cause: A variant was marked both initial and transitional.
- Fix: Drop one of the two marks.

**SF087** <variant>: an initial variant cannot be asynchronous
- Cause: A variant was marked both initial and async.
- Fix: Start in a synchronous variant and enter this one with a transition.

**SF088** <variant>: a transitional variant cannot be asynchronous
- Cause: A variant was marked both transitional and async.
- Fix: Drop one of the two marks.

**SF089** Name was not provided
- Cause: build() was called on a state with no .name().
- Fix: Call .name("...") before build().

**SF090** No state variants are defined
- Cause: build() was called on a state with no .variant().
- Fix: Declare at least one variant, one of them initial.

**SF091** <name>: a variant cannot be named <variant>: the definition has a member of that name
- Cause: A variant was named after a member the definition, a function, has already: its items() method, its declared events, the name and length every function has, or caller and arguments, which a function inherits and which throw when set.
- Fix: Name the variant otherwise.

**SF092** <name>: the <kind> <message> is listed under the key <key>; a reducer keyed <key> would never run
- Cause: A key of the object given to .signals() or .facts() is not the name of the signal or fact under it.
- Fix: List each signal or fact under the name given to its defineSignal(name) or defineFact(name).

**SF093** Flow is already defined: <variant>
- Cause: defineFlow ran twice for one variant.
- Fix: Call defineFlow once per variant, with all its reducers.

**SF094** <handler> has an implementation already; a declared handler takes one per target
- Cause: implement was called a second time for one declared handler on one target.
- Fix: Register each declared handler once, in applyFlow's setup.

**SF095** <answer> came after its background handler's run ended; the answer is dropped
- Cause: An Ignored result: a background handler's answer waited for its turn, and meanwhile a step ended that run: it left the variant that declares the handler at its node, or started the handler again.
- Fix: Expect it where a background handler's node may move on before its answer is taken; the engine disposed the answer's DisposableBoxes.

**SF096** <path> left <variant>; its background handler <handler> is dropped
- Cause: The reason of a background handler's AbortSignal (TransitionAborted of kind dropped): a step left the variant that declares the handler, at its node, before its answer was taken.
- Fix: Have the handler stop on abort and release what it acquired; its answer will not be taken.

**SF098** <signal> answers for none of the pending transitions; they continue
- Cause: A Rejected result: no answer of an abort's reducers is at or inside a pending transition's declaring node, and none replaces or removes one, so the abort would end no transition.
- Fix: Give the abort signal a reducer on the temp of the transition it should end.

**SF099** <where> answered for a node the waiting abort decides at <path>; two answers would decide one state
- Cause: A row of an outcome, at the end of a transition an accepted abort leaves pending, answered for a node the abort's reducers decided; the abort's step applies their answers once its wait ends.
- Fix: Fold the outcome into a node the abort does not decide, or let the abort end that transition too.

**SF100** <path>: its background handler <handler> did not answer within <ms> ms
- Cause: The reason of a background handler's AbortSignal (TransitionAborted of kind timeout): the handler declares timedOut(ms) and had not answered when that time passed, so the engine answered the timedOut outcome in its place.
- Fix: Have the handler stop on abort and release what it acquired; its answer will not be taken. Raise the timedOut's ms if the handler needs longer.

**SF101** the arguments of <path>'s background handler <handler> changed; the handler starts again
- Cause: The reason of a background handler's AbortSignal (TransitionAborted of kind dropped): a step gave the handler's node another instance of its variant, and the handler's builder makes other arguments from it.
- Fix: Have the handler stop on abort and release what it acquired; it runs again with the new arguments, and the answer of this run will not be taken.

**SF102** <variant>: <prop> holds <the definition of the nested state or Items there>; <definition> declares <the states it may hold there, or none> there
- Cause: An instance was built one of whose props holds a nested state or an Items where its definition's .holds() does not declare it: in a prop it leaves out, or of a definition that is none of those it names there, or anywhere when the definition declares nothing it holds.
- Fix: Declare the prop in .holds() with the state it holds, or put the nested state in the prop declared for it.

**SF103** <flow>: no implementation is set for <handlers>; register each with implement, or replace the handlers with replaceHandlers
- Cause: The target's first send, or its first after a replaceHandlers was disposed, found handlers its flow declares (on the definitions its states hold, or whose .holds() name them) with no implementation and no stand-in.
- Fix: Register an implementation for each named handler in applyFlow's setup (sm.implement), or replace the target's handlers before its first send, as a test does.

**SF104** the step did not settle within 100 rounds; its last round ran <each handler on its node>
- Cause: The outcomes that a step's handlers answered kept changing what other handlers' builders read, or their own, as a row that changes on every answer what its handler's builder reads (a list it appends to, a counter) does: each round's folds ran another round of handlers, and the step was still not settled after 100 rounds. Outside a failed step nothing commits; a failed step commits what its last round left, with this error.
- Fix: Make the rows of those outcomes write values that settle, so a handler's next answer folds an equal value, or keep the value a row writes out of the builders that run on it.

**SF105** <variant>: takes <handler id>:<outcome> twice
- Cause: The variant's takes lists one handler's outcome twice: two entries list the handler and each has a row for the outcome, or one entry's from lists the handler twice. Nothing says which row decides.
- Fix: List the handler once, in one entry's from, or drop the outcome from the rows of every other entry that lists it.
