---
title: Boxing Live Resources
description: Holding live resources in flat state with Box, and the row no-deref rule
---

State is flat: every prop holds deep-frozen data, a nested state, or a `Box`, an opaque handle to a live resource such as a `MediaStream`, a socket or a DOM element. A `DisposableBox` is a Box whose resource the engine disposes once the committed states no longer hold it. {% .lead %}

## Flat state

Building an instance freezes its props deeply, every plain object and array at any depth, so no part of a committed state changes afterwards. A listener, a subscriber or a view may keep a reference to any part of it.

```typescript
const playerState = defineState<{
  source: { url: string; bitrate: number };
  chapters: Array<{ id: string; start: number }>;
}>()
  .name("player")
  .variant("loaded", { initial: true })
  .build();

const state = playerState.loaded({
  source: { url: "https://example.com/video.mp4", bitrate: 4000 },
  chapters: [{ id: "intro", start: 0 }],
});

Object.isFrozen(state); // true
Object.isFrozen(state.source); // true
Object.isFrozen(state.chapters[0]); // true
```

What the freeze leaves alone, and what it refuses:

- A `Box` is frozen itself; the resource inside stays live.
- A value that is frozen already, such as a `FrozenSet` or a `FrozenMap`, is trusted as immutable: the freeze only looks inside it for nested states.
- An `Error`, a `RegExp`, a `URL` or a DOM event is frozen in place and kept.
- Any other class instance, a raw `Set` or `Map` included, is refused: building the instance throws a `StateFlowError`.
- A nested state goes directly in a prop that `.holds()` declares, as an instance or an `Items`. One inside an array, a plain object, a `FrozenMap` or a `FrozenSet` is refused.

## Box

`Box.of(resource)` wraps a live value so that state can hold it unfrozen. `deref()` returns it:

```typescript
const camera = Box.of(mediaStream);

camera.deref().getTracks().forEach((track) => track.stop());
```

`deref()` works everywhere except in a row's code: in a row, a handler's arguments builder or the key function of a keyed `Items` it throws a `StateFlowError` (see [The row borrow rule](#the-row-borrow-rule)). A row may still build a Box and place it in the state it returns, and a builder may pass a Box on to its handler, which derefs it.

`Box.of` makes a new wrapper on every call, so boxes compare with `equals`, which compares the wrapped values:

```typescript
camera.equals(Box.of(mediaStream)); // true
camera === Box.of(mediaStream); // false
```

Each box has an `id` (`"Box#3"`) and a `displayName`: `opts.displayName`, else the value's `constructor.displayName`, else its `constructor.name`, else `"Box"`. Its string form, in log entries and in `serializeDebug`, is `Box(MediaStream#3)`: it never prints the resource. `isBox(value)` tells a Box from any other value.

## DisposableBox

`DisposableBox.of(value)` boxes a value that has `Symbol.dispose` or `Symbol.asyncDispose`. It is a Box in every other way: a row may place it, `deref()` follows the same rule, and `isBox` is true. The engine disposes the value:

- **After every step**, it disposes each box the step carried that no node of the committed states holds after it: those of the instances the step replaced or planned, and those of the outcomes its handlers answered, as their data or in their data's props. After a commit this runs once the step's commit delegates and commit handlers ran, so they still see the resource open. A refused step's boxes are disposed with those of the step into failed after it, once the failed step's commit delegates and commit handlers ran; when the failed step changes nothing, they are disposed at once. A box that next and failed both hold stays, since the failed step commits it.
- **When a declared transition does not reach its next**, it disposes the boxes of that next and of its work's outcomes that no node holds; the transition handler adds no listener for them (see [World values in props](#world-values-in-props)).
- **When a background handler's answer is not kept**, because its row did not keep the box, or the answer came after its node left the variant and was dropped.
- **At `disposeFlow`**, it disposes every box the final states hold.

It calls `Symbol.dispose`, or else `Symbol.asyncDispose` without awaiting it, once per value; a throw or a rejection goes to `console.error`. A stand-in in place of the handlers does not stop this: the disposal is no handler. A box a row placed, from a message's payload say, is disposed too when its step is refused and the failed does not hold it; a send that its rows or the plan refuse runs no step, and the box stays the caller's.

A handler that replaces a resource therefore leaves both releases to the engine. Here the update handler opens a connection to the new url: the old connection is disposed once the step commits, and the new one when the step does not commit:

```typescript
interface Connection extends Disposable {
  send(data: string): void;
}

const linkSignals = {
  connect: defineSignal<{ url: string }>("connect"),
  drop: defineSignal("drop"),
};

const link = defineState<{ url: string; conn: DisposableBox<Connection> | null }>()
  .name("link")
  .signals(linkSignals)
  .variant("down", { initial: true })
  .variant("up", {
    handlers: {
      open: {
        on: "enter",
        args: (s) => ({ url: s.url }),
        outcomes: { connected: ok<{ conn: DisposableBox<Connection> }>("a connection to the url is open") },
      },
      reopen: {
        on: "update",
        args: (s) => ({ url: s.url }),
        outcomes: { reconnected: ok<{ conn: DisposableBox<Connection> }>("a connection to the new url is open") },
      },
    },
  })
  .build();

defineFlow(link.down, { signals: { connect: (s, { url }) => link.up({ url, conn: null }) } });
defineFlow(link.up, {
  signals: {
    connect: (s, { url }) => ({ ...s, url }),
    // Leaving up drops the connection: the engine disposes it once this step commits.
    drop: (s) => link.down({ ...s, conn: null }),
  },
  outcomes: {
    connected: (s, { conn }) => ({ ...s, conn }),
    reconnected: (s, { conn }) => ({ ...s, conn }),
  },
});

const app = { link: { url: "", conn: null } };

applyFlow(app, [link], (sm) => {
  sm.addHandler(link.up.handlers.open, ({ url }, { answer }) =>
    answer.connected({ conn: DisposableBox.of(openConnection(url)) }),
  );
  sm.addHandler(link.up.handlers.reopen, ({ url }, { answer }) =>
    answer.reconnected({ conn: DisposableBox.of(openConnection(url)) }),
  );
});
```

`reopen` runs only when its arguments changed, so a `connect` to the url the link has already changes no argument and opens nothing.

The states hold a box when any node holds it in an own prop, top-level or nested: a box moved to another node, into a nested state or to another key of an `Items` stays open, and so does a value wrapped anew, since two boxes of one value are one box (`equals`). The engine reads each prop's value without calling a getter, and looks neither under a symbol key nor into an array or an object inside a prop: a box there is neither checked nor disposed, so a DisposableBox goes directly in a prop.

Before any handler runs, the plan refuses a send, with an Error that names the places, when one set of states it may commit, taken whole (next, a failed, a declared transition's temp, its next or its failed end):

- holds one box in two places;
- holds a box the engine disposed already;
- for a transition's next or failed end, holds a box the committed states hold and the temp drops: the temp's commit would dispose it.

A step other than a step into failed is refused the same way before its commit, with an Error that names the places, when the outcomes of its handlers, a transition's work's at its end, fold in and other states take them, and that leaves one box in two places or places a disposed one: two states' rows that store one box from one outcome, say. A transition's end is checked this way even when nothing folds into it: its next was built by the row before the temp step ran, so it may hold a box that the temp step's fold dropped and the temp's commit disposed.

## World values in props

A value the world gives, such as a socket, lives in a prop typed `Box<T> | null` (or `DisposableBox<T> | null`) whose default is `null`. The row that declares the entry builds the instance with the default; the handler that gets the value answers it in an outcome's data; the variant's row of that outcome puts it into props.

```typescript
const transportSignals = { open: defineSignal("open"), close: defineSignal("close") };

const transport = defineState<{ wire: DisposableBox<Connection> | null }>()
  .name("transport")
  .signals(transportSignals)
  .variant("closed", { initial: true })
  .variant("opening", { transitional: true })
  .variant("open", {
    async: true,
    handlers: {
      dial: {
        on: "transition",
        args: () => ({}),
        outcomes: { opened: ok<{ wire: DisposableBox<Connection> }>("the connection is open") },
      },
    },
  })
  .build();

// The row builds next with the default...
defineFlow(transport.closed, {
  signals: {
    open: (t) => StateResult.transition(transport.open({ wire: null }), transport.opening(t), transport.closed(t)),
  },
});
// ...and the outcome's row fills it. Leaving open drops the connection, which the engine disposes after the commit.
defineFlow(transport.open, {
  signals: { close: () => transport.closed({ wire: null }) },
  outcomes: { opened: (t, { wire }) => ({ ...t, wire }) },
});

const connection = { transport: { wire: null } };

applyFlow(connection, [transport], (sm) => {
  sm.addHandler(transport.open.handlers.dial, async (_args, { answer, signal }) => {
    const wire = await connect({ signal });
    // In a DisposableBox the connection is the engine's: it disposes it at every end that does not commit it, also
    // when this answer settles after the signal aborted.
    return answer.opened({ wire: DisposableBox.of(wire) });
  });
});

{
  await using send = await lock(connection);
  await send(transportSignals.open()).done();
}
connection.transport.wire !== null; // true
```

Once `open` commits, the step that leaves `open` disposes the connection. With a plain `Box`, the work releases the connection itself on every abort of its signal, and an exit handler of `open` releases it: at once, before the commit, so also in a step that a later handler refuses, and once more when the failed step after that one leaves `open` too.

A test holds a fake value where the world's value goes: the tools' `standInBox(name)` is a `DisposableBox` of a fake value that counts how often the engine disposed it (see [Testing](/docs/testing)).

## FrozenSet and FrozenMap

`FrozenSet` and `FrozenMap` extend the native classes, so `has`, `get`, `size` and iteration work as usual, and every mutator throws a `StateFlowError`:

```typescript
const device = defineState<{ capacities: FrozenSet<string>; limits: FrozenMap<string, number> }>()
  .name("device")
  .variant("ready", { initial: true })
  .build();

const ready = device.ready({
  capacities: new FrozenSet(["audio", "video"]),
  limits: new FrozenMap([["bitrate", 4000]]),
});

ready.capacities.has("audio"); // true
ready.limits.get("bitrate"); // 4000
// ready.capacities.add("screen") and ready.limits.set("bitrate", 8000) throw
```

`FrozenSet` also has `intersection` and `symmetricDifference`, which return plain, mutable `Set`s.

## The row borrow rule

Rows are pure: the same state and message give the same answer, and nothing else happens. Two calls would break that, and both throw a `StateFlowError` inside a row's code (the rows of messages and of outcomes, the builders of handlers' arguments, the key functions of keyed `Items`):

- **`Box.deref()`.** A live resource can change between two calls, so reading it is not a pure computation. Building a Box, placing one in the next state and passing one to a handler are allowed.
- **Sending.** `dispatch`, a lock's `send` and `disposeFlow` would re-enter the flow whose answer the row is computing. On a disposed flow a send answers `Rejected` instead, as it dispatches nothing (see [disposeFlow](/docs/api-reference#dispose-flow)).

The engine marks the time a row runs, so a call through a helper function throws too. A throw that leaves the row is its Error result, and nothing commits.

When a decision needs a live value, a handler reads it and hands on the result, not the resource: as an outcome's data, which a row takes, or in a fact that whoever hears the world sends once the send in progress has returned (a synchronous send to its own target throws).
