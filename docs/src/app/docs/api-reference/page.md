---
title: API Reference
description: Complete API documentation for StateFlow
---

The API of `@state-flow/core` and of `@state-flow/tools`: each export's shape, what it does, and the rules it enforces. {% .lead %}

## Core Functions

{% callout title="About the examples" %}
The examples are fragments. Names such as `app`, `signals` or `fetchManifest` stand for the application's own
definitions and functions. Signature blocks give an API's shape in shorthand.
{% /callout %}

### Words

- A **message** is what a target takes: a **signal**, what the application asks for; a **fact**, what the world
  reports; or an **outcome** of a background handler, which the engine sends. The engine takes a fact as it takes a
  signal, and the log says which it was.
- A **node** is one place in the target's tree of states: a top-level state, or a nested state that an instance holds
  (see [Nested states](#nested-states)). A signal or a fact runs the row of every node whose variant has one for it;
  a background outcome's own row runs at the node whose handler answered. A handler runs for every node in its variant
  that its moment reaches; a call only at the node whose row asked for it.
- A **row** is what a variant does with one message or outcome: a pure, synchronous function from the node's instance
  to what it becomes. A variant ignores a message it has no row for. The engine's log, its messages and the tools'
  output call a row a **reducer**; these pages call it a row.
- An outcome of a handler other than a background one is no message. Of an enter, update or transition handler, an ok outcome with data
  **folds**: its row puts the data into the node, in the step that ran the handler (a transition's, at its end). Their
  other outcomes, and every outcome of an exit, commit or call handler, have no row (see
  [Outcome rows](#outcome-rows)).
- A **step** is one message taken by a target: the rows decide, the handlers that run inside the step run, and what
  the rows decided commits; a step a handler refuses commits nothing, or the failed its row named. The **plan** of a
  step is the states its rows' answers make, which the engine checks against its rules before any handler runs.
- The **lock** lets one sender at a time send to a target; the steps of its sends run while it holds it.
- A **handler** is declared in its variant's `defineFlow`: when it runs, what it gets, and the outcomes it may answer,
  each with its row where its moment gives it one. Its implementation acts on the world and answers one of them; it never chooses the next state.

### defineSignal and defineFact

Create the factory of a message: a signal, what the application asks for, or a fact, what the world reports. The
engine makes, sends and takes both alike; the log names the kind.

```typescript {% shorthand=true %}
function defineSignal<TArgs extends Record<string, unknown> | void = void>(
  name: string,
  stringRepr?: (args: TArgs) => string,
): SignalDefinition<TArgs>

function defineFact<TArgs extends Record<string, unknown> | void = void>(
  name: string,
  stringRepr?: (args: TArgs) => string,
): SignalDefinition<TArgs>
```

- `name` keys the rows that take the message, and names it in log entries and in messages such as
  `aborted by <name>`.
- `stringRepr` is the payload's string form inside the message's own, `name{payload}`; `serializeDebug` by default.
- `TArgs` is the payload: an object type, or `void` for none. A union of object types gives one factory that takes
  any member, and a row narrows the payload by its discriminant. A union of an object type with `void`
  (`{ reason: string } | void`) gives a message without a payload. `Infer<typeof signal>` is the payload's type.

```typescript
const refresh = defineSignal("refresh");
const assign = defineSignal<{ userId: string }>("assign");
const seek = defineSignal<{ by: "time"; time: number } | { by: "frame"; frame: number }>("seek");
const query = defineSignal<{ text: string; filters: string[] }>("query", (q) => `${q.text} +${q.filters.length}`);
const trackEnded = defineFact<{ trackId: string }>("trackEnded");

refresh();
assign({ userId: "u1" });
seek({ by: "frame", frame: 25 });
String(query({ text: "cats", filters: ["new"] })); // "query{cats +1}"
```

A state lists the signals it takes with `.signals({ ... })` and the facts with `.facts({ ... })`, each under its own
name; no name may be both. The kind is in the type: `.signals()` compiles only with what `defineSignal` makes, and
`.facts()` only with what `defineFact` makes. A row runs for the message whose name is its key: two definitions with
one name are one message to the rows.

### defineState

Starts a state definition.

```typescript {% shorthand=true %}
function defineState<TProps, TDefs = any>(): StateBuilder
```

`TProps` is the props type every variant shares. `TDefs` names the flow's definitions by state name
(`defineState<Props, PlayerStates>()`, a type-only import), which types `ctx.read` in the state's rows (see
[Rows](#rows)).

Builder methods:
- `.name(name)`: the target's property that holds the state, and its name in logs. Required.
- `.signals(signals)` and `.facts(facts)`: the messages the state takes, each under its name. Optional.
- `.variant(name, options?)`: adds a variant (below).
- `.holds({ prop: state })`: the props that hold nested states, each one state or a list of them (see
  [Nested states](#nested-states)).
- `.events({ name: builder })`: the state's events (see [Events](#events)).
- `.parser(fn)`: builds the props from what a factory is given. It must return a plain object (prototype
  `Object.prototype` or `null`), or the factory throws.
- `.stringRepr(fn)`: the string form of an instance's props, for `String(instance)` and the log.
- `.build()`: returns the definition.

```typescript {% unchecked="the options of .variant(), a type the engine does not export" %}
interface VariantOptions {
  initial?: boolean;      // the variant applyFlow starts the state in; one per state
  transitional?: boolean; // commits only as the temp of a declared transition
  async?: boolean;        // entered only as the next of a declared transition
}
```

- **`transitional`**: a row's answer that would leave a node in this variant is an Error, so a node leaves it when
  its transition ends: at next, at failed, or by an abort row. Its rows are the abort rows of the transitions that
  pass through it (see [Aborting a transition](#aborting-a-transition)).
- **`async`**: the variant's entry waits for the world. A node enters it only as the `next` of a declared
  transition, whose work is the variant's transition handlers. An ok answer, a temp or a failed that enters it is an
  Error, and `applyFlow` throws for an initial instance that holds one at any depth. Written as the literal `true`,
  the mark is in the variant's type, so only such a variant's flow declares a handler `on: "transition"`: on another
  variant it does not compile, and its builder's parameter is reported as implicitly `any` besides.

`variant()` throws for a second initial variant, for `initial` with `transitional` or `async`, and for `transitional`
with `async`.
`build()` throws when the state has no name or no variant, a variant takes the name of a member the definition, a
function, already has (`items`, `events`, `name`, `length`, `caller` or `arguments`; SF091; written literally, such a
name does not compile), or a key of `.signals()` or `.facts()` is not the name of the message under it.

The definition holds a factory per variant: `taskState.draft(props)` builds a deep-frozen instance. A top-level
state's definition, called, reads its instance in a snapshot (`taskState(snapshot)`) or in the snapshot a row runs on
(`taskState(ctx)`), and throws when the snapshot holds no instance of this definition under its name.
`taskState.items(options?)` builds an empty [Items](#nested-states), and `state.events.<name>` is a declared event's
ref. A declared handler's ref is what its variant's `defineFlow` returns (see [Declared handlers](#declared-handlers)).

```typescript
type TaskProps = { title: string; assignee: string | null; priority: "low" | "medium" | "high" };

const taskSignals = { assign, setPriority: defineSignal<{ priority: TaskProps["priority"] }>("setPriority") };

const taskState = defineState<TaskProps>()
  .name("task")
  .signals(taskSignals)
  .variant("draft", { initial: true })
  .variant("assigned")
  .stringRepr((t) => `${t.title} (${t.priority})`)
  // A parser gets what the factory was given and returns the props, here with defaults.
  .parser((obj) => {
    const o = obj as Partial<TaskProps>;
    return { title: o.title ?? "Untitled", assignee: o.assignee ?? null, priority: o.priority ?? "medium" };
  })
  .build();

type Manifest = { url: string; tracks: string[] };

const playerSignals = {
  play: defineSignal<{ url: string }>("play"),
  stop: defineSignal("stop"),
};

// A transitional variant, and an asynchronous one, which its flow's transition handler enters once the manifest
// arrived (see Outcome rows below).
const driverState = defineState<{ url: string; manifest: Manifest | null; reason: string | null }>()
  .name("driver")
  .signals(playerSignals)
  .variant("idle", { initial: true })
  .variant("activating", { transitional: true })
  .variant("active", { async: true })
  .variant("failed")
  .events({
    /** The driver failed; `reason` says why. */
    failed: (before, after) =>
      isIn(after, "failed") && !isIn(before, "failed") ? { reason: after.reason } : undefined,
  })
  .build();
```

### Declared handlers

A variant's handlers are declared in its `defineFlow`, under `handlers`, by name, each `{ on, args, outcomes }`: the
moment it runs at, how its arguments are built, and what it may answer, each outcome with its row where its moment
gives it one. `defineFlow` returns their refs.

```typescript {% shorthand=true %}
function ok(): OutcomeSpec<"ok", undefined>
function ok<D extends object>(stringRepr?: (data: D) => string): OutcomeSpec<"ok", D>
function ignored(): OutcomeSpec<"ignored", undefined>
function rejected(): OutcomeSpec<"rejected", undefined>
function rejected<D extends object>(stringRepr?: (data: D) => string): OutcomeSpec<"rejected", D>
function timedOut(ms: number): TimedOutSpec
function threw(): ThrewSpec
function passedByCaller<A extends object>(): PassedByCaller<A>

interface OutcomeSpec<K, D> {
  readonly kind: K;                   // "ok", "ignored" or "rejected"
  row(row: (state, data: D, ctx) => unknown): OutcomeWithRow<K, D>; // not exported; see Outcome rows
}
```

**Outcomes.** An outcome is a kind (`ok`: the world now matches the state; `ignored`: there was nothing to do;
`rejected`: the world refused) and the type of the data it carries; its name is the key it is declared under, and a
comment says what it means where its name does not. One kind may have several outcomes: `gotStream: ok<{ stream: Stream }>()` and
`gotDefaultStream: ok<{ stream: Stream }>()`. An outcome with data may take the data's string form,
`ok<{ stream: Stream }>(({ stream }) => stream.id)`; with no type argument, its data is the type of the form's
parameter, `rejected((refusal: { name: string }) => refusal.name)`.

**Its message** is its name, then the string form of its data where the declaration gives one and the answer carries
data: `refused: NotAllowedError`. It is the message of the handler's result, which prints as
`Rejected: refused: NotAllowedError`, so it is the log line and the text `expect()` throws with, and the `reason` of a
failure it leads to (see [Failed](#failed)). The log line of a background handler's answer prints the data by its
string form, `<handler id>:<outcome>{<string form>}`; by `serializeDebug` without one. A form that throws gives no
text: the throw goes to `console.error` and the answer goes on.

An outcome carries the row of its state on its declaration, `ok<D>().row((state, data, ctx) => ...)`; which outcomes
take one, and what it does, depends on the handler's moment (see [Outcome rows](#outcome-rows)).

**Arguments.** `args` builds what the implementation gets, in row scope: `Box.deref()` throws there. Its first
parameter is the node's instance; its second depends on the moment:
- an enter, update, exit, commit or transition handler's builder gets a row's `ctx` (see [Rows](#rows)), so it may
  read the snapshot. An exit handler's reads the one its node is leaving: the other states, the node's parent and its
  key as they stood beside the instance it gets, even where the same step changes or removes them. A commit handler's
  reads what the step committed, a transition handler's what its transition's end prepared, and the others what the
  step's round prepared;
- a background handler's gets `{ key }`, the node's key in its parent's `Items`, and no other state: it reads the node
  alone, the states it holds included.

A builder that reads only the instance, `(s) => ({ url: s.url })`, is written the same at every moment. A builder that
throws is the handler's Error. A call's arguments are not built: the row that asks for it passes them, typed by
`args: passedByCaller<A>()`; a call that takes nothing declares `passedByCaller<Record<string, never>>()` (see
[StateResult.call](#state-result-call)).

**Moments.** The exported type `Moment` is the union of the seven values of `on`.

| `on` | When it runs | What a rejected outcome does |
|---|---|---|
| `enter` | inside a step that enters the variant at a node, before the commit | refuses the step |
| `update` | inside a step that leaves the node in the variant, only when its arguments changed; entering the variant is no update | refuses the step |
| `exit` | inside a step that leaves the variant at a node, before the commit, with the instance left | refuses the step |
| `commit` | right after a step that entered the variant committed | cannot declare one: only `ok` or `ignored`, without data |
| `call` | inside the step of a row that answered `StateResult.call`, after the enter handlers | refuses the step |
| `transition` | as the work of a declared transition whose next enters the variant (`async: true`), after its temp step committed; the transition holds the lock until its end | ends the transition in its failed |
| `background` | once a step that entered the variant committed, with the lock free; the node keeps taking messages | its row decides, in a step of its own |

- An **update** handler runs when its arguments changed: in each round of a step, at every node that stays in the
  variant, its builder runs on the snapshot the round's handlers last saw and on the one the round prepared, and the
  two differ. So a change of the node, of a nested state below it, or of another state that its builder reads runs it;
  a change of anything else does not. That is two builder calls for each update handler of each node that keeps its
  variant, in each round. The handler runs once per round in which its arguments changed, so more than once in a step
  when a fold changes what it reads: a builder that reads a value a later round of the same step replaces gets both.
  A builder that throws on the snapshot before cannot show the two are the same, so that counts as a change; a throw
  on the new one is the handler's Error. As the builder runs in every step, a builder that throws refuses every step,
  and a failed step commits with its Error: read a value another state may not hold as nullable. Arguments are
  compared by value, as `equalAnswers: "value"` compares props, so a fresh object of equal values is no change:
  - a primitive by SameValueZero (`===`, except that `NaN` equals `NaN`);
  - a Box by `===` on the value it wraps, so two boxes of `NaN` differ;
  - a `FrozenSet` by its elements, and a `FrozenMap` by its keys and equal values;
  - an array or a plain record key by key;
  - anything else only when it is the same object: a nested state's instance, an `Items`, a `Map`, a `Set`, a class
    instance.
- An outcome's fold is a change, as a row's answer is. What it puts into a node or below it runs, in a further round
  of the same step, every update handler whose arguments it changed: of that node, of the nodes above it, or of a node
  of another state whose builder reads it. That includes the handler that answered, when its own builder reads what
  its row wrote. The fold also restarts a running background handler whose arguments it changed.
- The step commits once a round folds nothing and no other state answers. A step still not settled after 100 rounds
  is refused with SF104, and a failed step commits with that error. That happens when a row changes on every answer
  what its handler's builder reads: a list it appends to, a counter.
- When another state takes the outcome of a handler whose builder reads what its own row writes, the handler's second
  answer would decide that state twice, and the step is refused (SF030): keep what the row writes out of the
  arguments.
- An ok outcome with data of an **enter**, **update** or **transition** handler folds through its row (see
  [Outcome rows](#outcome-rows)), and the states whose `takes` name its handler take it in the same step (see
  [Outcomes of other states](#outcomes-of-other-states)). A rejected one refuses the step: the failed step's `failure`
  row gets its handler, its name and its data (see [Failed](#failed)). Other states take neither a rejected nor an
  ignored outcome of these handlers.
- A **commit** handler cannot refuse its step: its outcome is logged, a throw is logged as its Error, and a promise
  it returns is not awaited.
- A **background** handler runs once per entry. Nothing starts for an initial or a `start` instance, which no step
  entered.
  - A step that gives its node another instance of the variant, a row's or the engine's rebuild, keeps it running
    while its builder makes the same arguments, compared as an update handler's are.
  - When they differ, or the builder throws, the run is aborted and its late answer dropped. It starts again with the
    new arguments if the handler still has an implementation or a stand-in.
  - Once it answered or threw, it does not start again until the node leaves the variant and enters it again.
  - A step that leaves the variant aborts it for good, and so does `disposeFlow`.
  - An answer is a message of kind `outcome` named `<handler id>:<outcome>`: a step of its own, decided by its row and
    by the rows of the states that take it (see [Outcome rows](#outcome-rows)).
- `timedOut(ms)`, among a background or a transition handler's outcomes, is answered by the engine when the handler
  has not answered within `ms` of its start: the outcome is taken as the handler's answer would be, and its signal
  aborts with a `TransitionAborted` of kind `timeout`. It is of kind rejected, carries no data and declares no reason.
  Only the first timedOut of a handler is answered; the implementation has no factory for it. `ms` takes what a
  transition's `timeoutMs` takes, above 0 and at most 2147483647, or `timedOut` throws (SF076). Among the outcomes of
  any other handler, it does not compile.
  - A background handler's timedOut is a step of its own, decided by its row.
  - A transition handler's takes no row. Each handler of a transition's work has exactly one bound: its own
    `timedOut(ms)` when it declares one, and the transition's `timeoutMs` (given in the options, or the default 500 ms)
    when it declares none. Of two bounds that pass at the same instant, the one of the handler whose work started
    first ends the transition. A handler late past its own `timedOut` ends the transition at its failed with that
    outcome: the failure has kind `timeout`, the outcome's name as `outcome` and `reason`, and the handler's id; the
    handler's record is that outcome, and `done()` resolves Rejected, as for a handler's refusal. A handler late past
    `timeoutMs` ends it as a timeout always has (SF035, no outcome).
- `threw()`, among a background handler's outcomes, is answered by the engine when the handler's run fails: the
  implementation throws, its promise rejects, it answers what no factory made (SF053), or its arguments' builder throws.
  It is of kind rejected and carries `{ error }`, what was thrown. It is taken as the handler's answer would be: a step
  of its own, decided by its row, which it needs, and by the rows of the states that take it. The run's timedOut is
  cleared, and `done()` of the send that started the handler gets the threw's record. A failure after the run's signal
  aborted is dropped. Only the first threw of a handler is answered; the implementation has no factory for it. Among the
  outcomes of any other handler, where a throw has its own meaning, it does not compile. A background handler that
  declares none records its failure as `error`, and its node stays as it is. The link below declares one.

Each handler of a variant runs for every node of the target's tree in that variant, in the order its `defineFlow`
declares them. A name declared on two variants is two handlers; a move between those variants is an exit and an
entry. Any two handlers may declare outcomes of one name: each outcome carries its own row, and a state that takes
another's outcome names the handler it takes it from.

`defineFlow` returns the variant's refs, one per handler it declares, by name. A ref's type carries its id and the
handler's declaration without its rows, which type everything that names the handler: its registration
(`StateManager.implement`, `Implementation`, `Answers`), its records (`Result.outcomesOf`), its outcome's data
(`OutcomeData`), the rows that take its outcomes (`takes`), and the tools (`dummies`, `checkOutcomes`). A state file
keeps them in a const named after the state and the variant, `linkUp` for `link.up`, and a handlers file imports it.

```typescript {% shorthand=true %}
interface HandlerRef<Id extends string = string> {
  readonly id: Id; // "<state>.<variant>.<name>"
}

type Answers<R extends HandlerRef> = {
  // one factory per declared outcome except a timedOut and a threw: answer.loaded({ manifest }), answer.noManifest()
};
```

A link that connects in the background and answers a ping by a call:

```typescript
type Connection = { send(data: string): void; [Symbol.dispose](): void };

const linkSignals = {
  open: defineSignal<{ url: string }>("open"),
  ping: defineSignal("ping"),
  close: defineSignal("close"),
};

const link = defineState<{ url: string; conn: DisposableBox<Connection> | null; reason: string | null }>()
  .name("link")
  .signals(linkSignals)
  .variant("closed", { initial: true })
  .variant("up")
  .build();

defineFlow(link.closed, { signals: { open: (l, { url }) => link.up({ ...l, url, reason: null }) } });
const linkUp = defineFlow(link.up, {
  signals: {
    close: (l) => link.closed({ ...l, conn: null }),
    ping: (l) =>
      l.conn === null ? StateResult.ignored("not connected yet") : StateResult.call("sendPing", { conn: l.conn }),
  },
  handlers: {
    // Starts once the step that entered up committed; the node takes ping and close meanwhile. Each outcome is a step
    // of its own, which its row decides.
    connect: {
      on: "background",
      args: (l) => ({ url: l.url }),
      outcomes: {
        connected: ok<{ conn: DisposableBox<Connection> }>().row((l, { conn }) => ({ ...l, conn })),
        refused: rejected<{ status: number }>().row((l, { status }) => link.closed({ ...l, reason: `HTTP ${status}` })),
        slow: timedOut(5000).row((l) => link.closed({ ...l, reason: "the server did not answer" })),
        broke: threw().row((l, { error }) => link.closed({ ...l, reason: String(error) })),
      },
    },
    // Runs in ping's step, with the connection the row passes.
    sendPing: {
      on: "call",
      args: passedByCaller<{ conn: DisposableBox<Connection> }>(),
      outcomes: { sent: ok() },
    },
  },
});
```

### Nested states

A prop of a state may hold an instance of another state, or an `Items` of them: these are nested states. The parent
declares them with `.holds()`, so a tool lists a flow's whole tree from its definitions.

```typescript {% shorthand=true %}
class Items<TDef, K = string> implements ReadonlyMap<K, InstanceOf<TDef>> {
  with(key: K, item: InstanceOf<TDef>): Items<TDef, K>; // a map
  with(item: InstanceOf<TDef>): Items<TDef, K>;         // a keyed set
  without(key: K): Items<TDef, K>;
  readonly key: ((item: InstanceOf<TDef>) => K) | undefined; // a keyed set's key function, undefined for a map
  // and ReadonlyMap's size, get, has, keys, values, entries, forEach and iterator
}

function definitionOf(items: Items): StateDefinition // the definition it holds instances of, an empty one's too
```

- `.holds({ prop: state })` names, for each prop that holds nested states, the state it holds: an instance of that
  state, `null`, or its Items. It compiles only when each key is a prop typed so. A state that holds itself, directly
  or through other states, names it by a function, `.holds({ children: () => folder })`, and has its type written
  out, since TypeScript cannot infer a definition from an initializer that names it. Building an instance checks it:
  a nested state or an Items stands only in a prop declared for it, of a definition named there (SF102); an Items
  is checked by its definition, not item by item.
- A prop that holds one of several states names them in a list, `.holds({ driver: [webrtcDriver, hlsDriver] })`, or
  `() => [...]` for states not built yet. It holds an instance of one of them or `null`, never an Items, and compiles
  only when typed so. A row that puts in an instance of another listed state exits the old node and enters the new
  one, whose handlers and events are its own. The nodes below are compared by position, as under a change of variant:
  one whose instance stays the same carries on.
- `def.items()` builds an empty map of `def`'s instances; `def.items({ key: (item) => item.id })` an empty keyed
  set, which files each element under its key.
- An Items is immutable and reads as a `ReadonlyMap` in insertion order. `with` and `without` return a new one;
  `with` on a taken key keeps its place. A map takes `with(key, item)` only, a keyed set `with(item)` only, and
  both throw for an instance of another definition.

Rules of nested states:
- A nested state goes directly in a prop, as an instance or an Items. One inside other data (an array, a plain
  object, a `FrozenMap`, a `FrozenSet`) is refused when the instance holding it is built; the content of a `Box` is not
  looked at.
- The parent decides its children. After a step the engine compares the old and the new tree position by position
  (props, then keys): the same variant with a new instance is an update, another variant an exit and an enter, a new
  position an enter, and a gone one an exit of it and of everything below it. The same instance runs nothing. A node
  that changed only because a nested state in it changed is rebuilt around it, which is an update: its update handler
  runs when its arguments changed (see [Declared handlers](#declared-handlers)).
- Exits run children first and later siblings first; updates and enters run parents first. The top-level states take
  their turns in the flow's order.
- The nested states of an initial instance enter no variant, as the initial instance enters none.
- An element of a keyed set whose row changes its key is an Error.
- Logs, records and events name a nested node by its path: `media.transport`, `media.producers[cam]`.

```typescript
type Track = { id: string };
type WireSocket = { close(): void };

const producerSignals = { pause: defineSignal<{ key: string }>("pause") };

const producer = defineState<{ track: Box<Track>; paused: boolean }>()
  .name("producer")
  .signals(producerSignals)
  .variant("active", { initial: true })
  .build();

// A state without signals, held once inside media.
const transport = defineState<{ socket: Box<WireSocket> | null }>()
  .name("transport")
  .variant("closed", { initial: true })
  .build();

// The parent declares what its props hold.
const media = defineState<{ transport: InstanceOf<typeof transport>; producers: Items<typeof producer> }>()
  .name("media")
  .holds({ transport, producers: producer })
  .variant("idle", { initial: true })
  .variant("active")
  .build();

// A nested row picks itself by its key: pause reaches every active producer.
defineFlow(producer.active, {
  signals: { pause: (p, { key }, ctx) => (ctx.key === key ? { ...p, paused: true } : StateResult.ignored()) },
});

const session = {
  media: { transport: transport.closed({ socket: null }), producers: producer.items() },
};
applyFlow(session, [media], () => {});
```

### defineFlow

Gives a variant its rows and declares its handlers, once: a second call on one variant throws. It returns the refs
of the handlers it declares.

```typescript {% shorthand=true %}
function defineFlow(variant, rows: { signals?, facts?, handlers?, takes?, failure? }): { readonly [handler]: HandlerRef }
```

Every group is optional:
- `signals` holds the rows of the signals the state takes, and `facts` those of its facts (see [Rows](#rows));
- `handlers` declares the variant's handlers, each outcome with its row (see [Declared handlers](#declared-handlers)
  and [Outcome rows](#outcome-rows));
- `takes` holds the rows of other states' outcomes (see [Outcomes of other states](#outcomes-of-other-states));
- `failure` is the row that gets what led to a failed step (see [Failed](#failed)).

A flow that declares no handler is called without keeping its result. One that declares handlers is kept, by
convention in a const named `<state><Variant>`: `const linkUp = defineFlow(link.up, { ... })`.

#### Rows

A signal's or a fact's row is `(state, payload, ctx) => props | instance | StateResult`: `state` is the instance the
message reaches, typed as its props, `payload` the message's payload, and `ctx` a frozen `ReducerContext`:

```typescript {% shorthand=true %}
interface ReducerContext<TDefs = any> {
  readonly parent: StateInstance | undefined; // the parent's instance; undefined at the top level
  readonly key: unknown; // the key in the parent's Items; undefined at the top level and for a single nested state
  read(name: keyof TDefs): StateInstance; // a top-level state of the flow by name, typed by TDefs
}
```

- `ctx.read(name)` reads a top-level state of the flow in the row's snapshot, typed by the definitions the state
  declares (`defineState<Props, Defs>()`), and `isIn(instance, ...variants)` checks its variant by name: a state
  module reads a sibling with only a type import of its definition. A name the flow has no state of throws
  `No state <name> in the flow`, which is the row's Error.
- A top-level state's definition called on `ctx` reads that state too: `power(ctx).on`.
- A nested row reads its parent as `ctx.parent`, and its key only as `ctx.key`.

A row returns one of:
- props, which keep the node's variant; a row that returns its own variant's factory stays in the variant too;
- an instance of its own state, of any variant: the same as `StateResult.ok(instance)`;
- `StateResult.ok(next, failed?)` (see [Failed](#failed));
- `StateResult.transition(next, temp, failed, options?)`, an entry that waits for the world (see
  [StateResult.transition](#state-result-transition));
- `StateResult.call("<handler>", args)`, the call of a call handler its own flow declares (see
  [StateResult.call](#state-result-call));
- `StateResult.ignored(message?)`, `StateResult.rejected(message)` or `StateResult.error(error)`; a throw is an
  Error.

Anything else (undefined, a promise, an instance of another state) is an Error.

**One message, one snapshot.** A message runs every row it reaches, top-level and nested, all on the frozen snapshot
from before it: no row sees another's answer to the same message. Their verdicts merge (see [Result](#result)): a
Rejected or Error from any row refuses the step, and nothing commits; otherwise every answer commits together, in
one step. With no answer the result is Ignored, `no reducer for <message> in <variants>` when no variant has a row for
it. A row that returns the instance it was given changes nothing, and with
[`equalAnswers: "value"`](#apply-flow) neither does a next of its variant with equal props. Several rows may declare
a transition in one step, a parent's and its child's included: each ends at its own end.

**Children's answers land in their parent's.** A nested row's answer is put at its position in its parent's answer. A
parent that kept the child (the same object, through `...s`) or did not answer takes the child's answer. A parent
that replaced or removed a child whose own row answered too is an Error: two rows would decide one state.

**Pure and synchronous.** A dispatch, a `disposeFlow` or a `Box.deref()` inside a row throws, and a write to `ctx`
throws in strict-mode code; each is the row's Error. A returned promise is an Error.

```typescript
defineFlow(taskState.draft, {
  signals: {
    assign: (state, { userId }) =>
      userId === "" ? StateResult.rejected("a user id is required") : taskState.assigned({ ...state, assignee: userId }),
    setPriority: (state, { priority }) => ({ ...state, priority }),
  },
});
```

A sibling read by name, in a module that imports only the types of the other definitions:

```typescript
type Defs = { safety: typeof safety; trigger: typeof trigger };
const gunSignals = { arm: defineSignal("arm"), fire: defineSignal("fire") };

const safety = defineState<{ armedBy: string }, Defs>()
  .name("safety")
  .signals(gunSignals)
  .variant("on", { initial: true })
  .variant("off")
  .build();

const trigger = defineState<{ shots: number }, Defs>()
  .name("trigger")
  .signals(gunSignals)
  .variant("idle", { initial: true })
  .variant("fired")
  .build();

defineFlow(trigger.idle, {
  signals: { fire: (s, _signal, ctx) => (isIn(ctx.read("safety"), "off") ? trigger.fired({ shots: s.shots + 1 }) : s) },
});
```

#### Outcome rows

An outcome's row is written on its declaration, `ok<D>().row((state, data, ctx) => ...)`, with no annotation:
`state` is the node's instance typed as the variant's props, `data` the outcome's data as its declaration types it,
and `ctx` a row's. An outcome without a row is its declaration alone. `.row()` returns a frozen copy of the
declaration that carries the row and has no `.row()` of its own, so a set of outcomes several handlers share takes a
different row in each. Which outcomes take a row, by the handler's moment:

| `on` | A row is required on | A row may stand on | The row |
|---|---|---|---|
| `enter`, `update`, `transition` | an ok outcome with data | no other outcome | folds the data into the node, in the handler's step |
| `background` | an outcome with data, and a rejected one | every other outcome | decides the outcome's step, as a signal's row does |
| `exit`, `commit`, `call` | no outcome | no outcome | none: their outcomes fold nowhere. An exit's or a call's rejected outcome refuses the step; an exit's may carry data, which the `failure` row gets |

A missing row and a row where none may stand do not compile, and the error stands at the outcome. Until it is fixed,
the refs the flow returns lose their types, so the code that names them reports errors of its own: fix the state file
first.

- **A fold** (enter, update, transition) returns props or an instance of the node's variant, with the data folded into
  the instance the handler entered or updated (a transition's next, before its end step). Folds happen after the
  step's enter handlers, in the order the handlers answered, the update handlers' first; the handlers saw the instance
  as the row declared it, and the commit, the commit handlers and the events see it folded. `ctx` reads the step's
  target as folded so far. In a step into failed, the `failure` row runs first. A fold that cannot happen refuses the
  step as a handler's refusal does (see [Failed](#failed)): a row that returns another variant, throws, returns a
  promise or changes a nested state.
- **A background outcome's row** decides the outcome's step at the node whose handler answered, as a signal's row
  does: it may move the node, declare a transition or ask for a call of its own flow (see
  [StateResult.call](#state-result-call)). The outcome's kind does not decide the step: it is the kind of the
  outcome's record. So a rejected outcome refuses nothing by itself, and an ignored one may move the node: the row
  says what each means. Without a row, an ok or ignored outcome changes nothing at its node; when no state takes it
  either, its step is Ignored.

#### Outcomes of other states

A variant takes outcomes of other states' handlers under `takes`, a list of entries `{ from, rows }`. `from` returns
the refs of the handlers that declare the outcomes; `rows` has one row per outcome name, `(state, data, ctx) => props |
instance | StateResult`, which takes that outcome of every handler `from` returns. `data` is typed from their
declarations, the union of theirs, and a name none of them hands on does not compile.

- **`from` is a function**, called once every module has loaded: at `applyFlow`, or at the first send that reaches a
  variant whose `defineFlow` ran later. It delays only the read of the refs; every other value a module reads while it
  loads must exist by then. It returns an array literal, or a tuple written `as const` that several entries share
  (`const kindLoads = [hlsLoaded.load, webrtcLoaded.load] as const`); an array typed `HandlerRef[]` does not compile,
  nor does an empty one.
- **What can be taken** is what a handler hands on to other states: every outcome of a background handler, in its own
  step, and the ok outcome with data of an enter, update or transition handler, in the step that folds it. A refusal
  reaches the failed state's `failure` row instead; any other outcome reaches no other state.
- **How it runs.** The row runs in the step that takes the outcome, at every node whose variant's `takes` names the
  answering handler, a node of the handler's own state in another variant included. It runs on the snapshot the step
  started from, and its answer commits with the step.
  - Props, an instance of the node's own state or `StateResult.ok(next)` is an answer; an Ignored answers nothing.
  - A Rejected, an Error or a throw refuses the step.
  - A transition, a failed or a call is an Error (SF056).
  - An answer for a node the step changed already is an Error, since two answers would decide one state. So is an
    answer at or below a transition's declaring node in its temp step, unless its next and failed both keep that node.
  - In a step into failed, which commits whatever happens, an outcome whose answers refuse is left out, and its Error
    joins the result.
- **Limits.** A variant takes one handler's outcome once: two entries that list one handler, each with a row of one
  name, throw SF105 at `applyFlow`. A row that names a handler of a state the target never holds compiles and never
  runs. Two flows that take each other's outcomes need a written type on one of them: TypeScript infers no two consts
  that name each other.

```typescript
// The driver's rows: play declares the transition into active; activating's stop is an abort row.
const idle = (d: Infer<typeof driverState>) => driverState.idle({ ...d, url: "", manifest: null, reason: null });

defineFlow(driverState.idle, {
  signals: {
    play: (d, { url }) =>
      StateResult.transition(
        driverState.active({ ...d, url, manifest: null, reason: null }),
        driverState.activating({ ...d, url, reason: null }),
        driverState.failed({ ...d, url, manifest: null }),
        { timeoutMs: 5000 },
      ),
  },
});
defineFlow(driverState.activating, { signals: { stop: idle } });
const driverActive = defineFlow(driverState.active, {
  signals: { stop: idle },
  handlers: {
    // The work of the transition into active; its loaded folds the manifest into next.
    fetchManifest: {
      on: "transition",
      args: (d) => ({ url: d.url }),
      outcomes: {
        loaded: ok<{ manifest: Manifest }>().row((d, { manifest }) => ({ ...d, manifest })),
        noManifest: rejected(), // The url has no manifest.
      },
    },
    // Put the media on the screen and take it off.
    attach: {
      on: "enter",
      args: (d) => ({ manifest: d.manifest }),
      outcomes: { attached: ok(), nothingToAttach: rejected() },
    },
    detach: { on: "exit", args: () => ({}), outcomes: { detached: ok() } },
  },
});
// failed gets the reason of the failure that led to it, and shows it once committed.
const driverFailed = defineFlow(driverState.failed, {
  signals: { stop: idle },
  handlers: { showFailure: { on: "commit", args: (d) => ({ reason: d.reason }), outcomes: { shown: ok() } } },
  failure: (d, { reason }) => ({ ...d, reason: reason ?? null }),
});

// Another state takes the driver's loaded, in the step that folds it into the driver.
const tracksState = defineState<{ list: string[] }>()
  .name("tracks")
  .signals(playerSignals)
  .variant("none", { initial: true })
  .variant("listed")
  .build();

defineFlow(tracksState.none, {
  takes: [
    {
      from: () => [driverActive.fetchManifest],
      rows: { loaded: (t, { manifest }) => tracksState.listed({ list: manifest.tracks }) },
    },
  ],
});
```

### applyFlow

Puts the states on a target, and registers the implementations of their handlers.

```typescript {% shorthand=true %}
function applyFlow(
  target: object,
  states: StateDefinition[],
  initializer: (sm: StateManager) => void,
  config?: FlowConfig,
): void
```

The target holds each state's initial props under the state's name, or an instance of the state, whose props are
taken; `applyFlow` replaces them with an instance of the initial variant built from those props, or with the instance
`start` gives under the state's name. No handler runs for it, and its nested
states enter nothing. The order of `states` is the order in which the rows run and the states' handlers take their
turns at each moment.

`applyFlow` throws for an argument that is not a state definition, a state whose props the target lacks, an initial
instance that holds a transitional variant at any depth, or an asynchronous one unless `start` gave it, and a
`takes` whose `from` throws or lists one handler's outcome twice (SF105), for the variants of every definition the
states hold or whose `.holds()` name them.

`FlowConfig`, every field optional:
- `logHandlers: StateFlowLogHandler[]`: the flow's log handlers; absent or empty means `consoleLogHandler`.
- `timers: { setTimeout(callback, ms), clearTimeout(handle) }`: what every timer of the flow goes through: a
  transition's timeout, a background handler's timedOut, an accepted abort's wait, the deliveries of events and
  subscribers, and the waits of `settled`. Absent means the global functions, looked up at each call, so fake timers
  installed after `applyFlow` apply. The engine calls them as methods of the object: for the global functions, pass
  `globalThis` or functions bound to it. A callback must run after `setTimeout` returns, and `clearTimeout` must
  ignore a handle whose timer ran or was cleared. A test passes the tools' [TestClock](#test-clock) to control time.
- `equalAnswers: "identity" | "value"`: when a row's answer counts as no change; `"identity"` by default.
- `start: { [stateName]: instance }`: states to start from, for tests and tools that begin in the middle of a
  session (below).

**Equal answers.** With `equalAnswers: "value"`, a next of the given instance's variant whose props equal its props
counts as that instance: no handler runs and nothing commits there, and events, subscribers and the log see no
change. Props are equal when they have the same own enumerable keys and equal values under each. Two values are equal
when they are the same by SameValueZero (`===`, except that `NaN` equals `NaN`), and otherwise only as follows:

| Both values are | Equal when |
|---|---|
| `Box`es | they wrap the same value by `===` (`Box.equals`), so two boxes of `NaN` differ |
| `FrozenSet`s | each has every element of the other, by the set's own lookup |
| `FrozenMap`s | each has every key of the other, with equal values |
| arrays | they have one length and equal elements at each position, a hole equal only to a hole |
| plain records | they have the same own enumerable keys and equal values under each |

A nested state, an `Items` and any other object are equal only when `===`. A temp and a failed compare by identity in
either mode, so a failed with equal props still runs its `failure` row. `"value"` costs one walk of the props for each
answer whose next is another instance of its node's variant.

**Starting from given states.** Under a state's name, `start` gives the instance the flow takes as that state's
committed one, in place of the initial variant built from the target's props. The target still needs props under that
name, and a state not named in `start` starts from them as usual:

```typescript
const resumed = { driver: { url: "", manifest: null, reason: null } };

applyFlow(resumed, [driverState], () => {}, {
  start: { driver: driverState.active({ url: "https://example.com/a", manifest: fakeManifest, reason: null }) },
});
```

Nothing runs for the start: no handler, no log entry, no background handler, so the instance may be in an
asynchronous variant, with no transition pending. Events compare the first delivery point with it. The checks of an
initial instance that still apply: a variant marked transitional is refused (a temp without that mark is an ordinary
state). Nothing else is checked: a name that
matches no state of the flow is ignored, and an instance of another definition is taken as it is. Its
`DisposableBox`es follow the rules of [DisposableBox](#disposable-box): a box given to two flows is disposed by the
first to drop it.

#### Registering handlers

The initializer gets a `StateManager`, which registers the implementation of each declared handler by the ref its
variant's `defineFlow` returned:

```typescript {% shorthand=true %}
interface StateManager {
  implement<R extends HandlerRef>(handler: R, implementation: Implementation<R>): void;
}

type Implementation<R extends HandlerRef> = (
  args: ArgsOf<R>,                                       // what the declaration's builder made, or the call's row passed
  tools: { answer: Answers<R>; signal?: AbortSignal },   // no signal for an exit or a commit handler
) => AnswerOf<R> | Promise<AnswerOf<R>>;
```

- An implementation is typed from its declaration: its arguments, and in `answer` one factory per outcome,
  `answer.loaded({ manifest })` for one with data and `answer.noManifest()` for one without. It runs for every node
  whose variant's flow declares the handler.
- An **enter**, **update**, **exit** or **call** handler answers at once, inside its step; a promise does not
  compile, and one that reaches the engine is an Error that refuses the step (SF050). A **transition** handler answers
  by a promise; anything else is an Error that ends the transition in its failed (SF052). A **background** or
  **commit** handler answers either way.
- At every moment, an answer that no answer factory of the handler made, another handler's outcome included, is an
  Error (SF053) and counts as a throw of that moment: the step is refused, the transition ends in its failed, a
  background handler's `threw()` answers it or its record is `error`, a commit handler's is logged.
- `signal` is the AbortSignal of the handler's moment. An enter, update or call handler gets the step's, which aborts
  when the step does not commit, whatever kept it from committing; nothing undoes what the handler did, so on the abort
  it releases what it made in that call. Once the step commits the signal never aborts, also in a step into failed. A
  transition handler gets its transition's (see [StateResult.transition](#state-result-transition)). A background
  handler's aborts when its answer will not be taken: a step left the variant at its node, or its arguments changed (a
  `TransitionAborted` of kind `dropped`), its timedOut passed (`timeout`), or `disposeFlow` ran (`disposed`). An exit
  and a commit handler get none: an exit releases, and makes nothing to release.
- Every declared handler of every definition the flow holds or whose `.holds()` name them needs an implementation:
  the target's first send throws, naming each one that has none (SF103). A test stands in for all of them instead
  (see [replaceHandlers](#replace-handlers)). A second `implement` of one handler on one target throws (SF094).
- No implementation may send to or dispose its own target synchronously: that throws. A follow-up belongs after the
  send returns, through `lock()`.

A step runs in this order:
1. the rows, pure;
2. the exit handlers, then the update handlers, then the enter handlers, then the calls;
3. the folds of their outcomes with data, and other states' rows of those outcomes, whose handlers run in a further
   round of the same step; a [DisposableBox](#disposable-box) they leave in two places, or a disposed one they place,
   refuses the step;
4. the commit; when no lock is held, or the step is a transition's temp, the events it decides (see [Events](#events));
5. the [commit delegates](#commit-delegates) of its handlers' outcomes;
6. the commit handlers;
7. the disposal of the [DisposableBoxes](#disposable-box) the step carried that the committed states no longer hold;
8. the background handlers: those of the variants it left are aborted, those still running whose arguments it changed
   (or whose builder throws) are aborted and start again, and those of the variants it entered start.

An exit, update, enter or call handler's rejected outcome, or its throw, refuses the step. The other handlers of its
moment still run, their refusals merge in the order they were called, and nothing after that moment runs: the step's
commit delegates are dropped. Without a failed declared, nothing commits and the result is the merged refusal; with
one, the node goes to its failed (see [Failed](#failed)). An ignored outcome refuses nothing: only an ok outcome with
data folds, so no row takes it, and the step commits as it would with ok; a transition handler's lets its transition
end at next. Where
"nothing to do" must keep the node where it is, the row decides it before the variant is entered, or the handler
declares that outcome rejected. A background handler's ignored outcome is a step of its own, which its row decides,
as any of its outcomes is (see [Outcome rows](#outcome-rows)).

The player whose `driverState` is defined above:

```typescript
function playerHandlers(sm: StateManager): void {
  // The work: the request takes the transition's signal, so an abort or the timeout cancels it.
  sm.implement(driverActive.fetchManifest, async ({ url }, { answer, signal }) => {
    const manifest = await fetchManifest(url, { signal });
    signal.throwIfAborted();
    return manifest === null ? answer.noManifest() : answer.loaded({ manifest });
  });

  // The end step's enter handlers run after the work's outcome folded, so the manifest is in props.
  sm.implement(driverActive.attach, ({ manifest }, { answer }) => {
    if (manifest === null) {
      return answer.nothingToAttach();
    }
    attach(manifest);
    return answer.attached();
  });
  sm.implement(driverActive.detach, (_args, { answer }) => {
    detach();
    return answer.detached();
  });

  sm.implement(driverFailed.showFailure, ({ reason }, { answer }) => {
    showError(reason);
    return answer.shown();
  });
}

const player = { driver: { url: "", manifest: null, reason: null } };
applyFlow(player, [driverState], playerHandlers);

{
  await using send = await lock(player);
  await send(playerSignals.play({ url: "https://example.com/a" })).done();
}
String(stateVar(player.driver)); // "driver.active"
player.driver.manifest === fakeManifest; // true
```

The link of [Declared handlers](#declared-handlers), on a connection that opens at once:

```typescript
const net = { link: { url: "", conn: null, reason: null } };

applyFlow(net, [link], (sm) => {
  sm.implement(linkUp.connect, async ({ url }, { answer }) =>
    answer.connected({ conn: DisposableBox.of(openConnection(url)) }),
  );
  sm.implement(linkUp.sendPing, ({ conn }, { answer }) => {
    conn.deref().send("ping");
    return answer.sent();
  });
});

let opened: Result | undefined;
{
  await using send = await lock(net);
  // done() waits for connect's answer to be taken, in a step of its own under this lock.
  opened = await send(linkSignals.open({ url: "wss://example.com" })).done();
}
opened.outcomesOf(linkUp.connect).map(({ name }) => name); // ["connected"]
String(stateVar(net.link)); // "link.up"
net.link.conn !== null; // true
```

### Events

A state declares its events; the engine decides them at its delivery points and delivers each payload to the event's
listeners.

```typescript {% shorthand=true %}
interface EventRef<P = unknown> {
  readonly id: string; // "<state>.<name>"
}

function listen<P>(
  target: object,
  event: EventRef<P>,
  listener: (payload: P, at: { path: string; key: unknown }) => void,
): Disposable
```

- `.events({ name: (before, after, ctx) => payload | undefined })` declares them; `state.events.<name>` is the ref
  `listen` takes, typed by the payload its builder returns. A builder gets a node of the state as the last delivery
  point found it and as this one finds it, each undefined where the node held no instance of the state, and the same
  instance where it did not change, and returns the payload, or undefined for none. `ctx.key` is the node's key in its
  parent's Items, and `ctx.read(name)` gives another top-level state's `{ before, after }`.
- The delivery points: a commit made while no lock is held or being taken, at once after it; under a lock, a declared
  transition's temp step, as its wait starts, and the step that ends it (its next state, its failed state or an
  accepted abort's step), as it commits, so the application sees the temporary variant while the work runs and where
  the work ended; and a lock's release, for every other commit made while the lock was held or being taken. Each
  compares the states of the last delivery point with the committed ones, so a node changed twice under one lock
  tells once.
- An event runs for every node of its state that differs between the two, a nested state's once per such node, so an
  Items tells one per item that changed; a top-level state's runs at every point that found anything changed, which
  lets it read other states through `ctx.read`.
- Where a prop that holds one of several states now holds an instance of another of them, the old node ended and a
  new one began: the old state's events get `(old, undefined)`, then the new one's `(undefined, next)`. No builder gets
  an instance of another state.
- A payload reaches each listener on a later turn of the flow's timers, with the node's path, as the log names it, and
  its key, while the listener is registered: once its Disposable removed it, a payload decided before does not reach
  it. A throw from a builder is listed in the log entry and delivers nothing; a throw from a listener goes to
  `console.error`. Nothing an event does can break a commit.
- A commit's events are in the log entry of the step that decided them; a lock's release that decided any writes an
  entry of its own, whose message is `release`, unless only muted sends committed under the lock since the last
  delivery point.
- A step that is a delivery point decides its events before its commit delegates run, so what a delegate starts is
  heard after them.
- A payload decided under a lock may reach its listener while the lock is still held: a listener that sends takes the
  lock (`lock()`), since a bare `dispatch()` throws while one is held (SF018).

```typescript
using failures = listen(player, driverState.events.failed, ({ reason }) => showError(reason));
```

`listen` throws for a target that is no flow or a disposed one. Await [settled](#settled) after releasing the lock to
have every payload delivered.

### replaceHandlers

Stands in for every declared handler of one target, for tests and tools.

```typescript {% shorthand=true %}
function replaceHandlers(
  target: object,
  standIn: (handler: HandlerRef, at: { on: string; path: string }) => (args: object, tools: object) => unknown,
): Disposable
```

Until the returned Disposable is disposed, each time the engine would call an implementation of a declared handler of
`target`'s flow, registered or not, it calls `standIn(handler, { on, path })`, with the moment the handler is
declared at and the path of the node it runs on, and calls the function that returns as it would call the
implementation: with the handler's arguments and its tools, `answer` and its moment's `signal`. So a product built as
production builds it runs on stand-ins alone, and other targets keep their handlers. The engine checks a stand-in's
answer as it checks an implementation's (see [Registering handlers](#registering-handlers)).

A stand-in answers `noOutcome` to let its handler do nothing: an ok that names no outcome, so the step goes on,
nothing folds and no record names it; a transition's work is OK, and a background handler ends with no step. No typed
implementation can return it.

While it is in force every declared handler counts as set. Its dispose puts the implementations back, and the
target's next send checks again that every declared handler has one (SF103); a transition's end or a background
answer already under way runs with what is set then. A later call replaces an earlier one's stand-in, and the earlier
one's dispose then changes nothing. The tools' [dummies](#dummies-and-stand-in-box) are built on it.

```typescript
const sim = { driver: { url: "", manifest: null, reason: null } };
applyFlow(sim, [driverState], playerHandlers);

// A transition handler answers by a promise; every other handler may answer at once.
using quiet = replaceHandlers(sim, (_handler, { on }) => (on === "transition" ? async () => noOutcome : () => noOutcome));
{
  await using send = await lock(sim);
  await send(playerSignals.play({ url: "https://example.com/a" })).done();
}
String(stateVar(sim.driver)); // "driver.active"
sim.driver.manifest === null; // true
```

### lock

Acquires the target's lock for a sequence of signals. Used with `await using`.

```typescript {% shorthand=true %}
async function lock(target: object, label?: string): Promise<DispatchFn>

type DispatchFn = ((signal: Signal, options?: DispatchOptions) => Result) & {
  [Symbol.asyncDispose](): Promise<void>; // releases the lock
};
```

- The claim is made synchronously, inside the call: locks are served in the order `lock()` was called (FIFO). The
  holder then waits for any pending transition before `lock()` resolves.
- `send(signal, options?)` dispatches while the lock is held. While a declared transition is pending, `send` queues the
  signal and returns a pending result: queued signals are reduced in order after the last pending transition ends,
  and each one's `done()` resolves to its own result. `send(signal, { abort: true })` aborts pending transitions
  instead (see [Aborting a transition](#aborting-a-transition)).
- A background handler's answer is taken under the lock whose send started it while that lock is held, so `done()`
  awaited inside that lock resolves. Awaited under a later lock of the same target, the answer's step waits for that
  later lock's release, which the awaiting holder never reaches: it never resolves. Release the lock before awaiting
  `done()`, as the README's `Microphone` does.
- The release waits until no transition is pending, also one that an abort or a queued signal started, then decides
  the events of the commits made under the lock since its last delivery point, and hands the lock to the next caller.
- `send()` throws once the lock is released, inside a row, and inside the target's own step, unless the flow is
  disposed (below); the target's first send also throws while a declared handler has no implementation (SF103).
- `label` buffers the section's log entries and flushes them under one console group on release.
- `lock()` rejects for a target that is no flow. Once `disposeFlow` ran, every send answers `Rejected`
  `<name> is disposed`, with no log entry and nothing dispatched, whatever its lock: one taken before, one whose wait
  for its turn or for a pending transition the dispose ended, or one asked for afterwards, which `lock()` resolves at
  once to a sender that holds no lock. No caller needs a catch, and `.expect(ResultKind.OK)` on the result throws, as
  for any kind it does not list. The release of a lock taken before still flushes the entries its label buffered.

```typescript
async function configure() {
  await using send = await lock(app, "configure");
  await send(signals.activate()).done();
  await send(signals.configure({ setting: "value" })).done();
} // the lock is released here, and the two entries log under one "configure" group
```

### tryLock

Takes the target's lock only when the lock is free and no declared transition is pending. It never waits: otherwise it
returns `null` and claims no place in the lock's queue.

```typescript {% shorthand=true %}
function tryLock(target: object): DispatchFn | null
```

- The lock it returns is `lock()`'s without a label, released by `await using` in the same way.
- It serves a periodic check, which must judge after the reports sent before it. Locks are served in the order asked
  for, so a check that waits in `lock()` gets the lock before the reports that arrived during its wait: they queue
  behind it, and the states it reads lack them. `tryLock` takes only a free lock, which every earlier caller has
  released; with `null`, the check skips this turn and judges at the next.
- On a disposed flow it still takes a free lock, and the lock's send answers `Rejected` (see
  [disposeFlow](#dispose-flow)).

```typescript
setInterval(async () => {
  await using send = tryLock(app); // await using skips null: there is nothing to release
  if (send === null) {
    return; // another caller holds the lock, or a transition is pending: check at the next tick
  }
  send(signals.stallCheck());
}, 500);
```

### dispatch

Dispatches a signal without a lock.

```typescript {% shorthand=true %}
function dispatch(target: object, signal: Signal, options?: DispatchOptions): Result

interface DispatchOptions {
  abort?: boolean; // abort the pending declared transitions with this signal
  mute?: boolean | "ignored"; // true: write no log entry (none of a transition it declares either);
                              // "ignored": write none only when the result is Ignored
}
```

A bare `dispatch()` throws while a lock is held or a transition is pending, inside a row, and inside the target's own
step. It serves synchronous teardown (`beforeunload`), bootstrap before any lock exists, and the abort of a
transition whose lock another caller holds: `dispatch(target, signal, { abort: true })` skips the lock. With nothing
pending an abort is an ordinary dispatch, except that under a held lock it returns Rejected instead of throwing.
Every other caller sends through [lock](#lock), so its signals queue instead of throwing.

It returns a Result; while a declared transition runs, a pending `InTransition` result, whose `done()` resolves to the
end. `.expect()` on an `InTransition` result is checked at `.done()` (see [Result](#result)), so a dispatch that may
start a transition chains `.done()`.

```typescript
window.addEventListener("beforeunload", () => {
  dispatch(app, signals.teardown());
});

// Abort a transition another caller's lock is waiting on.
dispatch(app, signals.cancel(), { abort: true });
```

### sync

Waits until no declared transition is pending on the target, also one that an abort or a queued signal starts
when the previous one ends.

```typescript {% shorthand=true %}
async function sync(target: object): Promise<void>
```

A transition handler must not await `sync()`, `lock()` or `send()` on its own target: it would wait behind its own
transition until the timeout.

```typescript
await sync(player);
console.log(String(player.driver)); // the state the transition reached
```

### settled

Waits until the flow has nothing left to deliver.

```typescript {% shorthand=true %}
async function settled(target: object): Promise<void>
```

It resolves once every delivery set on the flow's timers has run (the payloads of events and the changes of
subscribers), including the deliveries their own commits set, once the locks they asked for were served, and once no
declared transition is pending. A lock a delivery asks for synchronously is served: `lock()` claims its place in the
queue inside the call, and `settled` takes the lock after it and releases it at once. A lock asked for after an await
of the delivery's own may come later and is not waited for. With nothing to deliver, the lock free and no transition
pending, it resolves without waiting for a timer.

On a disposed flow it waits for the deliveries set before `disposeFlow` and takes no lock. It rejects for a target
that is no flow, and when `disposeFlow` runs while it waits for the lock, behind its holder or for the transition that
lock waits for. A caller that holds the target's lock must not await it: its own `lock()` would wait for that holder.

```typescript
await settled(player); // every payload decided so far has reached its listeners
```

### subscribeFlow

Subscribes to every committed change on a flow, nested states included, observation-only: for a UI binding that must
see each commit, where an [event](#events) tells only at its delivery points, once for the commits between two of them.

```typescript {% shorthand=true %}
function subscribeFlow(target: object, subscriber: (change: FlowChange) => void): Disposable

interface FlowChange<T = unknown> {
  flowName: string;      // the target's flow name
  stateName: string;     // the state that changed; for a nested node, its instance's state
  path?: string;         // a nested node's path, e.g. "media.producers[cam]"; absent on a top-level state
  prevVariant: string;   // e.g. "paused"; "(none)" where a nested position was empty
  nextVariant: string;   // e.g. "playing"; "(none)" where a nested position empties
  prev: T;               // the instance before, frozen; undefined where a nested position was empty
  next: T;               // the instance after, frozen; undefined where a nested position empties
  signal: string;        // the string form of the message that drove the step
  dispatchOrder: number; // the dispatchOrder of the log entry of the step that committed it
}
```

One `FlowChange` is delivered per node that changed in a commit: each top-level state that changed, then each nested
node inside it that changed, in pre-order. Each change reaches each subscriber on its own turn of the flow's timers,
after the commit; a subscriber disposed meanwhile gets nothing more. A subscriber has no handle to dispatch or change
state, and its throw is reported with `console.error` without affecting the step or the other subscribers. A
transition commits twice, its temp step and its end, and each delivers the changes it made. With no subscriber, a
step builds no `FlowChange`.

```typescript
using sub = subscribeFlow(app, (change) => {
  console.log(`${change.path ?? change.stateName}: ${change.prevVariant} -> ${change.nextVariant}`);
});
```

### addFlowTap

Adds a tap that every flow of the page tells, for tools that record a session or stand in from a target's first
send; application code uses [events](#events) and [subscribeFlow](#subscribe-flow).

```typescript {% shorthand=true %}
function addFlowTap(tap: FlowTap): () => void // returns the function that removes the tap

type FlowTap = {
  dispatched(target: object, signal: Signal): void;
  handled(
    target: object,
    kind: "exit" | "update" | "enter" | "call" | "transition",
    call: { readonly name: string; readonly instance: StateInstance },
    result: Result,
  ): void;
  ended(target: object, step: FlowTapStep): void;
};

type FlowTapStep = {
  signal: Signal;
  abort: boolean;
  result: Result;
  transition: "temp" | "final" | "failed" | undefined;
  pending: boolean; // whether a declared transition is pending once this step ended
  changes: ReadonlyArray<{ stateName: string; old: StateInstance | undefined; next: StateInstance | undefined }>;
  events: ReadonlyArray<{ event: string; stateName: string; error?: string }>;
  unsettled: ReadonlyArray<{ readonly name: string; readonly instance: StateInstance }>;
};
```

`dispatched` is told that a message is dispatched to `target`, before its rows run: a send, a bare dispatch, a queued
send at its turn, an abort when it is sent, a background handler's answer at its turn (a message of kind outcome), a
muted dispatch, and one its rows refuse or ignore. It is told before the target's first send checks that every
declared handler is set, so a tool can stand in from that send; a `dispatched` that the check refuses has no `ended`.
`handled` is told what a handler of `kind` gave in `call`, one call of a step on one node: what an exit, update, enter
or call handler answered, or what a transition handler's promise settled to, a throw as its `Error`. `result.outcomeName`
names the declared outcome, and `result.data` the data of a rejected one. `call.name` is the node's path as the log
names it and `call.instance` the instance the handler got; every handler of one call is told with the same `call`
object. A commit handler is not told, since it runs after the commit and changes no state, nor a background handler,
whose answer comes to `dispatched`.

`ended` is told once for every log entry a step writes, a muted one's too, once the step and its commit handlers ran:
inside the dispatch, except for a transition's end and an accepted abort's step, when the work settles or the wait ends.
`step.result` is what the dispatch returns, except for a temp step, which gets a pending result of the same ends; on a
transition's end it is what `done()` resolves to. `step.events` are the events the step decided as a delivery point;
a release decides its own and tells no tap. Every `dispatched` whose dispatch returns is followed by exactly one
`ended` with the same signal object, a refused step and a refused abort included; a transition's end adds one more,
marked final or failed; an accepted abort drops that end, and its own `ended` lists the works left unsettled; a
transition pending at `disposeFlow` gets none. A tool pairs an `ended` with its `dispatched` by the signal's identity,
and a late answer with the call an `ended` listed as unsettled by the call's. A dispatch that throws is outside this,
and so is a tap added or removed in the middle of a step.

`dispatched` and `handled` are told inside the step, before the step commits, except a late answer: one that settles
once the transition ended (its timeout, another work's refusal, an abort, `disposeFlow`) is told after that end
committed. A tap is told of every flow of the page, so it compares `target` with the one it records. While a tap is
told, its dispatch or send to that target and its `disposeFlow` of it throw, as in a handler, and the throw is
reported as the tap's own: to `console.error`, and the step and the other taps go on. A tap added or removed during a
telling changes the next telling only.

```typescript
const told: string[] = [];
const remove = addFlowTap({
  dispatched: (t, signal) => t === player && told.push(String(signal)),
  handled: (t, kind, call, result) => t === player && told.push(`${kind} ${call.name} ${ResultKind[result.kind]}`),
  ended: (t, step) => t === player && told.push(`ended ${String(step.signal)} ${ResultKind[step.result.kind]}`),
});
```

### listStates, listHandlers and declaredTree

List what a flow is made of, as plain data `JSON.stringify` writes as it is. Neither adds anything to a dispatch.

```typescript {% shorthand=true %}
// StateDefinition<any, never, any, any> is the type every built definition fits.
function listStates(states: readonly StateDefinition<any, never, any, any>[]): Array<{
  name: string;
  signals: string[];
  facts: string[];
  holds: Record<string, string[]>;
  events: string[];
  variants: Array<{
    name: string;
    initial: boolean;
    transitional: boolean;
    async: boolean;
    signals: string[];
    facts: string[];
    handlers: Array<{
      name: string;
      id: string;
      on: string;
      outcomes: Array<{ name: string; kind: string; timeoutMs?: number; row: boolean }>;
    }>;
    takes: Array<{ handler: string; outcomes: string[] }>;
  }>;
}>

function listHandlers(target: object): Array<{
  variant: string;
  kind: string;
  name: string;
  set: "stand-in" | "implementation" | null;
}>

function declaredTree(
  states: readonly StateDefinition<any, never, any, any>[],
): Set<StateDefinition<any, never, any, any>>
```

`listStates` lists the definitions it is given and those their `.holds()` declare, at any depth, each once, in
pre-order: each one's name, the signals and facts it takes, by prop the names of the states its `.holds()` lets it
hold (a list always, of one where `.holds()` names one state), its declared events, and its variants in the order of
the definition's keys (the order of the `variant()` calls, with names that are integers first). Each variant has its
marks (the options of `variant()`), its declared handlers, each with its id, its moment and its outcomes' names,
kinds and `row`, whether the outcome carries a row, a timedOut's with its deadline as `timeoutMs`, and the names of its
rows by the groups of `defineFlow`:

- `signals` and `facts`: the messages it has a row for, in the order given to `defineFlow`.
- `takes`: one per ref an entry of its `takes` lists, the handler's id with the outcomes the entry takes; empty when
  it takes none.

None is listed before `defineFlow`, and none mapped to `undefined` there. Transitions are not listed: one exists only
as what a row returns.

`listHandlers` lists every handler the flow of `target` declares, on every definition its states hold or whose
`.holds()` name them, at any depth: its variant as `<state>.<variant>`, its moment as `kind`, its declared name, and
`set`, what runs for it: `"stand-in"` while [replaceHandlers](#replace-handlers) is in force, else
`"implementation"`, else `null`, which a send refuses (SF103). It throws for a target that was never applied, or whose
flow was disposed.

`declaredTree` gives the definitions it is given and those their `.holds()` declare, at any depth, each once, in the
order `listStates` lists them: every definition a flow applied with `states` can hold, read from the definitions
alone.


```typescript
const mute = defineSignal("mute");
const unmute = defineSignal("unmute");
const audio = defineState<{ volume: number }>()
  .name("audio")
  .signals({ mute, unmute })
  .variant("unmuted", { initial: true })
  .variant("muted")
  .build();
defineFlow(audio.unmuted, { signals: { mute: (s) => audio.muted(s) } });
const audioMuted = defineFlow(audio.muted, {
  signals: { unmute: (s) => audio.unmuted(s) },
  handlers: { silence: { on: "enter", args: () => ({}), outcomes: { silenced: ok() } } },
});

const speaker = { audio: { volume: 1 } };
applyFlow(speaker, [audio], (sm) => {
  sm.implement(audioMuted.silence, (_args, { answer }) => answer.silenced());
});

listStates([audio]);
// [{ name: "audio", signals: ["mute", "unmute"], facts: [], holds: {}, events: [], variants: [
//   { name: "unmuted", initial: true, transitional: false, async: false, signals: ["mute"], facts: [],
//     handlers: [], takes: [] },
//   { name: "muted", initial: false, transitional: false, async: false, signals: ["unmute"], facts: [],
//     handlers: [
//       { name: "silence", id: "audio.muted.silence", on: "enter",
//         outcomes: [{ name: "silenced", kind: "ok", row: false }] }], takes: [] }] }]
listHandlers(speaker);
// [{ variant: "audio.muted", kind: "enter", name: "silence", set: "implementation" }]
```

### disposeFlow

Tears a flow down.

```typescript {% shorthand=true %}
function disposeFlow(target: object): void
```

It removes the flow's implementations and stand-in, then disposes every [DisposableBox](#disposable-box) the final
states hold. Each state property keeps the instance committed last, the temp when a declared transition is pending.
No handler runs, so no exit handler runs. A pending declared
transition ends with no further commit: its `done()` resolves to an Error, in which each of its transition handlers
gives a record of kind `error` carrying a `TransitionAborted` of kind `disposed`; so do the `done()` of an abort waiting
for its work and of every signal queued behind it, and the work's signal aborts last; the boxes of its next and of its
work's outcomes are disposed then, or as a later answer settles. Every running background handler is aborted the same
way: the `done()` of the send that started it gets a record of kind `dropped`, and its late answer is dropped, with its
boxes. From then on every send answers `Rejected` `<name> is disposed`, whatever its lock, one taken before included,
and every `lock()` still waiting, or called afterwards, gets such a sender (see [lock](#lock)); `tryLock()` hands one
while no lock is held, and `null` while one is. Every other call on the target afterwards throws a `StateFlowError`
`<name> is disposed [SF008] <fix>`, except [settled](#settled) and `disposeFlow`: a second call does nothing, so a
listener of the work's signal may dispose its own target. The deliveries set before it still run. A lock held or being
taken at the dispose tells nothing at its release: the events that commits left for it are never decided.

`disposeFlow` throws inside a row, inside the target's own step, and for a target that was never applied.

## Result API

A row returns a `StateResult`, an implementation an outcome, and `send()` and `dispatch()` return a `Result`.

### Result

The abstract base of every result.

```typescript {% shorthand=true %}
enum ResultKind {
  OK, Ignored, InTransition, Rejected, Error
}

abstract class Result {
  readonly kind: ResultKind;
  get message(): string | null;     // Ignored, Rejected
  get error(): Error | null;        // Error
  get code(): string | null;        // the error's code, or an engine refusal's (see Error Types); null otherwise
  get data(): Readonly<Record<string, unknown>> | undefined; // what a rejected outcome carried; undefined otherwise
  get outcomeName(): string | undefined; // the declared outcome this result reports
  get outcomes(): readonly OutcomeRecord[];
  outcomesOf(handler: HandlerRef): readonly OutcomeRecord[];
  get startedAt(): number;
  get finishedAt(): number;
  in(...kinds: ResultKind[]): boolean;
  expect(...kinds: ResultKind[]): this; // throws StateFlowError for another kind; done() checks the final result too
  done(): Promise<Result>;              // a pending result's outcome; the result itself otherwise
  merge(other: Result): Result;
}
```

| Kind | Meaning |
|---|---|
| `OK` | The step committed; or a declared transition reached its next. |
| `Ignored` | No row answered; nothing committed. |
| `InTransition` | The pending result of a send while a declared transition's work runs; `done()` resolves to the end it reaches. |
| `Rejected` | A row rejected the message and nothing committed; or a handler of the step, or another state's row of an outcome, rejected it, and the nodes whose rows declared a failed went there; or, as a transition's outcome, its work (a handler's timedOut included) or its end rejected and the node went to its failed, or an accepted abort cut it off (`aborted by <signal>`); or the send came after `disposeFlow`, whatever its lock (`<name> is disposed`), and nothing was dispatched. |
| `Error` | As Rejected, for a throw or an error: a row, a handler, a fold, or a rule of the dispatch, the plan's checks included; also when a failed state's own handler or row failed, when a handler of the work outlasted the transition's `timeoutMs` (the error is a `TransitionAborted` of kind `timeout`), and when the flow was disposed during the transition. |

`done()` resolves a pending result: the end a declared transition reached, a queued send's own result once it is
reduced, or the Error of `disposeFlow` when it ended the transition first. When the send's own step, or the end of a
transition it declared, started background handlers, it resolves once each one's answer has been taken in its step,
or the handler ended. It resolves to the merge of what it would resolve to without them (the send's own result, or
the end its transition reached) with each such step's result. Background
handlers that such a step started are not waited for. `done()` does not wait for events.

`expect(...kinds)` checks what is known when it is called, and `done()` checks what comes later:

- A result that does not wait is checked at once.
- An `InTransition` result is checked only when `done()` resolves, against the end it resolves to.
- A result that waits for background handlers only has its step's kind: OK, or Rejected or Error when the step
  committed a failed state that starts a background handler. It is checked at once by that kind, and again when
  `done()` resolves.

So `.expect(ResultKind.OK)` throws at the call when the send's own step was refused, also when the caller does not
await the background work. A kind only the final result can have is expected on it:
`(await send(signal).done()).expect(ResultKind.Rejected)`.

`outcomes` are the records of the declared handlers a send ran, one per handler and node. On the send's own result,
those of the exit, update, enter and call handlers of the steps it ran before it returned, in the order of the calls;
on the result `done()` resolves to, in one order whatever the timing: those of the send's own result, then each
transition's end's, in the order of the transitions' nodes, then, per background handler in the order they started,
the handler's own record and those of its answer's step. A commit handler's outcome is only logged.
`outcomesOf(handler)` gives the records of one handler, typed by its declaration. It is a list because a handler runs
for every node in its variant: one record per node it ran on. `outcomeName` names the declared
outcome a result reports (a merge keeps the winning result's), and is undefined when no declared handler answered it.

`merge(other)` combines two results into a new one: Error > Rejected > OK > Ignored. Of one kind the first wins,
except that two Ignored join their messages, and two Errors become one Error whose `error` is an `AggregateError`
of both and whose message joins theirs (`"a; b"`). The new result keeps the winner's `data`, so an Error that wins
carries none. Merging a pending result throws. The engine merges the verdicts of the rows of one message, and the
refusals of the handlers of one moment, in the order they ran.

String forms: `OK`, `Ignored: <message>`, `Rejected: <message>`, and the error's own string for an Error.

### OutcomeRecord

One handler's outcome as a result reports it.

```typescript {% shorthand=true %}
interface OutcomeRecord {
  readonly handler: string; // the handler's id, "<state>.<variant>.<name>"
  readonly path: string;    // the node's path, as the log names it
  readonly kind: "ok" | "ignored" | "rejected" | "error" | "dropped";
  readonly name: string;
  readonly reason: string | undefined;
  readonly data: unknown;
}
```

A record of a declared outcome has its kind, its name, its data, and as `reason` the string form of its data where the
declaration gives one. Two records are the engine's, so their kind and their name are both `error`, or both `dropped`; a
declaration may name an outcome `error` too, so the kind tells them apart, and `record.kind === "error"` narrows the
type:
- `error`: the implementation or its arguments' builder threw, its promise rejected, or it answered what no factory
  made (`data` is what was thrown), and no `threw()` answered it; or the engine ended a transition handler's
  transition without its outcome: the transition's `timeoutMs` or an abort, whatever it answered, or another handler's
  refusal, a timedOut included, before it answered (`data` is the `TransitionAborted` its signal aborts with).
- `dropped`: a background handler ended unanswered, as its node left the variant, its arguments changed or the flow
  was disposed (`reason` says which).

### StateResult

What a row returns.

```typescript {% shorthand=true %}
class StateResult extends Result {
  static ok(next: StateInstance, failed?: StateInstance): StateResult;
  static transition(next: StateInstance, temp: StateInstance, failed: StateInstance,
                    options?: TransitionOptions): StateResult;
  static call(handler: string, args: object): StateResult;
  static ignored(message?: string): StateResult;
  static rejected(message: string): StateResult;
  static error(error: unknown): StateResult;
}

interface TransitionOptions {
  timeoutMs?: number; // default 500; a positive finite number up to 2_147_483_647; bounds each handler of the work
  // that declares no timedOut
}
```

`ok` and `transition` take instances: a row answers with props by returning them bare. Their instances must be of one
definition, or they throw, which inside a row is the row's Error; an instance of a state other than the row's own is
an Error when the row returns.

```typescript
defineFlow(taskState.assigned, {
  signals: {
    assign: (task, { userId }) =>
      userId === task.assignee ? StateResult.ignored("assigned already") : { ...task, assignee: userId },
    setPriority: (task, { priority }) =>
      task.priority === "high" && priority !== "high"
        ? StateResult.rejected("a high priority stays high once assigned")
        : { ...task, priority },
  },
});
```

### Failed

`failed`, in `ok` and in `transition`, is where a node goes when its entry is refused: an instance of its state.
`ok` may leave it out, and its node then stays as it was; `transition` requires it.

What led there reaches the failed state through the `failure` row of its `defineFlow`, `(state, data: FailureData,
ctx) => props | instance`, where `FailureData` is `{ kind, reason?, error?, handler?, outcome?, data? }`:

| `kind` | The failure | `reason` | `error` |
|---|---|---|---|
| `rejected` | the refusal of the step, of a transition's work or of its end step was a rejected outcome | the refusal's message (see [Declared handlers](#declared-handlers)) | `undefined` |
| `error` | that refusal was an Error: a handler threw or answered what no factory made, or an outcome did not fold | the error's message | the Error; an `AggregateError` when two merged |
| `timeout` | a handler of the work outlasted `timeoutMs` | `<path> did not reach <variant> within <ms> ms [SF035] <fix>` | the `TransitionAborted` of kind `timeout` |
| `timeout` | a handler outlasted its own `timedOut(ms)`; `outcome` is the timedOut's name and `handler` the handler's id | the outcome's name | `undefined` |
| `aborted` | an accepted abort's own step was refused, and the step into failed ends the transition it aborted in that transition's failed | the refusal's | the refusal's |

`handler` is the id of the handler whose rejected outcome refused, or of the handler that threw, when a handler did: two
handlers may declare a refusal of one name, and `handler` tells them apart. `outcome` is the name of the rejected
outcome, and `data` a frozen shallow copy of its data (see [Refusal data](#refusal-data)), when the refusal is one: of
kind `rejected`, `timeout` from a handler's timedOut (no `data`), or `aborted` when the abort's step was refused so.
`data` is untyped: a row that needs its type casts it, and names the type once, `type Refusal = { status: number }`, for
the declaration, `rejected<Refusal>(...)`, and for the cast. Of two refusals that merged, the earlier's `handler`,
`outcome` and `data`; none when an Error won. Without them the keys are absent, not `undefined`.

Every node the step into failed enters or updates, a nested state inside a failed included, gets the same data
through its variant's `failure` row, before its handlers' outcomes fold. A variant without that row gets nothing,
and a node the step keeps as the same instance gets nothing.

```typescript
const lampSignals = { switchOn: defineSignal("switchOn") };

const lamp = defineState<{ reason: string | null; crashed: boolean }>()
  .name("lamp")
  .signals(lampSignals)
  .variant("off", { initial: true })
  .variant("on")
  .variant("broken")
  .build();

// When on's enter handler refuses or throws, the lamp goes to broken.
defineFlow(lamp.off, { signals: { switchOn: (s) => StateResult.ok(lamp.on(s), lamp.broken(s)) } });
const lampOn = defineFlow(lamp.on, {
  handlers: {
    powerUp: { on: "enter", args: () => ({}), outcomes: { lit: ok(), burntOut: rejected() } },
  },
});
// broken takes the refusal's reason, and whether the handler threw rather than refused.
defineFlow(lamp.broken, {
  failure: (s, { kind, reason }) => ({ reason: reason ?? null, crashed: kind === "error" }),
});

const desk = { lamp: { reason: null, crashed: false } };
applyFlow(desk, [lamp], (sm) => {
  sm.implement(lampOn.powerUp, (_args, { answer }) => answer.burntOut());
});
{
  await using send = await lock(desk);
  send(lampSignals.switchOn());
}
String(stateVar(desk.lamp)); // "lamp.broken"
desk.lamp.reason; // "burntOut"
```

For `StateResult.ok(next, failed?)`:
- A handler refuses the step with a rejected outcome, an Error, a throw, a promise or a fold that cannot happen. With
  a failed given, the node goes to it, and the dispatch's result is the refusal; when several nodes declared a failed,
  all of them go there, and a node without one stays as it was.
- Nothing is rolled back. The step into failed is the plain step from the instances the rows ran on to the failed
  ones, and it calls the handlers as any step does: where it leaves the instance the refused step left, that exit
  runs again; where it holds the instance the refused step entered or updated at the same position, that enter or
  update runs again; and a node the failed keeps as the same instance is neither entered nor exited, so one the
  refused step exited is not entered again. An exit's immediate effect must therefore bear a second call; a
  release that must happen once waits in a [commit delegate](#commit-delegates) or a
  [DisposableBox](#disposable-box). The refused step's enter and update handlers release what they made when its
  AbortSignal aborts, before the step into failed makes its calls.
- The step into failed always commits: its own handlers cannot stop it. When they refuse, failed commits anyway,
  and the result is an Error, also when an exit that refused the step refuses again there. A row that fails there,
  `failure` included, is skipped, and its Error joins the result.

A failed is checked before any handler runs, and the dispatch is an Error when it breaks a rule: it must be of the
row's own state, hold no transitional variant, and enter no asynchronous one. The [DisposableBox](#disposable-box)
rules apply to the failed as to next; a box both hold stays when the failed commits it.

A nested node's failed lands in its parent's answer, like its next.

| What happened | Where the state is | Result |
|---|---|---|
| everything passed | next | OK |
| a step's handler refused, no failed | as it was | the merged refusal |
| a step's handler refused, failed given | failed | the merged refusal |
| the work refused, or outlasted its timeout | failed | the refusal, or an Error whose error is a `TransitionAborted` of kind `timeout` |
| a handler outlasted its own `timedOut` | failed | Rejected with the outcome's name as message, and no code |
| a handler or a row of the step into failed refused | failed | the refusal merged with that Error |
| an abort was accepted | the abort row's state | Rejected `aborted by <signal>`; the abort's own result is its step's |
| disposeFlow ran during the work | nothing more commits | Error |

### StateResult.transition

Declares an entry that waits for the world; a row of a signal, a fact or a background outcome returns it.

```typescript {% shorthand=true %}
class StateResult {
  static transition(next, temp, failed, options?): StateResult;
}
```

All three ends are required: a transition always has a state to hold while the work runs and a state to end in
when it fails. The options come fourth only.

What the engine does:
1. **Checks the plan.** `next`, `temp` and `failed` are instances of the row's own state; `next` and `failed` leave no
   node in a transitional variant; `temp` and `failed` enter no asynchronous variant; each end keeps the
   [DisposableBox](#disposable-box) rules, and neither next nor failed holds a box that the committed states hold and
   temp drops. A broken rule is an Error before any handler runs.
2. **Commits temp.** A full step commits temp at once, with the step's other answers: getters, subscribers and the
   log see it, its commit handlers run, and its events are decided, so the application sees the temporary variant. A
   temp that is the node's own instance (`def(ctx)` for a top-level state) changes nothing there. A handler that
   refuses this step is handled as for `ok` (see [Failed](#failed)), and no transition starts.
3. **Runs the work.** The work is every transition handler of every asynchronous variant the step from temp to next
   enters, the node's and its nested states', started together with one AbortSignal, each with its arguments built on
   the end's target. A transition whose end enters no asynchronous variant, or none that declares a transition
   handler, has no work, and next commits inside the send that declared it.
4. **Ends at next.** Once every handler of the work answered an ok or an ignored outcome, their outcomes with data
   fold into next, the other states with rows of their names take them, and the end step from temp to next commits,
   with its own handlers. A refusal of the end step, or a [DisposableBox](#disposable-box) rule that the end's target,
   folded or not, breaks, takes the node to its failed; the failed end leaves temp too, so temp's exit runs again
   there, and an instance of next's that failed holds is entered or updated again.
5. **Ends at failed.** The first rejected outcome, Error, throw or return that is not a promise, or the timeout, ends
   the transition at once, whatever the other handlers give: the step from temp to failed commits, with the failure
   put in through its `failure` row.

**Several transitions in one step.** Several rows of one step may each declare a transition, a parent's and its
child's included. Each keeps its own work, its own AbortSignal and its own timeout, and ends when its own outcome is
known, at its own next or its own failed, exactly as a single transition ends; an end step is prepared from the
snapshot committed just before it, since another transition may have ended meanwhile. An end step may not remove or
replace an ancestor of a node whose transition has not ended (SF031). `done()` resolves once the last of them ended, to
the merge of their ends' results, and the lock's release waits for it.

Entry is a change of variant: `StateResult.transition(active(b), active(a), failed(a))` from `active` enters
nothing, so it has no work. An asynchronous change of props goes through a temp of another variant
(`active -> switching -> active`). The initial variant cannot be asynchronous (SF087), so a cancel or a close whose
work must end where the node started ends in an asynchronous variant of its own, with the rows of the initial one (see
[Signal System](/docs/signal-system#asynchronous-handling)).

A transition handler never chooses a state: it answers an outcome. `send()` returns a pending `InTransition` result
while the work runs; its `done()` resolves to:

| End | `done()` |
|---|---|
| next committed | OK |
| failed committed after a handler of the work refused | that handler's Rejected or Error |
| failed committed after the end step was refused | the end step's merged refusal |
| failed committed on the timeout | Error whose error is a `TransitionAborted` of kind `timeout` |
| failed committed on a handler's `timedOut` | Rejected with the outcome's name as message, and no code |
| an abort's step committed | Rejected `aborted by <signal>` |
| `disposeFlow` ran meanwhile | Error `flow disposed during the transition of <path> to <variant> [SF044] <fix>` |

While a transition is pending the target stays locked: the lock holder's sends queue and are reduced after the
last end, a bare `dispatch` throws, and `lock()` callers wait. Only an abort passes.

**The AbortSignal.** The work's handlers share one signal, in their tools. It aborts whenever the work's outcome will
not commit, and its `reason` is a `TransitionAborted`:

```typescript {% shorthand=true %}
class TransitionAborted extends StateFlowError {
  readonly kind: "aborted" | "timeout" | "disposed" | "failed" | "dropped";
  constructor(kind: TransitionAborted["kind"], code: string, message: string);
}
```

| `kind` | When the signal aborts | Message, then ` [<its code>] <fix>` | Its code |
|---|---|---|---|
| `aborted` | an abort was accepted; before the engine waits for the work | `aborted by <signal>` | `SF040` |
| `timeout` | a handler of the work outlasted its bound, `timeoutMs` or its own `timedOut(ms)`; after failed committed and the queued sends ran, up to one that starts a transition | `<path> did not reach <variant> within <ms> ms` | `SF035` |
| `disposed` | `disposeFlow` ran during the work; after the teardown | `flow disposed` | `SF046` |
| `failed` | a handler of the work refused, or the end step did not commit; after failed committed and the queued sends ran, up to one that starts a transition | `failed: <the refusal's message>` | `SF034` |

A background handler's signal aborts with kind `timeout` when its timedOut passed (`SF100`), and with kind `dropped`
when a step left its variant at its node (`SF096`) or changed its arguments (`SF101`).

On every kind the handler releases what it acquired, except a value it answers in a `DisposableBox` of an outcome's
data: the engine disposes that one unless a committed state holds it, also when the answer settles after the abort,
so the handler wraps the value as it gets it, before any check that could throw, and answers it with no listener.
When next commits, the signal never aborts. A handler is an abortable API: it passes the signal on to what can be
cancelled (`fetch`, `addEventListener(..., { signal })`), listens for `abort` on what cannot, calls
`signal.throwIfAborted()` after each await, and joins conditions of its own with `AbortSignal.any([signal,
own.signal])`. Once the signal aborted, whatever the handler answers or throws is dropped.

```typescript
type OrderProps = { total: number; reason: string | null };
const orderSignals = { pay: defineSignal("pay") };

const orderState = defineState<OrderProps>()
  .name("order")
  .signals(orderSignals)
  .variant("confirmed", { initial: true })
  .variant("paying", { transitional: true })
  .variant("paid", { async: true })
  .variant("payFailed")
  .build();

defineFlow(orderState.confirmed, {
  signals: {
    pay: (o) =>
      StateResult.transition(orderState.paid(o), orderState.paying(o), orderState.payFailed(o), { timeoutMs: 10_000 }),
  },
});
const orderPaid = defineFlow(orderState.paid, {
  handlers: {
    charge: { on: "transition", args: (o) => ({ total: o.total }), outcomes: { charged: ok() } },
  },
});
defineFlow(orderState.payFailed, { failure: (o, { reason }) => ({ ...o, reason: reason ?? null }) });

const shop = { order: { total: 40, reason: null } };
applyFlow(shop, [orderState], (sm) => {
  // A throw, a rejection or the timeout commits payFailed, and then aborts the signal.
  sm.implement(orderPaid.charge, async ({ total }, { answer, signal }) => {
    await processPayment(total, { signal });
    signal.throwIfAborted();
    return answer.charged();
  });
});

await using pay = await lock(shop);
const paying = pay(orderSignals.pay()); // InTransition: shop.order is order.paying now
const outcome = await paying.done();    // OK once paid commits; Rejected or Error once payFailed does
```

### StateResult.call

Asks for a call: the node stays as it is, and the call handler named `handler` that the row's own flow declares runs
in the step with `args`.

```typescript {% shorthand=true %}
class StateResult {
  static call(handler: string, args: object): StateResult;
}
```

The handler is declared `{ on: "call", args: passedByCaller<A>(), outcomes }`. It runs after the step's enter
handlers, with the step's AbortSignal, in the order the rows answered. Its outcome is recorded on the send's result
and logged, and folds nowhere, since a call's outcomes carry no data; a rejected one refuses the step, as an enter
handler's does. The other nodes the message reaches answer as they would, and a step whose answers are calls only is
OK. A row of a signal, a fact or a background outcome may return it; a row under `takes` that returns it is an Error
(SF056). The link's `ping` row above asks for one.

The handler is named by a string because its ref is what the very `defineFlow` that holds the row returns: a row
cannot name it there. The compiler checks the string all the same, where the row stands in the flow: the name must be
a call handler that flow declares, and `args` must fit its `A`. The arguments keep the types they are written with,
literals included, so `{ pitch: "low" }` fits `A = { pitch: "low" | "high" }`. A function written above its flow, as a
move several rows share, asks for a call by name too, with no import and no annotation, and is checked where a row
uses it. Where the check is less strict than a value typed `A` would be:

- an object with every public member of a class fits where `A` declares an instance of that class;
- a readonly array fits where `A` declares a mutable array;
- a property `A` does not declare is refused at the top level of `args` only, not inside a nested object;
- a wrong call in a background outcome's row is reported at the handler's key, not at the row; in a signal's or a
  fact's row it is reported at the row.

A name is a string to the editor: renaming the handler or going to its definition does not follow it, and a stale name
is a compile error where the row stands.

A call that takes nothing declares `args: passedByCaller<Record<string, never>>()`, which refuses any argument, and is
asked for with `StateResult.call("<handler>", {})`:

```typescript
const beacon = defineState<{ lit: boolean }>()
  .name("beacon")
  .signals({ blink: defineSignal("blink") })
  .variant("on", { initial: true })
  .build();

defineFlow(beacon.on, {
  signals: { blink: () => StateResult.call("flash", {}) },
  handlers: { flash: { on: "call", args: passedByCaller<Record<string, never>>(), outcomes: { flashed: ok() } } },
});
```

### Aborting a transition

```typescript {% shorthand=true %}
type DispatchFn = (signal: Signal, options: { abort: true }) => Result;               // the lock holder's send
function dispatch(target: object, signal: Signal, options: { abort: true }): Result; // anyone else; skips the lock
```

An abort's rows run on the committed snapshot, which holds each pending transition's temp. The abort ends the
transition of each pending node its rows answer at or inside, the deepest one where pending nodes nest, and of each
pending node an answer replaces or removes; a pending node with no row for it stays pending and ends at its own end.
It is accepted when its rows commit something, end a transition and leave no node of those they end in a
transitional variant. Otherwise it is refused and every transition continues: rows that change nothing give Rejected
`<signal> changes nothing; the transition continues`, rows that refuse give their refusal with `; the transition
continues` appended, rows that answer for no pending node give Rejected `<signal> answers for none of the pending
transitions; they continue`, and an answer that would leave a transitional variant gives an Error. A second abort
while one is in progress is Rejected. The timeout is not an abort: it commits failed.

On an accepted abort the signal of each ended transition's work aborts with a `TransitionAborted` of kind `aborted`,
the engine waits for that work to settle, no longer than the last bound of a handler of the work that has not answered,
drops what it settled to, and runs the abort's own step, or a new transition its row declares; the step is prepared
from the snapshot committed just before it runs. Each ended transition's `done()` resolves to Rejected `aborted by
<signal>`, the abort's own `done()` to its step's result, and signals queued behind the transitions are reduced after
the last one ended. What the work gives after the wait ended is reported with `console.error`.

When a handler refuses the abort's step, its failed path follows as for any `ok` step, except that it does not keep
the transitional temp: where the abort's failed would keep it, the aborted transition ends in its own failed in the
same step, and the data its `failure` row gets is of kind `aborted`.

```typescript
const tv = { driver: { url: "", manifest: null, reason: null } };
applyFlow(tv, [driverState], playerHandlers);

// activating has a row for stop, so this abort is accepted.
{
  await using send = await lock(tv);
  const playing = send(playerSignals.play({ url: "https://example.com/video" }));
  const stopping = send(playerSignals.stop(), { abort: true });
  await stopping.done(); // OK: idle committed once the work settled
  await playing.done(); // Rejected: aborted by stop
}
```

### Refusal data

A rejected outcome declared with data, `rejected<{ status: number }>()`, refuses with that record beside its message:
the failed end's `failure` row gets it as `data`, with the outcome's name as `outcome` and its handler's id as `handler`
(see [Failed](#failed)), and a tap reads it as `result.data` (see [addFlowTap](#add-flow-tap)). A row decides from the
data, never from the message's text.

```typescript
const pageSignals = { load: defineSignal("load") };

const page = defineState<{ url: string; retryable: boolean | null }>()
  .name("page")
  .signals(pageSignals)
  .variant("blank", { initial: true })
  .variant("loading", { transitional: true })
  .variant("loaded", { async: true })
  .variant("failed")
  .build();

defineFlow(page.blank, {
  signals: { load: (p) => StateResult.transition(page.loaded(p), page.loading(p), page.failed(p)) },
});
const pageLoaded = defineFlow(page.loaded, {
  handlers: {
    fetchPage: {
      on: "transition",
      args: (p) => ({ url: p.url }),
      outcomes: { fetched: ok(), refused: rejected<{ status: number }>() },
    },
  },
});
// failed decides from the refusal's data: a page that is gone is not tried again.
defineFlow(page.failed, {
  failure: (p, { outcome, data }) => ({ ...p, retryable: !(outcome === "refused" && data?.status === 404) }),
});

const tab = { page: { url: "https://example.com/gone", retryable: null } };

applyFlow(tab, [page], (sm) => {
  sm.implement(pageLoaded.fetchPage, async ({ url }, { answer, signal }) => {
    const response = await fetch(url, { signal });
    return response.ok ? answer.fetched() : answer.refused({ status: response.status });
  });
});
```

### Commit delegates

An outcome of an exit, update, enter, call or transition handler carries commit delegates: `answer.<outcome>(data)
.onCommit(...delegates)` returns the outcome with `delegates` added after the ones it carries. When the step whose
handler answered it commits, the engine calls them right after the commit, before the commit handlers, in the order of
the handler calls. A step that does not commit drops them. So a handler that replaces a resource releases the old one
in a delegate, and the new one on its step's abort: a refused step leaves the world as it leaves the state.

- The kind does not decide: an ignored outcome in a step that commits runs its delegates, and so does a rejected one
  in a failed step, which commits whatever its handlers answer.
- A delegate is synchronous and its return value is ignored. A throw is logged as a commit result named by the
  handler that answered, and the next delegate still runs.
- A transition's temp step and its end each run their own handlers' delegates. A transition handler's delegates run
  when the end step commits, before the end step's own, in the order of the work's calls; an end that does not commit
  drops them.
- A handler runs in every step that makes its call, so when the failed step after a refused one leaves the instance
  the refused step left, or enters or updates again the instance it entered or updated, the second call answers its
  delegates anew, and they run at the failed commit.

```typescript
type Poll = { stop(): void };

const sourceSignals = { retarget: defineSignal<{ url: string }>("retarget") };

const source = defineState<{ url: string; poll: Box<Poll> | null }>()
  .name("source")
  .signals(sourceSignals)
  .variant("online", { initial: true })
  .build();

const sourceOnline = defineFlow(source.online, {
  signals: { retarget: (s, { url }) => ({ ...s, url }) },
  handlers: {
    repoll: {
      on: "update",
      args: (s) => ({ url: s.url, old: s.poll }),
      outcomes: { polling: ok<{ poll: Box<Poll> }>().row((s, { poll }) => ({ ...s, poll })) },
    },
  },
});

const feed = { source: { url: "", poll: null } };
applyFlow(feed, [source], (sm) => {
  sm.implement(sourceOnline.repoll, ({ url, old }, { answer, signal }) => {
    const poll = startPoll(url);
    // Not committed: the new poll stops. Committed: the old one stops.
    signal.addEventListener("abort", () => poll.stop());
    return answer.polling({ poll: Box.of(poll) }).onCommit(() => old?.deref().stop());
  });
});
```

## Boxing & Flat State

Every constructed state is deep-frozen (see [Boxing live resources](/docs/boxing-live-resources) for the model).
A `Box` holds a live resource that cannot be frozen, such as a `MediaStream`, a socket or a DOM element; a
`DisposableBox` also lets the engine dispose it. `FrozenSet` and `FrozenMap` are the immutable collections for
data props, and nested states go in [Items](#nested-states). An unfrozen instance of a class in a prop, a plain `Set`
or `Map` included, makes the factory throw; an `Error`, a `RegExp`, a URL or an event is frozen in place instead.

### Box

An opaque, owned handle to a live resource. Its interior is not frozen.

```typescript {% shorthand=true %}
class Box<T> {
  static of<T>(value: T, opts?: BoxOptions): Box<T>;
  deref(): T;
  equals(other: unknown): boolean;
  readonly id: string;
  readonly displayName: string;
}

interface BoxOptions {
  displayName?: string;
}
```

- **`Box.of(value, opts?)`** wraps `value` in a new `Box`. `opts.displayName` overrides the name otherwise taken
  from `value.constructor.displayName` or `.name`.
- **`deref()`** returns the wrapped value. It works in a handler, a commit delegate, an event's listener and a
  subscriber, and **throws a `StateFlowError` inside a row or an arguments builder**: rows are pure and do not read
  live resources.
- **`equals(other)`** is true when `other` is a `Box` of the same value. It works in any scope. `Box.of` mints a
  new wrapper every time, so `===` on wrappers is no comparison of values.
- **`id`** is a per-instance identifier such as `"Box#3"`, and **`displayName`** the resolved name.
- `String(box)` is `Box(<displayName>#<n>)`, as `Box(MediaStream#3)`.

```typescript
const camera = Box.of(mediaStream);
// in a handler:
camera.deref().getTracks().forEach((t) => t.stop());
```

### DisposableBox

A `Box` of a value that has `Symbol.dispose` or `Symbol.asyncDispose`, whose value the engine disposes once no
committed state holds the box. Otherwise it is a `Box`: a row may place it, `deref` follows the same rules, and
`isBox` is true. The link of [Declared handlers](#declared-handlers) holds its connection in one, so closing the link
closes the connection.

```typescript {% shorthand=true %}
class DisposableBox<T> extends Box<T> {
  static of<T>(value: T & (Disposable | AsyncDisposable), opts?: BoxOptions): DisposableBox<T>;
}
```

A box's place is an own enumerable string-keyed prop of a node: a top-level state's instance, or a nested state's
at any depth, an element of an `Items` included. The engine reads a prop through its descriptor, so no getter runs;
a symbol-keyed prop, and an array or an object inside a prop, hold none. Two boxes of one value are one box
(`equals`), so a value wrapped anew is the same box.

Before any handler runs, the engine checks each set of states the dispatch may commit, taken whole (next; a failed;
a declared transition's temp, next and failed end). The dispatch is an Error that names the places when one of them
holds one box in two places or a box the engine disposed already, or when a transition's next or failed end holds a
box that the committed states hold and its temp drops: the temp's commit would dispose it. A step other than a step
into failed is checked the same way when the outcomes of its handlers, a transition's work's at its end, fold in and
other states take them: when that leaves one box in two places or places a disposed one, the step is refused before
its commit, with an Error that names the places and the box. A transition's end is checked so even with nothing to
fold, since its next stands on the temp as it committed: a box the temp step's fold dropped, which the temp's commit disposed, may stand in next again
(`jib.conn holds Box(Conn#3) at the end of the transition, which the engine disposed already`).

After every step, the engine disposes each box the step carried that no node of the committed states holds after it:
the boxes of the instances the step replaced, of every instance it planned, even one an outcome then folded over, and
of the outcomes its handlers answered, as their data or in their data's props. So a box moved to another node, into a
nested state or to another key of an `Items` stays. After a commit this runs once the step's commit delegates and
commit handlers ran. A refused step's boxes go with those of the step into failed after it, once that step's commit
delegates and commit handlers ran, or at once when it changes nothing: a box that next and failed both hold stays,
since the failed commits it, and a box only the refused step held, placed from a signal's payload say, is disposed. A
dispatch that its rows or the plan refuse runs no step, so a box its rows placed stays the caller's. The boxes of a
background answer's data that no committed state holds after its step are disposed, and so are those of an answer
the engine drops.

A declared transition that does not reach its next disposes the boxes of that next and of its work's outcomes,
unless a node holds them: with those of the step into failed when the temp step or the end step is refused;
otherwise as the work's signal aborts (a work refused, the fold of its outcomes or another state's answer to them
failed, the timeout, an accepted abort, `disposeFlow`), or as an answer settles later. `disposeFlow` disposes every
box the final states hold.

The engine disposes a value once, through `Symbol.dispose`, or else `Symbol.asyncDispose` without awaiting it; a
throw or a rejection goes to `console.error`. It disposes boxes also while a stand-in replaces the handlers.

Until the process makes its first `DisposableBox`, the engine skips these checks and scans. From then on, each
dispatch reads the props of every node of each set of states it may commit, of the states a fold of outcomes leaves,
and of the states its steps change: on Node 24, a bare dispatch of a six-prop state with a nested state and a box
takes 9.9 µs, against 9.0 µs with no box made, about 10% more.

### isBox

Narrows a value to `Box<unknown>`; true for a `DisposableBox` too.

```typescript {% shorthand=true %}
function isBox(v: unknown): v is Box<unknown>;
```

### FrozenSet

An immutable `Set`. `has`, `size` and iteration work as in `Set`; `add`, `delete` and `clear` throw a
`StateFlowError`. `intersection` and `symmetricDifference` return plain, mutable `Set`s.

```typescript {% shorthand=true %}
class FrozenSet<T> extends Set<T> {
  constructor(iterable?: Iterable<T> | null);
  intersection(other: Iterable<T>): Set<T>;
  symmetricDifference(other: Iterable<T>): Set<T>;
}
```

```typescript
const tagged = defineState<{ tags: FrozenSet<string> }>().name("tagged").variant("active", { initial: true }).build();
const inst = tagged.active({ tags: new FrozenSet(["a", "b"]) });
inst.tags.has("a"); // true
```

### FrozenMap

An immutable `Map`. `get`, `has`, `size` and iteration work as in `Map`; `set`, `delete` and `clear` throw a
`StateFlowError`. It holds data: a state instance inside one is refused when the instance holding it is built.

```typescript {% shorthand=true %}
class FrozenMap<K, V> extends Map<K, V> {
  constructor(iterable?: Iterable<readonly [K, V]> | null);
}
```

```typescript
const configured = defineState<{ config: FrozenMap<string, number> }>()
  .name("configured")
  .variant("idle", { initial: true })
  .build();
const conf = configured.idle({ config: new FrozenMap([["timeout", 5000]]) });
conf.config.get("timeout"); // 5000
```

## Type Utilities

### Infer

The props of a state or a variant, or the payload of a signal or a fact.

```typescript
type Task = Infer<typeof taskState>;                  // the state's props
type AssignedTask = Infer<typeof taskState.assigned>; // the variant's props
type AssignArgs = Infer<typeof assign>;               // the signal's payload
```

### InstanceOf

The instance type of a definition, as a prop that holds a nested state takes it:

```typescript
type Transport = InstanceOf<typeof transport>;
```

### isIn

Whether an instance is in one of the named variants; the names are typed by the instance's definition.

```typescript {% shorthand=true %}
function isIn<I extends StateInstance>(instance: I | undefined, ...variants: VariantName<I>[]): boolean
```

It is false for `undefined`, so an event's builder reads `isIn(after, "failed") && !isIn(before, "failed")` of a
node that may hold no instance. `isIn(ctx.read("driver"), "active", "activating")` checks a sibling's variant in a
row with no import of its definition (see [Rows](#rows)). Where it answers true, the instance's type is narrowed.

### stateVar, isState and isVariant

`stateVar(instance)` returns the variant of an instance, to compare with a variant of a definition:
`stateVar(app.task) === taskState.assigned`; it throws for a value that is no instance. `String(stateVar(instance))`
is the instance's full variant name. `isState(value)` tells whether a value is a state instance, and
`isVariant(value)` whether it is a variant, such as `taskState.assigned`.

```typescript
String(stateVar(taskState.assigned({ title: "Write", assignee: "u1", priority: "low" }))); // "task.assigned"
```

### Exported types

For annotations: `StateDefinition`, `StateVariant`, `StateInstance`, `InstanceOf`, `Infer`, `Signal`, `Message`,
`MessageKind`, `ReducerContext`, `ReducerReturn` (what a row may return), `FailureData`, `FlowSnapshot`, `StateManager`,
`Implementation`, `HandlerRef`, `Answers`, `OutcomeData`, `Moment`, `OutcomeRecord`, `EventRef`, `DispatchFn`,
`DispatchOptions`, `TransitionOptions`, `FlowConfig`, `FlowChange`, `FlowSubscriber`, `FlowTap`, `FlowTapStep`,
`BoxOptions`, `StateFlowLogEntry` and `StateFlowLogHandler`. The symbols: `PARSER`, `SIGNALS`, `STRING_REPR` and
`VARIANT`, the keys of a definition's and an instance's own members.

A product that emits declarations writes out the inferred type of each state and each flow it exports, which names
more of the package's types: `HandlerRef` (each ref a flow returns, with its declaration and no row), `OutcomeSpec`,
`TimedOutSpec` and `PassedByCaller` (what `ok`, `ignored`, `rejected`, `timedOut` and `passedByCaller` return),
`CallOf` (in `StateResult<CallOf<...>>`, what an exported function that asks for a call returns), `KeyContext` and
`EventContext` (the second argument of a background handler's `args` and the third of an event's builder),
`InstanceBase` (the part of a `StateInstance` that is not its props) and `InVariant` (what `isIn` adds to the type it
narrows). An exported function that returns an answer names `DelegatingOutcome`, or `Outcome` for the answer of a
commit or a background handler, which takes no commit delegate; one that returns what an implementation answered
names `AnswerOf`; one that returns a send's records, `result.outcomesOf(ref)`, names `RecordOf`. A type computed from an instance's members, as a spread's is, has the key `VARIANT` written out: a file
that exports one imports `VARIANT`.

## Log Entries

Each step writes one log entry (`StateFlowLogEntry`) to the flow's log handlers, and a refused or ignored dispatch
writes one too. `messageKind` names what sent the step's message: `signal`, `fact`, `outcome` (a background handler's
answer, as `<handler id>:<outcome>{<data>}`, or its bare name when its outcome carries no data), or `release`, the entry
a lock's release writes for the events it decided. A declared transition writes one entry per commit, marked
`transition: "temp"`, `"final"` or `"failed"`; an accepted abort's entry carries `aborted`, the paths of the nodes whose
transitions it aborted. An entry of `handlerResults` has the `type` `enter`, `exit`, `update`, `call`, `commit` (a
commit handler, or a commit delegate's throw) or `transition`. `events` lists the events the entry's delivery point
decided. Handler results, state changes and events name a nested node by its path, as `media.producers[cam]`. See
[State visibility](/docs/state-visibility#entry-structure) for the full structure.

```typescript {% shorthand=true %}
function addGlobalLogHandler(handler: StateFlowLogHandler): () => void; // every flow's entries; returns the removal
function setConsoleLogSilenced(silenced: boolean | null): void; // mutes consoleLogHandler; null: muted under vitest
function setGlobalDispatchContextProvider(provider: () => string | null): () => void; // stamps a labeled lock's entries
function consoleLogHandler(entry: StateFlowLogEntry): void; // the default handler: one collapsed console group per entry
function serializeDebug(value: unknown): string; // the default string form of props and payloads
```

`ResultCollector`, the builder of an entry, is exported for tooling that writes entries of its own.

## Error Types

StateFlow throws its own error type for misuse of the API:

```typescript {% shorthand=true %}
class StateFlowError extends Error {
  name: "StateFlowError";
  readonly code: string; // "SF" and three digits: a key of the table
  constructor(code: string, message: string, inner?: Error | null); // inner becomes cause
}
```

Every error the engine raises has a stable `code`, never reused or renumbered, and its message is the engine's text,
then one space, the code in brackets, one space and the code's short fix:

```
Lock is held. Use `await using send = await lock(target)` for queued access [SF018] Take the lock with await lock(target) and send through it.
```

The table lives in the repository at `packages/core/src/error-codes.json`: for each code its `message` (with
`<placeholders>` for what a raise fills in), `cause` and `fix`. The package does not export it; the fixes are in the
bundle. An error's code always names its own text. An error that wraps another and embeds its text (`expect()`, a
transition's `failed` reason, an abort whose row failed) ends with its own code and fix and has its own `code`;
when it wraps an error, that error is its `cause`. `expect()` on a Rejected or Ignored result wraps no error and has
no cause.

```
lamp: the reducer of lamp.warming for stop returned a promise; reducers are synchronous [SF059] Return the next state synchronously; put the waiting in a transition handler.; the transition continues [SF039] Fix the reducer's error named in the message.
```

has `code` `SF039`, and its `cause` is the row's error, of code `SF059`. A refusal whose text the engine writes keeps
that text as its message, and its result names the code: `<name> is disposed` (`SF008`), `nothing to abort: no
transition is pending and the lock is held` (`SF017`), `an abort of <path> is already in progress` (`SF036`),
`<signal> changes nothing; the transition continues` (`SF037`), a row's refusal of an abort with `; the transition
continues` appended (`SF038`), `aborted by <signal>` (`SF040`), `no reducer for <message> in <variants>` (`SF064`),
the Ignored of a background answer whose run ended before its turn (`SF095`), and `<signal> answers for none of the
pending transitions; they continue` (`SF098`). A result a row or a handler built from its own text has no code. A
merge keeps the winner's code, and a merge that joins two messages (two Ignored, two Errors) the first code of the
two. A log entry's `finalResultData` carries the result's code too (see
[State visibility](/docs/state-visibility#entry-structure)). A value a handler throws that has no string form becomes
a plain `Error` (`a thrown value with no string form`, the value its `cause`), not a `StateFlowError`, and has no code.

`TransitionAborted`, the reason of a transition's and a background handler's AbortSignal, extends it (see
[StateResult.transition](#state-result-transition)).

It is thrown, or carried by an Error result, for:
- a second `defineFlow` on one variant;
- an invalid definition: no name or variant, two initial variants, an initial transitional or asynchronous
  variant, a transitional asynchronous variant, a variant named `items`, `events`, `name`, `length`, `caller` or
  `arguments` (SF091), a key of `.signals()` or `.facts()` that is not its message's name;
- an instance whose props hold a nested state where `.holds()` does not declare it (SF102);
- a second `implement` of one handler on one target (SF094), and a target's first send while a declared handler
  has no implementation (SF103);
- an implementation's or a stand-in's answer that no answer factory of its handler made (SF053), a promise from an
  enter, update, exit or call handler (SF050), and a transition handler's return that is no promise (SF052);
- a bare `dispatch()` while a lock is held or a transition is pending;
- a dispatch or `disposeFlow` inside the target's own step (a handler, a commit delegate, a listener of a step's
  signal);
- a dispatch, a `disposeFlow` or a `Box.deref()` inside a row or an arguments builder, and `ctx.read` of a name the
  flow has no state of (the row's Error);
- a plan the rows' answers break: a failed that holds a transitional variant or enters an asynchronous one; an
  entry into an asynchronous variant outside a declared transition; states the dispatch may commit that hold one
  `DisposableBox` in two places or one the engine disposed already, or a transition's end that holds a box its temp
  drops (an Error result);
- a step whose outcomes, as they fold in and other states take them, leave one `DisposableBox` in two places or place
  one the engine disposed already, and a transition's end whose target does so (an Error result);
- a step whose handlers' outcomes keep changing their arguments, still not settled after 100 rounds (SF104, an Error
  result; a failed step commits with it);
- any call on a target that was never applied, and on a disposed one any call except `disposeFlow`, `settled`, `lock()`
  and a lock's send (see [disposeFlow](#dispose-flow));
- a nested state inside data instead of directly in a prop;
- a variant's `takes` that lists one handler's outcome twice (SF105, at `applyFlow` or at the first send that reaches
  a variant whose `defineFlow` ran later).

## Tools

`@state-flow/tools` holds the tools for testing and reading code built on the engine. It is a development dependency
(see [Installation](/docs/installation)). The examples below use the microphone of the README, whose files are
`microphone.state.ts`, `microphone.ts` and `microphone.handlers.ts`.

### dummies and standInBox

```typescript {% shorthand=true %}
function dummies(target: object): Dummies

interface Dummies extends Disposable {
  answer<R extends HandlerRef>(handler: R, script: (args: ArgsOf<R>, answer: Answers<R>) => AnswerOf<R>): void;
  pending<R extends HandlerRef>(handler: R): readonly { args: ArgsOf<R>; resolve(pick: (answer: Answers<R>) => AnswerOf<R>): void }[];
  calls<R extends HandlerRef>(handler: R): readonly ArgsOf<R>[];
}

function standInBox<T>(name: string): DisposableBox<T & { readonly disposals: number }>
```

`dummies(target)` stands a dummy in for every handler the flow of `target` declares, registered or not (see
[replaceHandlers](#replace-handlers)), until it is disposed; then the target's next send checks again that every
declared handler is set. So a product with no real handler yet runs on them, and a product with real handlers runs none
of them. Make them after the product is built and before its first send. A later `dummies()` or `replaceHandlers` on the
target replaces them: their scripts and their dispose then do nothing. Each dummy records each call and answers as the
test scripts it:
- `answer(handler, script)`: from now on `handler` answers what `script` picks with its outcome factories; a
  transition or a background handler answers it without waiting for the test, and its script may be async: the dummy
  answers once the script's promise settles.
- Unscripted, a handler that answers at once (enter, update, exit, call, commit) answers `noOutcome`: the step goes
  on, and the result records no outcome of it. A transition or a background handler leaves its call open until the
  test resolves it.
- `pending(handler)`: a new array of the calls of `handler` open now, oldest first, each with its arguments and
  `resolve`, which answers it now. A background handler's answer is taken in a step of its own after `resolve` returns:
  await `done()` of the send that started the handler to see it. A call stays listed until the test resolves it, also
  after its transition or its background run ended (a timeout, an abort, leaving the variant); resolving it then changes
  nothing, since the engine drops a late answer. An accepted abort waits for the aborted work, no longer than the last
  bound of a handler of the work that has not answered: resolving the work's open call ends that wait, and the engine
  drops the answer.
- `calls(handler)`: a new array of the arguments of every call of `handler` so far, oldest first.
- A script that throws is a handler that threw, and the engine checks an answer as it checks an implementation's.

A dummy answers what its script says, so a logic test on dummies cannot notice a real handler that answers
otherwise: the handlers' own test, on a fake world, does.

`standInBox(name)` is a `DisposableBox` for where a state holds a world object a test does not have, in an outcome's
data or in a `start` instance's props: it holds a fake value named `name`, which has none of the members of `T` and
counts how often the engine disposed it, `box.deref().disposals`.

```typescript
import { settled } from "@state-flow/core";
import { dummies, recordEvents, standInBox } from "@state-flow/tools";
import { Microphone } from "./microphone";
import { microphoneLive, microphoneState, type OpenStream } from "./microphone.state";

const mic = new Microphone(() => {});
using world = dummies(mic);
const heard = recordEvents(mic, microphoneState.events.opened);
const stream = standInBox<OpenStream>("stream");
world.answer(microphoneLive.openStream, (_args, answer) => answer.gotStream({ stream }));

await mic.open(true); // "gotStream"
world.calls(microphoneLive.openStream); // [{ constraints: true }]
await mic.close();
stream.deref().disposals; // 1
await settled(mic);
heard; // [["microphone.opened", { fallback: false }]]
```

### recordEvents

```typescript {% shorthand=true %}
function recordEvents(target: object, ...events: EventRef[]): Array<[id: string, payload: unknown]>
```

Each payload the flow of `target` delivers for the declared `events`, as `[the event's id, payload]`, in the order
delivered across all of them (see [Events](#events)). A payload is delivered on a turn of the flow's timers after the
point that decided it, so its record appears after `settled(target)`, or after `idle()` for a flow on a `TestClock`.
An event given twice records each payload twice. It records for as long as the target lives.

### TestClock

```typescript {% shorthand=true %}
class TestClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  get nextDue(): number | undefined; // the time the first timer is due at
  get now(): number;                 // 0 at its creation; only advance moves it
  advance(ms: number): Promise<void>;
  idle(): Promise<void>;
  send(target: object, signal: Signal): Promise<Result>;
}
```

Passed as `FlowConfig.timers`, time moves only when the test moves it, and never back. `advance(ms)` moves time to
`ms` after the call, running each timer that falls due by then, earliest first, and what its callback queues; a
callback that throws rejects the call. `idle()` runs what is due now and fires no timeout. `send(target, signal)`
sends under the target's lock, waits for the send's end, releases the lock, then runs `idle()`, and resolves with the
send's result, asserting no kind; while the world has not answered, it waits until the test moves the clock or answers.
The engine's `settled()` waits on the flow's timers, so on this clock it resolves only while the clock is driven:
wait with `idle()`.

```typescript
import { dummies, TestClock } from "@state-flow/tools";

const clock = new TestClock();
const slowNet = { link: { url: "", conn: null, reason: null } };
applyFlow(slowNet, [link], () => {}, { timers: clock });
using silent = dummies(slowNet); // connect's call stays open

const opening = clock.send(slowNet, linkSignals.open({ url: "wss://example.com" }));
await clock.advance(5000); // connect's timedOut
(await opening).outcomesOf(linkUp.connect).map(({ name }) => name); // ["slow"]
slowNet.link.reason; // "the server did not answer"
```

### handlersOff

```typescript {% shorthand=true %}
function handlersOff(): Disposable
```

Until the scope ends, each target sent to stands in for every declared handler from its first send on, each answering
`noOutcome`, so no implementation runs and a declared handler needs none. A target that already has a stand-in, a test's
dummies, keeps it; dummies made after a target's first send in the scope replace its stand-in, and once they are
disposed the target has none, so its next send checks again that every declared handler is set. While several scopes are
open, the stand-ins stay until the last of them ends; ending a scope twice changes nothing. Open it with `using`: a
scope a failed test left open keeps the stand-ins for the tests after it. A declared transition ends a turn after its
send, once its work's stand-in answered.

### dryRun

```typescript {% shorthand=true %}
function dryRun(
  target: object,
  signal: Signal,
  build: (flow: FlowConfig & { timers: TestClock }) => object,
): Promise<{
  result: { kind: string; message: string | null; code: string | null };
  transition?: "temp";
  changes: Array<{ node: string; old: string; next: string }>;
  handlers: Array<{ variant: string; kind: string; name: string }>;
  events: Array<{ node: string; event: string }>;
}>
```

What `signal` would do to `target` now, without touching it: the first step of its dispatch, as the rows decide it. The
signal is sent to a second object that `build` returns from `target`'s committed states, each `DisposableBox` holding an
inert proxy of its value, on a `TestClock` that never moves. `result` is the step's kind, message and code; `transition`
is `"temp"` when the step is a declared transition's first; `changes` are the nodes it would commit, each side in the
canonical print; `handlers` are the declared handlers it would call, in the engine's order: its exit, update, enter and
commit handlers, then the transition and background handlers it starts; `events` are the declared events the step
decides, each by the path of its node and the event's id. Not in it: what a declared handler would answer, anything
after the first step, and what the build sends. Every target the build sends to stands in for its declared handlers,
answering `noOutcome`, unless it has a stand-in already. It throws while a transition is pending on `target`, and when a
transition the build declared waits for something no stand-in answers.

### walk and walkPath

```typescript {% shorthand=true %}
function walk<T extends object>(
  subject: WalkSubject<T>,
  options: { depth: number; runs: number; runLength: number; seed: number },
): Promise<{ seed: number; states: number; steps: number; depth: number; fixedPoint: boolean; failure: { check: string; path: string[] } | null }>

function walkPath<T extends object>(subject: WalkSubject<T>, path: readonly string[]): Promise<{ check: string; path: string[] } | null>

interface WalkSubject<T extends object> {
  build(flow: FlowConfig & { timers: TestClock }): T;
  definitions: readonly StateDefinition[];
  actions: Record<string, { call(object: T): unknown } | { fact(object: T): Signal | null; stale?: boolean }>;
  samples?: WalkSamples;
  invariants: Record<string, (object: T) => boolean>;
  stepTime: number;
}

interface WalkSamples {
  readonly facts: Readonly<Record<string, object | undefined>>;
  readonly outcomes: Readonly<Record<string, object | undefined>>;
}
```

`walk` drives `subject` with every declared handler of its objects standing in: breadth first to `options.depth`
moves, then `options.runs` random runs of `options.runLength` moves from the first state; it stops at the first
failure. The moves from a state: the subject's actions; each fact that a variant of its states has a row for, told
with its sample, except a fact an action is named after; and, while a call the walk holds is open, each outcome it
moves by, answered with its sample:

- every outcome a transition handler declares: its kind ends the transition at its next or its failed state, whatever
  rows exist;
- for a transition handler that declares an outcome, the silence that lasts to the transition's deadline,
  `<handler id>:(deadline) at <node path>`, taken by moving the clock until the engine ends the call, with no sample;
  each earlier timer of the object runs on the way;
- each outcome of a background handler that has a row, on its declaration or under a `takes` that names the handler, a
  timedOut by moving the clock to it, a threw by failing the held call, with no sample; a transition handler's
  timedOut, among its outcomes above, the same way.

The walk holds the call of each such handler whether its own stand-in left it open or the object's dummies did: an
object whose build gives it dummies keeps them. A dummy the build scripts answers by its script and gives no move, and
a call the subject's own code resolves through `pending` gives no move afterwards. A held call the engine aborts (an
accepted abort, a timeout, the node leaving the variant) the walk answers at once, and the engine drops that answer.
Every other declared handler does nothing (`noOutcome`), or what the build's dummies make it do: under the walk's own
stand-in a transition handler that declares no outcome answers at once, and an unscripted dummy of one leaves its call
open. Before the first step it reads the definitions and throws naming each fact and outcome it moves by that
`samples` has no sample for, a scripted handler's too; `undefined` is the sample of one that carries nothing. A sample
is given by name, so states that one prop may hold and that share an outcome's name are answered with one sample.

Each step builds a new object from the states it starts from, on a `TestClock` of its own, and checks, naming the
first that fails: "settles" (every action ended and `settled()` resolved, unless a call the walk answers is open),
"throws only a refusal" (an action threw nothing except `expect()`'s refusal), "no engine Error", "a repeated or stale
fact changes nothing", then each invariant by its name. A throw outside the actions fails as "nothing throws outside
the action". `failure.path` is the moves from the first state; breadth first, a shortest one. `walkPath(subject, path)`
runs that path alone and fails alike. Limits: time and timers do not carry from a step to the next; a boxed value is
one value for every object started from a state that holds it; a running action is told by its name alone, once
however often it runs (while a transition's call is held, an action that sends waits for the lock and counts as
running); and while a call is open the "settles" check waits for the next state at rest.

A signal that starts a transition again after a failed attempt (a refusal, or the deadline) fails "a repeated or
stale fact changes nothing" when sent as a fact: send it from a call.

### checkPurity

```typescript {% shorthand=true %}
function checkPurity(run: () => Promise<unknown>): Promise<{ state: string; signal: string } | null>
```

Runs `run` twice, every declared handler standing in (see [handlersOff](#handlers-off)), and names the first step
whose rows answered differently the second time: `state` the first node whose committed instance differs, by path,
and `signal` the step's message; null when all committed alike. `run` builds its objects anew. Until it returns it
replaces `Date.now`, `performance.now` and `Math.random`, which read other values in the second take inside a step's
rows. Not seen: `new Date()`, `crypto`, a `Date.now` kept before the check, and a read whose use is equal for both
values. One check at a time.

### checkAbort

```typescript {% shorthand=true %}
function checkAbort<W extends object>(world: W, run: (world: W) => Promise<unknown>): Promise<{ handler: string; wait: number; waitedOn: string; used: string } | null>
```

Checks that the transition handlers `run` reaches stop using `world` once their work's signal aborts. `run` builds its
objects with the world it is given and drives them; it is called once per wait, each time with a new wrapper of
`world`. Run n holds back the n-th call of a function member of the wrapper that returns a promise, disposes every
target the run dispatched to, so the work's signal aborts with kind `disposed`, and hands the answer over once the
world settled it. It returns the first failure, with the handlers whose work settled after the abort, the wait, the
method waited on and the first method called after the abort; or null once a run settled before its wait.

### checkOutcomes

```typescript {% shorthand=true %}
function checkOutcomes(definitions: readonly StateDefinition[], options: { readonly tsconfig: string }): Array<
  | {
      kind: "unanswered";
      handler: string;    // "<state>.<variant>.<name>"
      outcome: string;
      registered: string; // the implement call, "<file>:<line>"; "" when none registers the handler
      unfollowed: string[];
    }
  | { kind: "unread"; registered: string; unfollowed: string[] }
>
```

Lists the declared outcomes that nothing answers, a `timedOut` and a `threw` aside, which the engine answers: each
outcome that the
implementation an `implement` call registers does not answer, whatever handler it registers, and each outcome of a
handler of `definitions`, or of the definitions their `.holds()` declare at any depth, that no `implement` call
registers. It builds the TypeScript program of the files `tsconfig` names, test files left out, takes each
implementation given as the second argument of an `implement` call, reads the handler from the type of the first, and
walks the implementation's body and every function of the program's own sources, the engine's excepted, that the walked
code calls or names. An outcome counts as answered when a walked body calls one of the handler's answer factories,
`answer.gotStream(...)`, or hands the factory to a helper. Each finding says its `kind`. An outcome nothing answers is
`unanswered`: one an implementation does not answer names its `implement` call in `registered`; one of a handler no
`implement` call registers has `registered` empty, so a product on dummies is reported for each handler it has not
written yet. Each registration is checked on its own, so two implementations of one handler are each reported.
`unfollowed` lists the calls and names in the walked bodies that reach no function body in the sources, which may answer what was
not seen.

The walk follows a name by one rule: what a name holds is walked when the walked code names it, wherever it is
declared, by a call or any other use (hands it on, returns it, stores it, spreads it, destructures it, constructs it).
What a name holds is the function it declares, or what is written in the value of a const, a property or a class up to
a call or another function: its functions (an object literal's methods, a class's, a function under a cast) and the
names written there. So:
- a function or a name written in what a local binding holds counts only through the binding's name, and in one
  nothing refers to, never; a destructuring reads what it destructures where it is written;
- the calls a binding's initializer runs count where they are written (`const x = answer.done()`), and so does a
  function written where a value is expected: an argument, a returned value, an assignment's right side;
- a member the sources declare is reached by its own name: `rules.accept` walks `accept`, not the rest of `rules`,
  while a member of a library's, `steps.forEach`, uses the whole value;
- a name whose value is another name, `const decide = settle` or `{ refuse: rules.refuse }`, is read through to the
  function it names;
- parentheses and casts change a value's type, not the value: a callee or a value written under them,
  `(settle as Decide)(x)` or `const decide = settle as Decide`, is read without them;
- a `let`, a parameter and a destructured name may hold another value than their initializer, so no name reads
  through one: a call through one is listed in `unfollowed`, and so is one of a function's type with an initializer
  named as a value (`.then(later)` after `let later = () => answer.seen()`), since nothing reads that initializer;
  without one it holds only what is assigned or handed to it, which counts where it is written; what a `let` is
  initialized with counts only through a member's own name (`spare.jam()`);
- a name in a type (`: Spare`, `typeof refuse`) is no use.

A call whose callee names a field, a method of an interface, an overloaded function, `make()()` or `fn.bind(this)` is
listed in `unfollowed` too. A parameter's default is not read, and the calls in a class's field initializers count
only where a class written in the walked code is written. The walk reads no flow: a branch never taken and code after
a return count as any other.

Its limits: an `implement` call inside a generic helper, whose ref a type parameter types, names no one handler, nor
does one whose ref is a spread argument, `implement(...pair)`: it is a finding of its own, of kind `unread`, never a
pass, and the handler it registers is reported as registered by no call. An answer factory is told by where it is
declared: in the type `Answers` of the engine's folder, so a type of the program's own by that name is no factory. The
engine's folder is that of the `StateManager.implement` a call resolves to, an interface and a method told by their
names. It throws while the program does not compile. In a program that maps two copies of the engine to their sources, a
walk takes as the engine's the copy whose `implement` the call resolves to, and walks the other copy's functions as the
program's own.

### drawStates

```typescript {% shorthand=true %}
function drawStates(definitions: readonly StateDefinition[], options: { readonly tsconfig: string }): string
```

A Mermaid state diagram of `definitions` and those their `.holds()` declare, drawn from the source alone: one
composite state per definition with its variants inside, an arrow from `[*]` to each initial one, a note beside a
variant listing its declared handlers with their moments and outcomes, and a note beside a definition listing its
events and the states its props hold. It builds the program of `options.tsconfig` as `checkOutcomes` does, throws when
it does not compile, and reads each row of `defineFlow`'s groups from its code, an outcome's on its declaration or under
`takes`, labelled with the outcome's name, telling a variant's factory by its type:
- a factory of the row's own state moves the node there: an arrow labelled with the row;
- inside `StateResult.transition(next, temp, failed)`, the row moves the node to `temp`, and from `temp` the
  transition ends at `next`, labelled with the row, and at `failed`, labelled `<row> (failed end)`; inside `failed` of
  `StateResult.ok`, the arrow is the row's failed end;
- a factory of another drawn state enters that variant: an arrow from `[*]` inside that state, labelled
  `<state>.<variant> <row>`;
- a row whose answer may be props or a call, or an instance it did not build, stays: an arrow to its own variant. A row
  that can only ignore or refuse draws no arrow.

The arrows from a variant to itself (a stay, a move to the row's own variant, a transition's temporary variant or end
that is the variant its row starts from) are drawn as one arrow whose label lists them in order,
`lamp.on --> lamp.on: flick, dim`: Mermaid draws only one transition from a state to itself.

A row it cannot read is drawn to a state `<state>?` and listed after the diagram, and each call it could not follow is
listed once. A row's code is read as `checkOutcomes` reads an implementation: a function is read in the role of the call
that reaches it, or, when the row only names it, wherever it is declared, of the code that names it; one that nothing
refers to draws nothing. Its limits: a `defineFlow` call whose variant is a spread argument or typed as the bare
`StateVariant` names no variant, so that variant's rows are drawn as not read; a call of a variant typed so, or of a
definition typed as the bare `StateDefinition`, is listed as not followed; a helper called in two roles in one row is drawn in its first; an entry into another state carries no role
except the failed end, so a nested node whose parent's row declares its transition shows its entries and not the way
from its temporary variant to its end.

### flowReport and reportChanges

```typescript {% shorthand=true %}
function flowReport(states: readonly StateDefinition[]): string
function reportChanges(checkedIn: string, report: string): { added: string[]; removed: string[]; stale: boolean }
```

`flowReport` writes the model of `states`, one fact per line, sorted, so a change of the model adds or removes only its
own lines: `<state> event <event>`, `<state> holds <prop> <held state>`, and per variant `<state>.<variant>`, a line
per mark (`initial`, `transitional`, `async`), `<state>.<variant> reducer <name>` per row of a signal or a fact and
`<state>.<variant> reducer <handler id>:<outcome>` per row of an outcome, on its declaration or under `takes`,
`<state>.<variant> handler <name> <moment>` per declared handler, and `<handler id> outcome <name> <kind>` per outcome,
a timedOut's ending in `timedOut <ms>`. `reportChanges` compares a checked-in report with a new one.

### signalTable

```typescript {% shorthand=true %}
function signalTable(states: readonly StateDefinition[]): Array<{ variant: string; signal: string; reducer: boolean }>
function signalTableMarkdown(rows: Array<{ variant: string; signal: string; reducer: boolean }>): string
```

Every signal of each definition (its facts are not listed) against every variant of it, with whether the variant has a row for it, and the same
rows as one Markdown table.

### startCoverage and coverageGate

```typescript {% shorthand=true %}
function startCoverage(states: readonly StateDefinition[]): Disposable & {
  report(): { level: number; reached: string[]; missing: string[] };
}
function coverageGate(report: { level: number; missing: string[] }, level: number): void
```

Measures, until the scope ends, what the tests reach of `states` and the definitions their `.holds()` declare: each
variant, each signal and fact row, each end of a transitional variant (final, failed, timeout, abort), each refusal
of a handler moment except commit and background, and each phase of a collection (entered, changed, left). `timeout`
is the end by the transition's `timeoutMs`; an end by a handler's `timedOut` is `failed`, with that handler's refusal.
`report()` gives the share reached and the items reached and missing; `coverageGate` throws when the level is below `level`,
listing the missing items.

### recordSessions, replay, printStates and parsePrint

```typescript {% shorthand=true %}
function recordSessions(): Disposable & { record(target: object): string }
function replay(
  record: string,
  definitions: readonly StateDefinition<any, never, any, any>[],
  build: (flow: FlowConfig & { timers: TestClock }) => object,
): Promise<{ differences: string[]; replayed: string }>
function printStates(target: object): string
function printValue(value: unknown): string
function parsePrint(
  print: string,
  definitions: readonly StateDefinition<any, never, any, any>[],
  sets?: readonly Items<any, unknown>[],
): any
```

`recordSessions()` records the session of every flow of the page from the engine's tap until its scope ends;
`record(target)` gives one target's session as text. `replay` runs a record again on the object `build` returns,
answering each declared handler from the record, a background handler's call by its node and a timedOut by moving the
clock, and lists every difference from the recorded session; an empty list means none. `definitions` are the
definitions the flow is applied with: the record names each variant and each Items' definition, and replay looks them
up there and in the definitions their `.holds()` declare (see
[declaredTree](#list-states-list-handlers-and-declared-tree)). `parsePrint` reads its `definitions` the same way. A
background handler started by a send made inside `build` is not answered from the record.
`printStates(target)` and `printValue(value)` write the canonical print of a target's states or of a value, in which
states the engine holds equal print alike; `parsePrint` reads one back as a flow takes it, each boxed or referenced
value as a fake value that holds nothing and whose dispose does nothing, one per value the print numbers, so two boxes
of one value hold one fake value. An Error is written by its name and message and read back as an Error of that name
and message.

A print marks a keyed set but cannot hold its key function, so each keyed set is rebuilt with the key function of a
keyed set of its definition: `parsePrint` takes those from `sets`, and `replay`, when the record holds a keyed set,
from a first object `build` returns, built with no start, its handlers off and a clock of its own, and disposed at
once; what `build` does outside the flow (a listener it adds to an outside object, a counter it moves) it does once
more for that object. Both throw, naming the definition, when no keyed set of it is found there, or keyed sets of it
with different key functions, or one that files a printed item elsewhere than the print has it: the object `build`
returns must hold a keyed set of each such definition in its initial states, built with the key function the record's
were. An Items with no mark is read as a map.
