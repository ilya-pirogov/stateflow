---
title: Core Concepts
description: Understanding StateFlow's fundamental architecture
---

StateFlow splits a product in two: a state file says what each thing is, what it can be and what happens to it, and
handlers make the effects it declares. This page walks through the pieces with one running example: a document
editor that saves. {% .lead %}

_The snippets share one setup. Names such as `upload` or `showError` stand for the application's own code._

## The Model in One Paragraph

A message reaches a target: a signal the application sends, or a fact the world reports. The rows of the variants
the target is in decide, purely and synchronously, what each node becomes, and where it lands when entering fails.
Each variant's flow declares its handlers: when each runs, what it is given and the outcomes it may answer, each with
its row where its moment gives it one. A handler makes an effect and answers one of its outcomes; it never chooses a state. Data reaches props in
two ways: from the caller in a message's payload, and from the world in an outcome's data, which a row folds into
props. A state also declares
its events, which the application hears once a whole operation committed. With every handler stood in by a dummy,
the whole logic runs and is tested before any real handler exists.

## Words

- A **row** is what a variant does with one message: a pure, synchronous function from the node's instance and the
  message's payload to what the node becomes. A variant ignores a message it has no row for.
- A **step** is one message taken by a target: the rows decide, the handlers that run inside the step run, and what
  the rows decided commits, all at once. A step a handler refuses commits nothing, or the failed its row named.
- The **lock** lets one sender at a time send to a target, in the order `lock()` was called; the steps of its sends
  run while it holds it. A declared transition keeps the target locked until it ends.
- A **handler** is declared in its variant's `defineFlow`, with its moment, its arguments and its outcomes, and
  implemented apart, by the ref `defineFlow` returns. A step runs its handlers by moment: exits, then updates, then
  enters, then calls.
- The engine's own messages call a row a *reducer*: "no reducer for play in playback.playing".

## Signals and Facts

A signal is what the application asks for, and a fact what the world reports. Both are typed messages, which the
engine reduces alike; the log names the kind. A union payload gives one factory that takes any member:

```typescript
const docSignals = {
  edit: defineSignal<{ text: string }>("edit"),
  save: defineSignal("save"),
  cancel: defineSignal("cancel"),
};

const docFacts = {
  /** The server holds a revision edited elsewhere. */
  changedElsewhere: defineFact<{ revision: number; text: string }>("changedElsewhere"),
};

const insert = defineSignal<{ kind: "text"; text: string } | { kind: "image"; url: string }>("insert");

docSignals.edit({ text: "Hello" });
insert({ kind: "image", url: "https://example.com/cat.png" });
```

A state lists the signals and the facts it takes, each under its name, and a row runs for the message whose name is
its key. `.signals()` takes only what `defineSignal` makes and `.facts()` only what `defineFact` makes: the other kind
does not compile.

## States

A state is a set of named variants over one props type. Every instance is a deep-frozen snapshot, and a live
resource goes in a `Box` (see [Live Resources](#live-resources)). The state declares its variants and its events:

```typescript
type DocProps = { text: string; revision: number; reason: string | null };

const doc = defineState<DocProps>()
  .name("doc")
  .signals(docSignals)
  .facts(docFacts)
  .variant("editing", { initial: true })
  .variant("saving", { transitional: true })
  .variant("saved", { async: true })
  .variant("failed")
  .stringRepr((d) => `rev ${d.revision}, ${d.text.length} chars`)
  .events({
    /** The text is stored; `revision` is the server's. */
    saved: (before, after) =>
      isIn(after, "saved") && !isIn(before, "saved") ? { revision: after.revision } : undefined,
  })
  .build();
```

- `{ initial: true }` marks the variant `applyFlow` starts the state in.
- `{ transitional: true }` marks a variant held only as the temporary state of a declared transition.
- `{ async: true }` marks a variant entered only at the end of a declared transition, after the work its
  transition handlers do.
- `.events()` declares what the application hears (see [Events](#events)).

## Rows

`defineFlow` gives a variant its rows and declares its handlers, grouped by what they take: `signals`, `facts`,
`handlers`, `takes` for other states' outcomes, and `failure` for a failed step. It returns the refs of the handlers it
declares.

- `handlers` declares each handler by name: `on`, the moment it runs at; `args`, which builds what it gets from the
  instance; `outcomes`, what it may answer, each a kind (`ok`, `ignored`, `rejected`) with a reason and the type of its
  data, and the row that takes it, `.row(...)`, where its moment gives it one (see
  [Outcome rows](/docs/api-reference#outcome-rows)).
- `takes` holds the rows of other states' handlers' outcomes, named by their refs (see
  [Outcomes of other states](/docs/api-reference#outcomes-of-other-states)).
- `failure` gets what led to a failed step (see [Refusals](/docs/refusals)).

```typescript
const editing = (d: DocProps, text: string) => doc.editing({ ...d, text, reason: null });

defineFlow(doc.editing, {
  signals: {
    edit: (d, { text }) => ({ ...d, text }),
    // An entry that waits for the world names all three ends: saving commits at once, then saved, or failed.
    save: (d) => StateResult.transition(doc.saved(d), doc.saving(d), doc.failed(d), { timeoutMs: 10_000 }),
  },
});

// saving's row is an abort row: cancel during a save stops it.
defineFlow(doc.saving, { signals: { cancel: (d) => doc.editing(d) } });

const docSaved = defineFlow(doc.saved, {
  signals: { edit: (d, { text }) => editing(d, text) },
  facts: {
    changedElsewhere: (d, { revision, text }) =>
      revision > d.revision ? { ...d, revision, text } : StateResult.ignored("an older revision"),
  },
  handlers: {
    // The work of the entry into saved. stored's row folds the revision into saved before its commit.
    upload: {
      on: "transition",
      args: (d) => ({ text: d.text }),
      outcomes: {
        stored: ok<{ revision: number }>("the server stored the text").row((d, { revision }) => ({ ...d, revision })),
        tooLong: rejected<{ limit: number }>("the server refused a text that long"),
      },
    },
  },
});

// failed gets the reason of the failure through its failure row, and tells the user once it committed.
const docFailed = defineFlow(doc.failed, {
  signals: { edit: (d, { text }) => editing(d, text) },
  handlers: {
    showFailure: { on: "commit", args: (d) => ({ reason: d.reason }), outcomes: { shown: ok("the user was told") } },
  },
  failure: (d, { reason }) => ({ ...d, reason: reason ?? null }),
});
```

- A row returns props, which keep the node's variant; a variant's factory, which moves the node to that variant (its
  own variant's factory keeps it there, as props do); or a `StateResult`: `ok`, `transition`, `call`, `ignored`,
  `rejected` or `error`.
- Every row the message reaches runs, all on the frozen snapshot from before the message, and their verdicts merge:
  a Rejected or Error from any of them refuses the step, and nothing commits.
- A message no row takes is Ignored, and a row that returns the instance it was given changes nothing. With
  `equalAnswers: "value"`, a next of the same variant with equal props changes nothing either (see
  [applyFlow](/docs/api-reference#apply-flow)).
- A variant's rows and handlers are defined once.

## Reading Other States

A row reads another top-level state of the flow by name with `ctx.read`, in the snapshot from before the message, and
checks its variant by name with `isIn`. Declaring the flow's definitions as the state's second type argument types
both, so a state module needs only a type import of the others:

```typescript
type EditorStates = { doc: typeof doc; toolbar: typeof toolbar };

const toolbar = defineState<{ shared: boolean }, EditorStates>()
  .name("toolbar")
  .signals({ share: defineSignal("share") })
  .variant("ready", { initial: true })
  .build();

defineFlow(toolbar.ready, {
  signals: {
    share: (t, _signal, ctx) => (isIn(ctx.read("doc"), "saved") ? { shared: true } : StateResult.rejected("save first")),
  },
});
```

A rule over several states is a plain function of `ctx` that every row needing it calls.

## Handlers

`applyFlow` puts the states on a target, and its setup registers the implementation of each declared handler by the
ref its variant's `defineFlow` returned, `docSaved.upload`. An implementation is typed from its declaration: it gets
the arguments its builder made, and `answer`, one factory per outcome.

```typescript
class Editor {
  /** Where the document is; applyFlow finds the field by the state's name and puts each new instance here. */
  doc: InstanceOf<typeof doc> = doc.editing({ text: "", revision: 0, reason: null });
  toolbar = { shared: false }; // the toolbar state of "Reading Other States" above

  /** `handlers` registers the handlers: `editorHandlers` in the app, none in a logic test. */
  constructor(handlers: (sm: StateManager) => void) {
    applyFlow(this, [doc, toolbar], handlers);
  }
}

function editorHandlers(sm: StateManager): void {
  // The work of the entry into saved. Its signal aborts whenever its outcome will not commit.
  sm.addHandler(docSaved.upload, async ({ text }, { answer, signal }) => {
    const { revision } = await upload(text, { signal });
    signal.throwIfAborted();
    return answer.stored({ revision });
  });

  // Right after a step into failed committed, with the reason folded in.
  sm.addHandler(docFailed.showFailure, ({ reason }, { answer }) => {
    showError(reason);
    return answer.shown();
  });
}
```

`applyFlow` starts each state in its initial variant, built from the props the target holds under the state's name,
so a field may start as plain props, as `toolbar` does. The engine refuses a target's first send while a declared
handler has no implementation, naming each one missing.

### Moments

| `on` | When it runs | The lock meanwhile | A rejected outcome, or a throw | An ignored outcome |
|---|---|---|---|---|
| `enter` | inside a step that enters the variant at a node, before the commit | inside the step: no other step runs | refuses the step | the step commits, as with ok; no row takes it |
| `update` | inside a step that gives the node another instance of the variant, when its arguments changed | inside the step | refuses the step | the step commits, as with ok; no row takes it |
| `exit` | inside a step that leaves the variant, before the commit, with the instance it leaves | inside the step | refuses the step | the step commits, as with ok; no row takes it |
| `call` | inside the step of a row that answered `StateResult.call` | inside the step | refuses the step | the step commits, as with ok; no row takes it |
| `commit` | right after a step that entered the variant committed | inside the step, after its commit | cannot refuse: only `ok` or `ignored`; a throw is logged | logged |
| `transition` | as the work of a declared transition into the variant (`async: true`), after its temp committed | held until the transition ends: the holder's sends queue | ends the transition at its failed | the transition ends at its next, as with ok; no row takes it |
| `background` | once a step that entered the variant committed | free: the node keeps taking messages | a rejected outcome is a step of its own, which its row decides; a throw folds nothing | a step of its own, which its row decides; with no row it changes nothing |

- **Entering a variant is no update.** A step that enters a variant runs its enter handlers, not its update ones. An
  update handler runs when a step gives a node in the variant another instance of it, by a row or by a nested state
  that changed, and the arguments its builder makes differ by value from those of the instance before: a fresh
  object of equal values is no change.
- **An update or a background handler reads its node alone.** Its builder gets the instance and `{ key }`, not a
  row's `ctx`, so its arguments change only where the node or a state it holds does, and the step that changes them
  runs the update handler, or starts a running background one again. A value of another state comes into the node's
  props by a row: of the same signal, or of one the code that changed that state sends under the same lock. What an
  outcome's fold puts into the node or below it is a change too: in the same step it runs the update handlers whose
  arguments it changed, the answering handler's included, and restarts a running background handler.
- **Outcomes fold through rows.** An ok outcome with data of an enter, update or transition handler folds into the
  node through the row its declaration carries, in the same step: `stored` above. A background handler's outcome is a
  message of its own, which its row decides, as a signal's row does. Other states take an outcome under `takes`.
- **An ignored outcome refuses nothing.** Inside a step and at a transition's end only an ok outcome with data folds,
  so no row takes an ignored one, and the step commits as it would with ok. Where "nothing to do" must keep the node
  where it is, the row decides it before the variant is entered, or the handler declares that outcome rejected. A
  background handler's ignored outcome, as any of its outcomes, is a step its row decides.
- **A refusal carries data.** A rejected outcome declared with data, such as `tooLong`, hands it to the failed step,
  whose `failure` row decides from it (see [Refusals](/docs/refusals)).
- **Two records are the engine's.** Beside the declared outcomes, a result may hold a record of kind `error`, a
  handler that threw or answered what no factory made, or a transition handler whose transition a timeout, an abort or
  another handler's refusal ended first; and of kind `dropped`, a background handler that ended unanswered because its
  node left the variant, its arguments changed or the flow was disposed (`reason` says which).

## Results

Every send returns a `Result`, so no message fails silently:

```typescript
async function save(editor: Editor) {
  await using send = await lock(editor);
  const outcome = await send(docSignals.save()).done();
  if (outcome.kind !== ResultKind.OK) {
    showError(editor.doc.reason);
  }
}
```

| Kind | Meaning |
|---|---|
| `OK` | The step committed, or a declared transition reached its next. |
| `Ignored` | No row took the message. |
| `InTransition` | A declared transition is pending; `done()` resolves to its end. |
| `Rejected` | A row or a handler refused; nothing committed, or the declared failed states did. |
| `Error` | A row or a handler threw or broke a rule; as for Rejected. |

A result also carries the outcome records of the handlers its steps ran: `outcomesOf(docSaved.upload)` gives upload's,
each with its kind, name, reason and data. `.expect(...kinds)` throws for another kind. It checks the kind a result has
when it is called, and `.done()` checks the final result: an `InTransition` result is checked at `.done()` only, and a
send that waits for background handlers is checked at both.

## Lock: The Dispatch Pathway

`lock()` and its `send()` are the way to dispatch. A lock is exclusive and served in the order `lock()` was called;
`await using` releases it at the end of the scope:

```typescript
const editor = new Editor(editorHandlers);

{
  await using send = await lock(editor);
  await send(docSignals.edit({ text: "Hello" })).done();
  await send(docSignals.save()).done();
}
String(editor.doc); // "doc.saved(rev 1, 5 chars)"
```

While a declared transition is pending, the holder's sends queue behind it and are reduced in order after its end,
and the release waits until no transition is pending. A bare `dispatch()` throws while a lock is held or a transition
is pending; it serves synchronous teardown, bootstrap before any lock exists, and the abort of a transition whose lock
another caller holds (`{ abort: true }` skips the lock).

## Waiting for the World

A handler never chooses the next state: it answers an outcome, and the rows decide. Three ways wait for the world:

- **A declared transition** holds the lock while it waits. `StateResult.transition(next, temp, failed, { timeoutMs })`
  names all three ends. Temp commits at once; the transition handlers of the asynchronous variants the end enters are
  the work, started together with one AbortSignal. When every handler answered ok or ignored, their outcomes with data
  fold into next and next commits; a rejected outcome, a throw or the timeout commits failed. Several rows of one step
  may each declare a transition, and each ends at its own end. `send(signal, { abort: true })` runs the temp's rows
  for the signal, which are its abort rows, such as `saving`'s `cancel` above.
- **A background handler** waits with the lock free. It starts once a step that entered its variant committed, and the
  node keeps taking messages; leaving the variant aborts it, and a late answer is dropped. Its answer is a step of its
  own, decided by the outcome's row, and the `done()` of the send whose step, or whose transition's end, started it
  waits for that step. A step that changes its arguments before it answered aborts it and starts it again; once it
  answered, it runs again only when its node enters the variant again. A value it starts with but must not restart on,
  such as a speed limit the user may change during an upload, goes into a prop of its own: the row that enters the
  variant copies it there, the handler's arguments read that copy, and an update handler that reads the original applies
  its later changes. A `timedOut(ms)` among its outcomes, which only a background handler declares, is answered by the
  engine when it has not answered in time.
- **A call** waits for nothing: a row answers `StateResult.call("<handler>", args)`, the node stays as it is, and the
  call handler of that name runs in the step with the arguments the row passed. Its outcomes carry no data and fold
  nowhere; a rejected one refuses the step.

A presence that subscribes to a room in the background:

```typescript
type Subscription = { [Symbol.dispose](): void };

const presenceSignals = { join: defineSignal<{ room: string }>("join"), leave: defineSignal("leave") };

const presence = defineState<{ room: string; sub: DisposableBox<Subscription> | null }>()
  .name("presence")
  .signals(presenceSignals)
  .variant("away", { initial: true })
  .variant("present")
  .build();

defineFlow(presence.away, { signals: { join: (p, { room }) => presence.present({ ...p, room }) } });
const presencePresent = defineFlow(presence.present, {
  signals: { leave: (p) => presence.away({ ...p, sub: null }) },
  handlers: {
    // Starts once the step that entered present committed, and is aborted when the node leaves present. Each outcome
    // is a step of its own, which its row decides.
    subscribe: {
      on: "background",
      args: (p) => ({ room: p.room }),
      outcomes: {
        subscribed: ok<{ sub: DisposableBox<Subscription> }>("the server sends the room's members").row(
          (p, { sub }) => ({ ...p, sub }),
        ),
        slow: timedOut(5000).row((p) => presence.away({ ...p, sub: null })),
      },
    },
  },
});

const lobby = { presence: { room: "", sub: null } };
applyFlow(lobby, [presence], (sm) => {
  sm.addHandler(presencePresent.subscribe, async ({ room }, { answer }) =>
    answer.subscribed({ sub: DisposableBox.of(subscribe(room)) }),
  );
});

{
  await using send = await lock(lobby);
  // done() waits for subscribe's answer to fold, in a step of its own under this lock.
  await send(presenceSignals.join({ room: "lobby" })).done();
}
lobby.presence.sub !== null; // true

// Another room is another entry into present: subscribe answered already, so it runs again only on a new entry.
{
  await using send = await lock(lobby);
  send(presenceSignals.leave());
  await send(presenceSignals.join({ room: "kitchen" })).done();
}
lobby.presence.room; // "kitchen"
lobby.presence.sub !== null; // true
```

## Nested States

A prop may hold another state's instance, or an `Items` of them (a map, or a set keyed by each element). The parent
declares them with `.holds()`, so a tool lists a flow's whole tree from its definitions, and they take messages and
run handlers like top-level states.

```typescript
type Track = { id: string };

const producerSignals = { pause: defineSignal<{ key: string }>("pause") };

const producer = defineState<{ track: Box<Track>; paused: boolean }>()
  .name("producer")
  .signals(producerSignals)
  .variant("active", { initial: true })
  .build();

const media = defineState<{ producers: Items<typeof producer> }>()
  .name("media")
  .signals({ addTrack: defineSignal<{ key: string; track: Track }>("addTrack") })
  .holds({ producers: producer })
  .variant("idle", { initial: true })
  .build();

// The parent decides its children: a new key enters, a removed one exits.
defineFlow(media.idle, {
  signals: {
    addTrack: (m, { key, track }) => ({
      producers: m.producers.with(key, producer.active({ track: Box.of(track), paused: false })),
    }),
  },
});

// One message reaches every row in the tree; each producer picks itself by its key.
defineFlow(producer.active, {
  signals: { pause: (p, { key }, ctx) => (ctx.key === key ? { ...p, paused: true } : StateResult.ignored()) },
});
```

- The parent's instance says which children exist and in which variants; the engine compares the old and the new
  tree position by position and runs the children's enter, exit and update handlers. A parent whose child changed is
  rebuilt around it, which is an update of the parent too. Exits run children first; enters and updates run parents
  first.
- A nested row gets its parent's instance as `ctx.parent` and its key as `ctx.key`; a handler's arguments builder
  gets the same `ctx`, except an update or a background handler's, which gets only `{ key }`.
- A child's answer lands at its position in its parent's answer. A parent that replaced or removed a child whose own
  row answered too is an Error.
- A state that holds itself, directly or through other states, names it by a function, `.holds({ children: () =>
  folder })`, and has its type written out, since TypeScript cannot infer a definition from an initializer that names
  it.
- A prop that holds one of several states names them in a list, `.holds({ driver: [webrtcDriver, hlsDriver] })`:
  it holds an instance of one of them or `null`. A row that puts in an instance of another listed state exits the old
  node and enters the new one. Another state takes an outcome of all the listed states with one row, whose `takes`
  entry lists their handlers.

## Events

A state declares its events: each builder gets a node as the last delivery point found it and as this one finds it,
and returns the payload, or undefined for none. The engine decides them when a lock is released, at once after a
commit made with no lock held, and at a declared transition's temp step and end; each payload reaches its listeners on
a later turn of the flow's timers. So a listener sees the states before and after a whole operation, and nothing it
does can break a commit.

```typescript
using savedListener = listen(editor, doc.events.saved, ({ revision }) => console.log(`saved as revision ${revision}`));

// Every committed change, nested nodes included, for a UI binding that must see each commit.
using changes = subscribeFlow(editor, (change) => console.log(`${change.stateName}: ${change.nextVariant}`));

// Resolves once everything above has been delivered.
await settled(editor);
```

- `listen(target, event, listener)` gets each payload with the node's path and key; its Disposable stops it.
- `subscribeFlow(target, subscriber)` delivers one `FlowChange` per changed node, after each commit.
- `settled(target)` waits until no delivery is left, the locks those deliveries asked for were served, and no
  transition is pending.

An event tells the application; a change of the world belongs in a handler, which the dummies stand in for in a test.

## Live Resources

Props are data, deep-frozen. A live resource (a socket, a `MediaStream`, a DOM element) goes in a `Box`: a row may
place it but not read it, since `Box.deref()` throws inside a row or an arguments builder. A `DisposableBox` holds a
value with `Symbol.dispose` or `Symbol.asyncDispose`, which the engine disposes: after every step, each box the step
carried that the committed states no longer hold, a refused step's together with the step into failed after it, a
late answer's, and at `disposeFlow` every box the final states hold. The presence above holds its subscription in
one, so leaving the room ends it. See [Boxing live resources](/docs/boxing-live-resources) and
[DisposableBox](/docs/api-reference#disposable-box).

## The Logic First, on Dummies

With every effect in a declared handler, a whole target runs before any real handler exists: the tools' `dummies`
stand in for every declared handler of one target, each recording its calls and answering what the test scripts.

```typescript
import { dummies } from "@state-flow/tools";

const sim = new Editor(() => {});
using world = dummies(sim);
world.answer(docSaved.upload, (_args, answer) => answer.stored({ revision: 7 }));

{
  await using send = await lock(sim);
  await send(docSignals.edit({ text: "draft" })).done();
  await send(docSignals.save()).done();
}
sim.doc.revision; // 7
world.calls(docSaved.upload); // [{ text: "draft" }]
```

Unscripted, a handler that runs inside its step does nothing, and a transition or a background handler waits until
the test answers its call. See [Testing](/docs/testing) for what a logic test on dummies proves, and what only the
handlers' own test proves.
