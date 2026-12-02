---
title: Signal System
description: Guaranteed handling and comprehensive feedback through StateFlow's signal architecture
---

Messages are the only way to change state: a signal is what the application asks for, a fact what the world reports.
Every message gets an explicit result: committed, ignored, rejected, failed, or pending until a declared transition
ends. {% .lead %}

The examples on this page share one player:

```typescript
const playerSignals = {
  play: defineSignal("play"),
  pause: defineSignal("pause"),
  setVolume: defineSignal<{ level: number }>("setVolume"),
  seek: defineSignal<{ by: "time"; time: number } | { by: "frame"; frame: number }>("seek"),
};

const playerFacts = {
  /** The element reached the end of the media. */
  ended: defineFact("ended"),
};

const playback = defineState<{ position: number; volume: number }>()
  .name("playback")
  .signals(playerSignals)
  .facts(playerFacts)
  .variant("paused", { initial: true })
  .variant("playing")
  .build();

const app = { playback: { position: 0, volume: 1 } };
applyFlow(app, [playback], () => {});
```

## Signal Architecture

### Signals and Facts

A signal is a request, not a mutation: the rows of the variants the target is in decide what it does, and the caller
learns the decision from the result. A fact is the world's report of something that happened: a track ended, a
socket dropped. Whoever hears it sends it through the target's lock, as a signal is sent. The engine takes both
alike; the state lists them apart, `.signals()` and `.facts()`, its rows group them apart, and the log and the tools
name the kind. The kind is in the factory's type, so a fact listed in `.signals()`, or a signal in `.facts()`, does not
compile.

```typescript
async function setVolume(level: number) {
  await using send = await lock(app);
  const result = await send(playerSignals.setVolume({ level })).done();
  if (result.kind === ResultKind.Rejected) {
    console.error(`volume change rejected: ${result.message}`);
  }
}
```

### Dispatching: `lock()` + `send()`

Messages go through a lock. `lock()` is exclusive and served in call order, waits for a pending transition, and
returns the `send` of the critical section; `await using` releases it at the end of the scope:

```typescript
async function playFrom(time: number) {
  await using send = await lock(app);
  await send(playerSignals.seek({ by: "time", time })).done();
  await send(playerSignals.play()).expect(ResultKind.OK).done();
}
```

`.expect()` on a pending (`InTransition`) result is checked when the transition ends, at `.done()`: a send that may
start a transition chains `.done()`. A bare `dispatch()` throws while a lock is held or a transition is pending; it
serves synchronous teardown, bootstrap before any lock exists, and the abort of a transition whose lock another caller
holds (`{ abort: true }` skips the lock).

### Type-Safe Payloads

A message's payload is typed at the factory and at every row that takes it. A union payload gives one factory that
takes any member, and the row narrows it by its discriminant; `Infer<typeof signal>` is the payload's type:

```typescript
defineFlow(playback.paused, {
  signals: {
    play: (p) => playback.playing(p),
    setVolume: (p, { level }) =>
      level < 0 || level > 1 ? StateResult.rejected("volume is between 0 and 1") : { ...p, volume: level },
    seek: (p, s) => ({ ...p, position: s.by === "time" ? s.time : s.frame / 25 }),
  },
});

type Seek = Infer<typeof playerSignals.seek>;
playerSignals.seek({ by: "frame", frame: 50 });
// playerSignals.seek({ by: "time" }); does not compile: time is missing
```

### Messages Match by Name

A state lists the signals it takes with `.signals()` and the facts with `.facts()`, each under its name, and its rows
are keyed the same way: a row runs for the message whose name is its key, so two definitions that share a name are
one message to the rows. `build()` throws when a key is not the name of the message under it, and no name may be both
a signal and a fact. A nested state lists its own messages, and a message reaches only the variants that have a row
of its name.

## Guaranteed Handling

### Explicit Results

Every send returns a result, also when nothing happens:

```typescript
async function togglePlay() {
  await using send = await lock(app);
  const result = await send(playerSignals.play()).done();

  switch (result.kind) {
    case ResultKind.OK:
      console.log("playing");
      break;
    case ResultKind.Ignored:
      console.log(`nothing to do: ${result.message}`);
      break;
    case ResultKind.Rejected:
      console.warn(`refused: ${result.message}`);
      break;
    case ResultKind.Error:
      console.error(result.error);
      break;
    // No InTransition: done() resolves a pending transition to its end.
  }
}
```

### Message Routing

A message reaches the rows of the variants the target is in now. A variant without a row for it ignores it:

```typescript
defineFlow(playback.playing, {
  signals: {
    pause: (p) => playback.paused(p),
    seek: (p, s) => ({ ...p, position: s.by === "time" ? s.time : s.frame / 25 }),
    // no play: a play while playing is Ignored
  },
  facts: { ended: (p) => playback.paused({ ...p, position: 0 }) },
});

// The result is read once the lock is let go.
let replayed: Result | undefined;
{
  await using send = await lock(app);
  send(playerSignals.play());
  replayed = send(playerSignals.play());
}
replayed.message; // "no reducer for play in playback.playing"
```

## Comprehensive Feedback

### Result Metadata

A result carries what the caller needs to act on it:

```typescript
async function seekAndReport(time: number) {
  await using send = await lock(app);
  const result = await send(playerSignals.seek({ by: "time", time })).done();

  if (result.kind === ResultKind.Error) {
    console.error(result.error); // the Error
  } else if (result.kind === ResultKind.Rejected) {
    console.warn(result.message, result.code); // the refusal's message, and the engine's code if it wrote it
  }
  // After a declared transition, startedAt is the send and finishedAt the end.
  console.log(`took ${result.finishedAt - result.startedAt} ms`);
}
```

A result also carries the records of the declared handlers its steps ran, one per handler and node: `outcomes`, or
`outcomesOf(handler)` for one handler, each with its kind, the outcome's name and reason, and its data.
`outcomeName` names the declared outcome a result reports, such as a handler's refusal.

### Result Merging

A message runs every row it reaches, each on the snapshot from before the message, in the order the states were
given to `applyFlow`, a parent before its nested states. Their verdicts merge into one result:

1. **Rejected or Error**: any row that refuses refuses the step, nothing commits and no handler runs. Of several
   refusals the first Rejected wins, and an Error wins over any Rejected; two Errors join into one whose error is an
   `AggregateError` of both.
2. **InTransition**: a row declared a transition; several rows may each declare one, and `done()` resolves once the
   last of them ended, to the merge of their ends.
3. **OK**: at least one row answered, and every answer commits together, in one step.
4. **Ignored**: no row answered.

The handlers that run inside the step run after the rows accept, before the commit. A rejected outcome or a throw of
one refuses the step too: nothing commits, unless a row declared a failed state, and the result is that refusal (see
[Refusals](/docs/refusals)).

### One Message for the Whole Tree

A message runs every row in the target's tree that its variant declares, top-level and nested. A nested row gets its
parent's instance as `ctx.parent` and its key in the parent's `Items` as `ctx.key`, so an element picks itself by a
key in the payload:

```typescript
const trackSignals = { mute: defineSignal<{ key: string }>("mute") };

const track = defineState<{ muted: boolean }>()
  .name("track")
  .signals(trackSignals)
  .variant("live", { initial: true })
  .build();

// mute reaches every live track; only the one under `key` changes, and only its flag: an update.
defineFlow(track.live, {
  signals: { mute: (t, { key }, ctx) => (ctx.key === key ? { ...t, muted: true } : StateResult.ignored()) },
});
```

A child's answer lands at its position in its parent's answer, so a parent row and a child row may both answer one
message as long as the parent keeps the child. A parent that replaced or removed a child whose own row answered too
is an Error: two rows would decide one state.

### Asynchronous Handling

An entry that waits for the world under the lock is declared twice: on the variant, with `{ async: true }` and the
transition handlers its `defineFlow` declares, and by the row that enters it, with `StateResult.transition(next, temp,
failed, { timeoutMs })`. The temp state commits at once, and the transition handlers of the asynchronous variants the
end enters are the work. The work answers outcomes, never a state: when each handler answered ok or ignored, next
commits with the outcomes' data folded in by their rows; the first rejected outcome, throw, or handler late past its
bound commits failed, which takes the failure through its `failure` row (a handler's bound is in
[Declared handlers](/docs/api-reference#declared-handlers)).

```typescript
const searchSignals = {
  find: defineSignal<{ query: string }>("find"),
  cancel: defineSignal("cancel"),
};

type Hit = { id: string; title: string };
type SearchProps = { query: string; hits: readonly Hit[]; reason: string | null };

const search = defineState<SearchProps>()
  .name("search")
  .signals(searchSignals)
  .variant("idle", { initial: true })
  .variant("loading", { transitional: true })
  .variant("loaded", { async: true })
  .variant("failed")
  .build();

defineFlow(search.idle, {
  signals: {
    find: (s, { query }) =>
      StateResult.transition(
        search.loaded({ query, hits: [], reason: null }),
        search.loading({ ...s, query }),
        search.failed({ ...s, query }),
        { timeoutMs: 10_000 },
      ),
  },
});
// loading's row for cancel is the abort row: it lets a caller abort the request.
defineFlow(search.loading, { signals: { cancel: (s) => search.idle({ ...s, reason: null }) } });
const searchLoaded = defineFlow(search.loaded, {
  handlers: {
    fetchHits: {
      on: "transition",
      args: (s) => ({ query: s.query }),
      outcomes: {
        fetched: ok<{ hits: readonly Hit[] }>().row((s, { hits }) => ({ ...s, hits })),
        refused: rejected<{ status: number }>(),
      },
    },
  },
});
defineFlow(search.failed, { failure: (s, { reason }) => ({ ...s, reason: reason ?? null }) });

const finder = { search: { query: "", hits: [], reason: null } as SearchProps };

applyFlow(finder, [search], (sm) => {
  // The work. Its signal is the transition's AbortSignal, which fetch takes.
  sm.implement(searchLoaded.fetchHits, async ({ query }, { answer, signal }) => {
    const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal });
    signal.throwIfAborted();
    if (!response.ok) {
      return answer.refused({ status: response.status });
    }
    return answer.fetched({ hits: (await response.json()) as Hit[] });
  });
});

async function find(query: string) {
  await using send = await lock(finder);
  const pending = send(searchSignals.find({ query })); // InTransition: search.loading is committed
  const outcome = await pending.done();
  if (outcome.kind !== ResultKind.OK) {
    console.warn(`search failed: ${finder.search.reason}`); // search.failed is committed
  }
}
```

A transition handler is an abortable API: it passes the signal on to what can be cancelled (`fetch`,
`addEventListener(..., { signal })`), listens for `abort` on what cannot, calls `signal.throwIfAborted()` after each
await, and joins conditions of its own with `AbortSignal.any([signal, own.signal])`. The signal aborts whenever the
work's outcome will not commit, and its `reason` is a `TransitionAborted` whose `kind` says why:

| `kind` | When | Message |
|---|---|---|
| `aborted` | an abort of the transition was accepted | `aborted by <signal>` |
| `timeout` | a handler of the work outlasted its bound, `timeoutMs` or its own `timedOut(ms)`; failed has committed | `<path> did not reach <variant> within <ms> ms` |
| `disposed` | `disposeFlow` ran during the work | `flow disposed` |
| `failed` | a handler of the work refused, or the end step did not commit; failed has committed | `failed: <the refusal's message>` |

On every kind the handler releases what it acquired, except a `DisposableBox` it answers in an outcome's data, which
the engine disposes unless a committed state holds it. When next commits, the signal never aborts, and whatever the
handler answers or throws after an abort is dropped.

While the transition is pending, the lock holder's other sends queue behind it and run after the end, in order; only
an abort passes. `find` holds the lock while it waits, so a cancel button aborts through a bare dispatch:
`dispatch(finder, searchSignals.cancel(), { abort: true })`. The abort is accepted because the committed `loading` has
a row for `cancel` that commits something: the work's signal aborts with `aborted by cancel`, the engine waits for the
work to settle (no longer than the last bound of a handler of the work that has not answered), drops its outcome, and
commits `idle`; the find's `done()` resolves to Rejected `aborted by cancel`. An abort whose rows change nothing is
Rejected, and the transition continues. See [StateResult.transition](/docs/api-reference#state-result-transition) for
every end.

Unlike the abort above, a transition with work of its own that must end where the node started, such as a discard
that tells a server, needs a variant of its own for that end. The work of a transition is every transition handler of
every asynchronous variant its end enters, nested states' included; an end that enters none, or none that declares a
transition handler, has no work and commits inside the send. The initial variant cannot be asynchronous (SF087), so
the end is an asynchronous variant of its own, which has the rows the initial one has. The work's arguments are built
from `next`, so `next` keeps what the work needs:

```typescript
const uploadSignals = { pick: defineSignal<{ file: string }>("pick"), discard: defineSignal("discard") };

const upload = defineState<{ file: string }>()
  .name("upload")
  .signals(uploadSignals)
  .variant("empty", { initial: true })
  .variant("picked")
  .variant("discarding", { transitional: true })
  // Where a discard ends once the server dropped the file: it takes what empty takes.
  .variant("discarded", { async: true })
  .build();

const pick = (u: { file: string }, { file }: { file: string }) => upload.picked({ ...u, file });
defineFlow(upload.empty, { signals: { pick } });
defineFlow(upload.picked, {
  signals: {
    discard: (u) => StateResult.transition(upload.discarded(u), upload.discarding(u), upload.picked(u)),
  },
});
const uploadDiscarded = defineFlow(upload.discarded, {
  signals: { pick },
  handlers: {
    tellServer: {
      on: "transition",
      args: (u) => ({ file: u.file }),
      outcomes: { forgotten: ok() },
    },
  },
});

const desk = { upload: { file: "" } };
const told: string[] = []; // stands in for the server
applyFlow(desk, [upload], (sm) => {
  sm.implement(uploadDiscarded.tellServer, async ({ file }, { answer }) => {
    told.push(file);
    return answer.forgotten();
  });
});
{
  await using send = await lock(desk);
  send(uploadSignals.pick({ file: "cat.png" }));
  await send(uploadSignals.discard()).done();
}
String(stateVar(desk.upload)); // "upload.discarded"
told; // ["cat.png"]
```

A wait that must not hold the lock, such as a subscription or a request the user may overtake, is a background
handler instead: it starts once its variant is entered, the node keeps taking messages, and its answer is a step of
its own (see [Core Concepts](/docs/core-concepts#waiting-for-the-world)).

## Signal Validation

### Parameter Validation

A row checks the payload against the state before it decides:

```typescript
const formSignals = { submit: defineSignal<{ email: string; password: string }>("submit") };

const form = defineState<{ email: string; attempts: number }>()
  .name("form")
  .signals(formSignals)
  .variant("editing", { initial: true })
  .variant("submitted")
  .build();

defineFlow(form.editing, {
  signals: {
    submit: (f, { email, password }) => {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return StateResult.rejected("invalid email");
      }
      if (password.length < 8) {
        return StateResult.rejected("the password needs 8 characters");
      }
      if (f.attempts >= 3) {
        return StateResult.rejected("too many attempts");
      }
      return form.submitted({ email, attempts: f.attempts + 1 });
    },
  },
});
```

### Cross-State Validation

A row reads the other top-level states of the flow by name through `ctx.read`, in the snapshot from before the
message, and checks their variants by name with `isIn`. The flow's definitions, given as the state's second type
argument, type both:

```typescript
type ShopStates = { account: typeof account; order: typeof order };

const account = defineState<{ verified: boolean }, ShopStates>()
  .name("account")
  .variant("guest", { initial: true })
  .variant("member")
  .build();

const order = defineState<{ items: number }, ShopStates>()
  .name("order")
  .signals({ checkout: defineSignal("checkout") })
  .variant("draft", { initial: true })
  .variant("placed")
  .build();

defineFlow(order.draft, {
  signals: {
    checkout: (o, _signal, ctx) => {
      const buyer = ctx.read("account");
      if (!isIn(buyer, "member") || !buyer.verified) {
        return StateResult.rejected("a verified account places orders");
      }
      return o.items === 0 ? StateResult.rejected("the order is empty") : order.placed(o);
    },
  },
});
```

Every row reads the snapshot from before the message, so none sees another row's answer to the same message: a rule
over several states is a plain function of `ctx` that each row needing it calls.

## Signal Patterns

### Command and Query Separation

Signals are commands. Reading state needs no signal: the target holds the committed instances, and the events a
state declares tell the application what changed.

```typescript
const recorderSignals = {
  start: defineSignal("start"),
  stop: defineSignal("stop"),
  setQuality: defineSignal<{ quality: "high" | "medium" | "low" }>("setQuality"),
};
```

### Signal Composition

Several signals under one lock run in order, with no other caller between them:

```typescript
async function seekThenPlay(time: number) {
  await using send = await lock(app);
  const seeked = await send(playerSignals.seek({ by: "time", time })).done();
  return seeked.kind === ResultKind.OK ? send(playerSignals.play()).done() : seeked;
}
```

### Follow-ups Belong to the Same Dispatch

A handler never sends a follow-up message to its own target: a synchronous send from inside the target's step
throws. A follow-up change is part of the same step instead:

- **A row** returns the final state directly: the next state is a pure function of the current one and the payload.
- **Every state the message concerns has a row for it.** A message reaches every state that lists it, so when a fact
  moves two states, each has a row for that fact.
- **A parent decides its nested states.** Its row returns the children as they must be, and the engine enters, exits
  and updates them in the same step.
- **An entry that waits for the world** is a declared transition, whose end, next or failed, is the follow-up; or a
  background handler, whose outcome's row is.
- **An outcome reaches every state that takes it.** When a handler's answer moves two states, the state whose
  handler answered takes it by the outcome's row, and the other under `takes`, naming the handler, in the
  same step.
- **A fact from the world** that arrives later (a socket closed, a track ended) is sent by whoever hears it, through
  `lock()`, after the send that started the work returned.
- **A cross-target follow-up** takes the other target's lock: `await using send = await lock(other)`.

```typescript
// The source becoming ready moves both states.
const sourceFacts = { sourceReady: defineFact<{ url: string }>("sourceReady") };

const source = defineState<{ url: string }>()
  .name("source")
  .facts(sourceFacts)
  .variant("loading", { initial: true })
  .variant("ready")
  .build();

const screen = defineState<{ visible: boolean }>()
  .name("screen")
  .facts(sourceFacts)
  .variant("waiting", { initial: true })
  .variant("showing")
  .build();

defineFlow(source.loading, { facts: { sourceReady: (s, { url }) => source.ready({ ...s, url }) } });
defineFlow(screen.waiting, { facts: { sourceReady: (s) => screen.showing({ ...s, visible: true }) } });
```

### Error Recovery Signals

Recovery is a signal like any other, with rows on the failed variant:

```typescript
const recoverySignals = {
  retry: defineSignal<{ attempt: number }>("retry"),
  useCache: defineSignal("useCache"),
  reset: defineSignal("reset"),
};

const api = defineState<{ data: string | null; cached: string | null; attempt: number }>()
  .name("api")
  .signals(recoverySignals)
  .variant("idle", { initial: true })
  .variant("fetching")
  .variant("ready")
  .variant("failed")
  .build();

defineFlow(api.failed, {
  signals: {
    retry: (a, { attempt }) => (attempt > 3 ? StateResult.rejected("no more retries") : api.fetching({ ...a, attempt })),
    useCache: (a) => (a.cached === null ? StateResult.rejected("nothing cached") : api.ready({ ...a, data: a.cached })),
    reset: () => api.idle({ data: null, cached: null, attempt: 0 }),
  },
});
```
