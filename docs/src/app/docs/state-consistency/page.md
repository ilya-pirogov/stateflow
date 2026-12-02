---
title: State Consistency
description: How StateFlow guarantees consistent state through immutability and type safety
---

A target's state changes only through messages, one step at a time. The rows decide before any handler touches the world, a step commits whole or not at all, and a refused step leaves the state where its row said. Instances are deep-frozen, and the types check payloads, props, arguments and outcomes at compile time. {% .lead %}

## Immutability

### Frozen Instances

Every instance is frozen deeply when it is built, so a committed state never changes (see [Boxing Live Resources](/docs/boxing-live-resources) for what the freeze keeps and refuses). A row answers with a new instance or new props, and the instance it was given stays as it was:

```typescript
const playbackSignals = { seek: defineSignal<{ position: number }>("seek") };

const playbackState = defineState<{ position: number; duration: number }>()
  .name("playback")
  .signals(playbackSignals)
  .variant("playing", { initial: true })
  .build();

defineFlow(playbackState.playing, {
  signals: { seek: (state, { position }) => ({ ...state, position }) },
});

const before = playbackState.playing({ position: 30, duration: 180 });
// before.position = 45; // a type error, and a TypeError at run time in strict-mode code
```

A row that returns the instance it was given changes nothing and runs no handler. With `equalAnswers: "value"` in the flow's config, an answer of the same variant with equal props counts as that instance too.

### A Frozen Context

A row's third argument, `ctx`, is frozen, and so is the one a handler's arguments builder gets. It reads the other top-level states as they were before the message, by definition (`accountState(ctx)`) or by name (`ctx.read("account")`), and a nested state reads its parent through `ctx.parent` and its key through `ctx.key`. A write to it throws in strict-mode code, which modules and classes are, and the throw is the row's Error. A row decides its own node only. An update or a background handler's builder gets only `{ key }` in its place, the node's key.

## Atomic Steps

### One Step at a Time

Callers send through a lock: `lock(target)` queues them in the order they called, and while a declared transition is pending, the holder's sends queue behind it and are reduced in order after it ends. A bare `dispatch` throws under a held lock or a pending transition. So steps on one target do not interleave: only an abort reaches a pending transition, and a background handler's answer waits its turn for a step of its own.

### Decide, Check, Apply, Commit

A step runs in this order:

1. **Decide.** Every row the message reaches, top-level or nested, runs on the frozen snapshot from before the message, so none sees another's answer. Their verdicts merge: a Rejected or an Error refuses the step, and the answers compose into one next snapshot. With no answer, the result is Ignored.
2. **Check.** Before any handler runs, the plan is refused with an Error when an answer breaks a rule: a parent replaced or removed a child whose own row answered too; a node would be left in a transitional variant; a node would enter an asynchronous variant other than at the end of a declared transition; the states the step may commit hold one `DisposableBox` in two places or one already disposed, or a transition's end holds a box its temp drops (see [DisposableBox](/docs/boxing-live-resources#disposable-box)).
3. **Apply.** Exit handlers run (children first, later siblings first), then update handlers, then enter handlers (parents first), then the calls rows asked for. The ok outcomes with data of the update and enter handlers fold into their nodes through their rows, every state whose `takes` names the handler answers, and the handlers of the nodes those folds and answers change run in a further round, until a round folds nothing and no state answers; a step still not settled after 100 rounds is refused (SF104). When the folds and the answers leave one `DisposableBox` in two places, or place one already disposed, the step is refused before its commit.
4. **Commit.** Every top-level state that changed is set on the target. A commit made with no lock held decides its events at once; under a lock, a declared transition's temp step and end decide them as they commit, and the release decides those of the other commits (see [State Visibility](/docs/state-visibility#declared-events)).
5. **After the commit.** The commit delegates run, then the commit handlers, then the engine disposes the `DisposableBox`es the step carried that the committed states no longer hold; last, the background handlers of the variants the step left are aborted and those of the variants it entered start.

Events and `subscribeFlow` subscribers are told on later turns of the flow's timers. A throw from any of them is reported, in the log entry or with `console.error`, and cannot break the commit.

A handler that refuses inside the step refuses the whole step: the other handlers of its moment still run, those of the later moments and the commit do not, and the result is that refusal (an Error for a throw). Nothing undoes what the handlers that ran did: the step's `AbortSignal` tells the enter, update and call handlers, and the step's commit delegates are dropped. The refused step's `DisposableBox`es are disposed with those of the step into failed after it; a box that the failed step commits stays. See [Refusals](/docs/refusals) for every moment.

```typescript
const sessionSignals = { start: defineSignal("start") };

const playback = defineState<{ position: number }>()
  .name("playback")
  .signals(sessionSignals)
  .variant("paused", { initial: true })
  .variant("playing")
  .build();

const buffer = defineState<{ level: number }>()
  .name("buffer")
  .signals(sessionSignals)
  .variant("empty", { initial: true })
  .variant("filling")
  .build();

defineFlow(playback.paused, { signals: { start: (s) => playback.playing(s) } });
defineFlow(buffer.empty, { signals: { start: (s) => buffer.filling(s) } });
const bufferFilling = defineFlow(buffer.filling, {
  handlers: {
    reserve: {
      on: "enter",
      args: () => ({}),
      outcomes: { reserved: ok("the network gave the bandwidth"), offline: rejected("no network") },
    },
  },
});

const session = { playback: { position: 0 }, buffer: { level: 0 } };

applyFlow(session, [playback, buffer], (sm) => {
  sm.addHandler(bufferFilling.reserve, (_args, { answer }) => answer.offline());
});

// The result is read with the session's state, once the lock is let go.
let started: Result | undefined;
{
  await using send = await lock(session);
  started = send(sessionSignals.start());
}
ResultKind[started.kind]; // "Rejected": buffer's enter handler refused the step
String(session.playback); // "playback.paused(position=0)": nothing committed
```

### The Step's AbortSignal

Enter, update and call handlers get the step's `AbortSignal` as `signal`. It aborts when the step does not commit, whatever stopped it: a handler refused or threw, an outcome did not fold, another state's answer to one failed, the folds broke a `DisposableBox` rule. Once the step commits, it never aborts. A handler that makes something listens to it and releases what it made in that call. Its listeners run inside the step, so, like handlers, they must not send to or dispose their own target synchronously.

```typescript
type Poll = { stop(): void };

const pollSignals = { watch: defineSignal<{ url: string }>("watch") };

const poller = defineState<{ url: string; poll: Box<Poll> | null }>()
  .name("poller")
  .signals(pollSignals)
  .variant("idle", { initial: true })
  .variant("polling")
  .build();

defineFlow(poller.idle, { signals: { watch: (s, { url }) => poller.polling({ ...s, url }) } });
const pollerPolling = defineFlow(poller.polling, {
  signals: { watch: (s, { url }) => ({ ...s, url }) },
  handlers: {
    startPolling: {
      on: "enter",
      args: (s) => ({ url: s.url }),
      outcomes: {
        started: ok<{ poll: Box<Poll> }>("a poll of the url started").row((s, { poll }) => ({ ...s, poll })),
      },
    },
    // `old` is the poll the instance still holds: the row kept it, and the new one folds in after this handler.
    repoll: {
      on: "update",
      args: (s) => ({ url: s.url, old: s.poll }),
      outcomes: {
        restarted: ok<{ poll: Box<Poll> }>("a poll of the new url started").row((s, { poll }) => ({ ...s, poll })),
      },
    },
  },
});

const monitor = { poller: { url: "", poll: null } };

applyFlow(monitor, [poller], (sm) => {
  sm.addHandler(pollerPolling.startPolling, ({ url }, { answer, signal }) => {
    const poll = startPoll(url);
    // The step may still be refused by a later handler: then the poll never reaches props.
    signal.addEventListener("abort", () => poll.stop(), { once: true });
    return answer.started({ poll: Box.of(poll) });
  });
  sm.addHandler(pollerPolling.repoll, ({ url, old }, { answer, signal }) => {
    const poll = startPoll(url);
    signal.addEventListener("abort", () => poll.stop(), { once: true });
    // The old poll stops once the step commits; a refused step stops the new one and keeps the old.
    return answer.restarted({ poll: Box.of(poll) }).onCommit(() => old?.deref().stop());
  });
});
```

### Releases After the Commit

A handler that replaces a resource must not release the old one before the commit: a later handler may still refuse the step, and the state would keep the old resource released. It attaches the release to the outcome it answers, as a commit delegate, `answer.<outcome>(data).onCommit(...delegates)`, as `repoll` above does.

The delegates of a step run right after its commit, before its commit handlers, in the order of the handler calls that answered them, whatever their outcome's kind: an ignored outcome's in a step that commits, a rejected one's in a failed step, which commits whatever its handlers answer. A step that does not commit drops them. A delegate is synchronous and its return value is ignored. A throw is logged as a `commit` handler result named by the handler that answered, and the next delegate still runs.

A transition's temp step and its end each run their own handlers' delegates, and a transition handler's delegates run when the end step commits, before the end step's own; an end that does not commit drops them. A `DisposableBox` is the other way to release after the commit: the engine disposes it once the committed states no longer hold it (see [Boxing Live Resources](/docs/boxing-live-resources#disposable-box)).

### Failure States

A row names where a node goes when its step is refused: `failed`, an instance of the node's state, the second argument of `StateResult.ok` or the third of `StateResult.transition`. Without it, a refused step commits nothing. With it, the step into failed follows in the same send, from the instances before the message (or a transition's committed temp) to the failed instances, and the failed variant's `failure` row gets what led there: the kind, the reason, the Error, and the handler that refused, with a rejected outcome's name and data. Its own handlers cannot stop the step into failed, and nothing is rolled back: a handler the refused step ran for a change the failed makes too runs again. See [Refusals](/docs/refusals).

```typescript
const roomSignals = { switchOn: defineSignal("switchOn") };

const lamp = defineState<{ watts: number }>()
  .name("lamp")
  .variant("off", { initial: true })
  .variant("on")
  .build();

const lampOn = defineFlow(lamp.on, {
  handlers: {
    light: {
      on: "enter",
      args: (l) => ({ watts: l.watts }),
      outcomes: { glowing: ok("the bulb glows"), blown: rejected("the bulb blew") },
    },
  },
});

const room = defineState<{ lamp: InstanceOf<typeof lamp> }>()
  .name("room")
  .signals(roomSignals)
  .holds({ lamp })
  .variant("dark", { initial: true })
  .variant("lit")
  .variant("broken")
  .build();

defineFlow(room.dark, {
  signals: {
    // broken keeps the lamp the room had, so the failed step calls no lamp handler. A `lamp.on(...)` instance in both
    // next and failed would be entered, and lit, again.
    switchOn: (s) => StateResult.ok(room.lit({ lamp: lamp.on({ watts: 60 }) }), room.broken(s)),
  },
});

const lit: number[] = [];
const house = { room: { lamp: lamp.off({ watts: 0 }) } };
applyFlow(house, [room], (sm) => {
  sm.addHandler(lampOn.light, ({ watts }, { answer }) => {
    lit.push(watts);
    return answer.blown();
  });
});

{
  await using send = await lock(house);
  send(roomSignals.switchOn());
}
String(stateVar(house.room)); // "room.broken"
lit; // [60]
```

### Transitional and Asynchronous Variants

A variant declared with `{ transitional: true }` commits only as the temp of a declared transition. An answer that would leave a node in one, as next, as failed, or by keeping it during an abort, is an Error, and `applyFlow` refuses an initial state that holds one. So a node leaves it when its transition ends: to next, to failed, or by an abort row. Its rows are the abort rows of the transitions that pass through it.

A variant declared with `{ async: true }` is entered only as the next of a declared transition, whose work is the transition handlers its flow declares; only its flow declares handlers `on: "transition"`. An ok answer, a temp or a failed that enters one is an Error. A variant cannot be both initial and asynchronous: `.variant()` throws SF087. `applyFlow` refuses an initial instance whose nested states are in an asynchronous variant unless `start` gave it (SF012). A transition whose end enters no asynchronous variant with a transition handler has no work, and its next commits inside the send.

Several rows of one step may each declare a transition, a parent's and its child's included. Each keeps its own work, its own AbortSignal and its own timeout, and ends at its own end, next or failed, as a single transition does; an end step is prepared from the snapshot committed just before it. An end step may not remove or replace an ancestor of a node whose transition has not ended. The target stays locked until the last of them ended.

### Parent and Child Conflicts

A nested state is decided by its own row, and its answer lands at its position in its parent's answer. A parent that keeps the child (the same instance, through `...s`) or does not answer composes with any answer of the child. A parent that replaces or removes a child whose own row answered the same message is an Error, and nothing commits: two rows would decide one state.

```typescript
const mediaSignals = { mute: defineSignal("mute"), close: defineSignal("close") };

const producer = defineState<{ id: string }>()
  .name("producer")
  .signals(mediaSignals)
  .variant("live", { initial: true })
  .variant("muted")
  .build();

const mediaState = defineState<{ muted: boolean; producers: Items<typeof producer> }>()
  .name("media")
  .signals(mediaSignals)
  .holds({ producers: producer })
  .variant("active", { initial: true })
  .variant("idle")
  .build();

defineFlow(producer.live, { signals: { mute: (p) => producer.muted(p) } });
defineFlow(mediaState.active, {
  signals: {
    // Keeps every producer as it is, so each producer's own answer to mute composes with this one.
    mute: (s) => ({ ...s, muted: true }),
    // Removes every producer: an Error if a producer's row also answers close.
    close: () => mediaState.idle({ muted: false, producers: producer.items() }),
  },
});
```

## Type Safety

`Infer` gives a definition's or a variant's props, or a message's payload, and `InstanceOf` the type of a definition's instances:

```typescript
const connectionState = defineState<{ url: string; errorCount: number }>()
  .name("connection")
  .variant("active", { initial: true })
  .build();

type ConnectionProps = Infer<typeof connectionState>; // { url: string; errorCount: number }
type Connection = InstanceOf<typeof connectionState>;
```

A message's payload is typed: a missing field, a field of the wrong type or an unknown field does not compile. A union payload gives one factory that takes any member, and a row narrows the payload by its discriminant. A payload that may be absent, `{ reason: string } | void`, makes a message that takes none:

```typescript
const configSignals = {
  updateConfig: defineSignal<{ timeout: number; retryLimit: number }>("updateConfig"),
};
// configSignals.updateConfig({ timeout: 5000 }); // error: retryLimit is missing

const seek = defineSignal<{ by: "time"; time: number } | { by: "frame"; frame: number }>("seek");
seek({ by: "frame", frame: 25 });
// seek({ by: "time", frame: 25 }); // error: time is missing

const clip = defineState<{ at: number }>().name("clip").signals({ seek }).variant("paused", { initial: true }).build();

defineFlow(clip.paused, { signals: { seek: (c, s) => ({ ...c, at: s.by === "time" ? s.time : s.frame / 25 }) } });
```

A handler's declaration types its implementation: the arguments are what the builder returns, and `answer` has one factory per declared outcome, taking that outcome's data. An implementation that answers an outcome its handler does not declare, or the wrong data, does not compile, and a row of an outcome gets its data typed.

## Validation in Rows

A row refuses what its state cannot take, before any handler runs:

```typescript
const audioSignals = { setVolume: defineSignal<{ level: number }>("setVolume") };

const audio = defineState<{ volume: number; muted: boolean }>()
  .name("audio")
  .signals(audioSignals)
  .variant("playing", { initial: true })
  .build();

defineFlow(audio.playing, {
  signals: {
    setVolume: (s, { level }) => {
      if (level < 0 || level > 1) {
        return StateResult.rejected("volume must be between 0 and 1");
      }
      if (s.muted && level > 0) {
        return StateResult.rejected("cannot set volume while muted");
      }
      return { ...s, volume: level };
    },
  },
});
```

An invariant that several rows could break is a plain function they all call on what they are about to return, and a rule over several states reads the others through `ctx`. Declaring the flow's definitions on the state, `defineState<Props, Defs>()` with a type-only `Defs`, types `ctx.read` by name, and `isIn` checks a variant by name, so a state module reads a sibling without importing its definition:

```typescript
type GameDefs = { board: typeof board; piece: typeof piece };

const gameSignals = { move: defineSignal<{ dx: number; dy: number }>("move") };

const board = defineState<{ size: number }, GameDefs>()
  .name("board")
  .variant("open", { initial: true })
  .variant("locked")
  .build();

const piece = defineState<{ x: number; y: number }, GameDefs>()
  .name("piece")
  .signals(gameSignals)
  .variant("placed", { initial: true })
  .build();

// Whichever row moves the piece, it stays on the board.
function onBoard(next: { x: number; y: number }, size: number): { x: number; y: number } | StateResult {
  const inside = next.x >= 0 && next.x < size && next.y >= 0 && next.y < size;
  return inside ? next : StateResult.rejected("the move leaves the board");
}

defineFlow(piece.placed, {
  signals: {
    move: (p, { dx, dy }, ctx) => {
      const b = ctx.read("board");
      if (isIn(b, "locked")) {
        return StateResult.rejected("the board is locked");
      }
      return onBoard({ x: p.x + dx, y: p.y + dy }, b.size);
    },
  },
});
```
