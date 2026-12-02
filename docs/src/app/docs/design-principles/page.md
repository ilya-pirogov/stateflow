---
title: Design Principles
description: Core philosophy and design decisions behind StateFlow
---

StateFlow rests on a few decisions: state is immutable and changes only through messages, every message gets an explicit result, rows decide while handlers only act, a state file declares everything that happens to its state, and every change can be seen. {% .lead %}

## The Three Pillars

### 1. Consistent State

State is deep-frozen and changes only through messages. A target takes one step at a time through its lock, and each step commits whole or not at all.

```typescript
const profileSignals = { rename: defineSignal<{ name: string }>("rename") };

const profileState = defineState<{ name: string; email: string }>()
  .name("profile")
  .signals(profileSignals)
  .variant("active", { initial: true })
  .build();

defineFlow(profileState.active, { signals: { rename: (s, { name }) => ({ ...s, name }) } });

const user = profileState.active({ name: "Alice", email: "alice@example.com" });
// user.name = "Bob"; // a type error, and a TypeError at run time

// The only way to change it is a message.
const account = { profile: user };
applyFlow(account, [profileState], () => {});
{
  await using send = await lock(account);
  await send(profileSignals.rename({ name: "Bob" })).done();
}
account.profile.name; // "Bob"
```

### 2. Explicit Feedback

Every send returns a `Result`: `OK`, `Ignored`, `Rejected`, `Error`, or `InTransition` while a declared transition runs, with the records of the outcomes its handlers answered. `expect(...kinds)` names the kinds the caller accepts and throws a `StateFlowError` for any other; on an `InTransition` result it applies to the outcome, at `done()`.

```typescript
const userSignals = { login: defineSignal<{ email: string; password: string }>("login") };

const userState = defineState<{ id: string; email: string }>()
  .name("user")
  .signals(userSignals)
  .variant("guest", { initial: true })
  .variant("authenticated")
  .build();

// A login the rows cannot accept is refused, with the reason.
defineFlow(userState.guest, {
  signals: {
    login: (s, { email, password }) => {
      if (!email.includes("@")) {
        return StateResult.rejected("invalid email");
      }
      if (password.length < 8) {
        return StateResult.rejected("the password needs 8 characters");
      }
      return userState.authenticated({ ...s, email });
    },
  },
});

const site = { user: { id: "", email: "" } };
applyFlow(site, [userState], () => {});

await using send = await lock(site);
let refusal = "";
try {
  await send(userSignals.login({ email: "alice", password: "a long password" })).expect(ResultKind.OK).done();
} catch (error) {
  refusal = (error as Error).message;
}
// The message names the signal, the result's kind and its reason.
refusal;
// "[SF] Signal 'login{email=alice password='a long password'}' was rejected: Message: invalid email [SF066] Handle the outcome the message names, or list its kind in expect()."
```

### 3. Visibility

Every instance prints as `<state>.<variant>(<props>)`, each step writes a log entry with its changes and each handler's outcome, and a state declares the events the application hears.

```typescript
const mediaState = defineState<{ position: number; duration: number }>()
  .name("media")
  .variant("paused", { initial: true })
  .variant("playing")
  .stringRepr((s) => `${s.position}/${s.duration}s`)
  .events({
    /** Playback started; `position` is where. */
    started: (before, after) =>
      isIn(after, "playing") && !isIn(before, "playing") ? { position: after.position } : undefined,
  })
  .build();

const media = mediaState.playing({ position: 30, duration: 180 });
String(media); // "media.playing(30/180s)"
String(stateVar(media)); // "media.playing"

const screen = { media: mediaState.paused({ position: 0, duration: 180 }) };
applyFlow(screen, [mediaState], () => {});
```

## Core Design Decisions

### Immutability by Default

Building an instance freezes its props deeply. State is also flat: every prop holds frozen data, a nested state, or a [`Box`](/docs/boxing-live-resources), an opaque handle to a live resource that cannot be frozen. Rows may place a Box but never read it: `deref()` throws inside a row, as sending does.

```typescript
const accountState = defineState<{
  user: { id: string; preferences: { theme: string } };
  sessions: Array<{ id: string; active: boolean }>;
}>()
  .name("account")
  .variant("loaded", { initial: true })
  .build();

const loaded = accountState.loaded({
  user: { id: "u1", preferences: { theme: "dark" } },
  sessions: [{ id: "s1", active: true }],
});
Object.isFrozen(loaded.user.preferences); // true
```

The price: every change builds new objects, usually by spreading the old props.

### Send Through `lock()` and `send()`

A caller takes the target's lock and sends through it. Locks are served in the order they were asked for, and while a declared transition is pending, the holder's sends queue behind it:

```typescript
{
  await using send = await lock(app);
  await send(mediaSignals.play()).expect(ResultKind.OK).done();
  await send(mediaSignals.seek({ position: 30 })).done(); // same critical section, in order
} // the lock is released at the end of the scope, once no transition is pending
```

- **`expect()` is applied at `done()`** on an `InTransition` result, so a send that may declare a transition chains `.done()`: `await send(signal).expect(...).done()`.
- **`dispatch` sends without a lock.** It throws under a held lock or a pending transition, and serves what a lock cannot do: a synchronous teardown, a send before any lock exists, and the abort of a transition that another caller's lock holds (`{ abort: true }` skips the lock).
- **A follow-up on the same target belongs to the same step:** every state a message concerns has its own row for it, a parent decides its nested states, and an entry that waits for the world is a declared transition or a background handler. A follow-up on another target takes that target's lock.

### The Row Decides, the Handler Applies

The decision, what the next state is and whether a request is allowed, lives in the pure rows. A handler only applies an approved state to the world and answers one of its outcomes: it cannot choose the next state, since a synchronous send to its own target throws, and the rows decide what each outcome means.

- **A handler answers an outcome.** An enter, update, exit or call handler's rejected outcome, or its throw, refuses the step, and the target goes where its row said: to the failed it named, or, without one, nowhere: it stays as it was. A background handler's outcome is a step of its own, which its row decides.
- **Data from the world enters props one way:** an outcome's data, `answer.loaded({ manifest })`, which the row on the outcome's declaration folds into props.
- **The failed step always commits.** Its own handlers cannot stop it, and the reason reaches the failed state through its `failure` row (see [Refusals](/docs/refusals)).
- **Waiting is declared on the variant.** `.variant("active", { async: true })` says, where the state is defined, that entering `active` waits for the world under the lock; a handler `on: "background"` waits with the lock free.
- **Releases follow the commit.** Enter, update and call handlers get the step's `AbortSignal`, which aborts when the step does not commit, so they release what they made. What a step replaces is released after the commit, in a commit delegate (`answer.<outcome>(data).onCommit(release)`) or by the engine for a `DisposableBox`. Written this way, a refused step leaves the world as it leaves the state.

```typescript
// quality.ts
import { defineFlow, defineSignal, defineState, ok, StateResult } from "@state-flow/core";

type QualityProps = {
  qualities: Array<{ name: string; id: string }>;
  currentId: string | null;
};

export const qualitySignals = { setQuality: defineSignal<{ name: string }>("setQuality") };

export const quality = defineState<QualityProps>()
  .name("quality")
  .signals(qualitySignals)
  .variant("active", { initial: true })
  .build();

// The decision, pure: the refusal, the state as it is, or the new current quality.
function resolve(s: QualityProps, name: string): QualityProps | StateResult {
  const q = s.qualities.find((x) => x.name === name);
  if (q === undefined) {
    return StateResult.rejected(`unknown quality: ${name}`);
  }
  return q.id === s.currentId ? s : { ...s, currentId: q.id };
}

export const qualityActive = defineFlow(quality.active, {
  signals: { setQuality: (s, { name }) => resolve(s, name) },
  handlers: {
    // Runs only when the current quality changed: what the row approved, and nothing else.
    switchSource: {
      on: "update",
      args: (s) => ({ id: s.currentId }),
      outcomes: { switched: ok("the player loads the quality's source") },
    },
  },
});
```

```typescript
// The handler applies what the row approved.
import { qualityActive } from "./quality";

sm.addHandler(qualityActive.switchSource, ({ id }, { answer }) => {
  if (id !== null) {
    switchTo(id);
  }
  return answer.switched();
});
```

An unknown quality is Rejected before any effect runs, and the current one returns the instance the row was given, which changes nothing and runs no handler. A rule that several rows could break, "the player stays paused while the source is not ready", is a plain function that each row it concerns calls on the snapshot from before the message (`ctx.read("source")`).

### The State Says What Happens

A state file is the one place that says what a thing is, what it can be and what happens to it: its variants, the rows by which each answers a signal, a fact or an outcome, the handlers each variant's flow declares with their arguments and their outcomes, each outcome with its row, the states it holds, and the events the application hears.

- **Declared, so checked.** The engine refuses a target's first send while a declared handler has no implementation, and an implementation is typed from its declaration. `checkOutcomes` of the tools reports each outcome the definitions declare that nothing in the program answers: one an implementation never answers, and every outcome of a handler no `addHandler` call registers.
- **The logic first.** The tools' `dummies(target)` stand in for every declared handler of one target, so the whole logic of a product is written and tested before any real handler exists; the real handlers come last, on that frame (see [Testing](/docs/testing)).
- **Read from the source.** `listStates` lists a flow's whole tree from its definitions, and the tools draw it (`drawStates`) and report it one fact per line (`flowReport`).

### Type Safety

Payloads, props, rows, arguments and outcomes are typed from the definitions:

```typescript
const updateUser = defineSignal<{ id: string; name?: string; email?: string }>("updateUser");

// updateUser({ name: "Alice" }); // error: id is missing
// updateUser({ id: "123", age: 30 }); // error: age is not a field
const signal = updateUser({ id: "123", name: "Alice" });
```

- A row's state and payload are typed by its variant and message; its answer must be its own state's.
- An implementation is typed by its declaration: it gets the arguments its builder returns, and answers only the declared outcomes, each with its data.
- `ctx.read("name")` is typed by the flow's definitions when the state declares them (`defineState<Props, Defs>()`), and `isIn(instance, "variant")` checks the variant names.

### Composition Over Inheritance

Behavior is built from small, focused states, each with its own messages, rows and handlers:

```typescript
const playbackState = defineState<{ position: number }>().name("playback").variant("stopped", { initial: true }).build();
const volumeState = defineState<{ level: number }>().name("volume").variant("audible", { initial: true }).build();

// The target holds one prop per state, under the state's name.
interface MediaPlayer {
  playback: InstanceOf<typeof playbackState>;
  volume: InstanceOf<typeof volumeState>;
}
```

States compose in depth too: a prop that `.holds()` declares may hold another state's instance, or an `Items` of them, and those nested states take messages and run handlers like top-level ones, while their parent decides which of them exist (see [Nested States](/docs/core-concepts#nested-states)).

### Explicit Over Implicit

An event names what the application hears and builds it from the states before and after; a listener names the event it hears:

```typescript
using started = listen(screen, mediaState.events.started, ({ position }) => updateUi(position));
```

### Fail Fast

A misuse fails at once, with a message that names it: a second `defineFlow` for a variant throws, a send with a declared handler left unimplemented throws, an answer that breaks a rule of the plan is an Error before any handler runs, and a refusal says why, as the login rows under Explicit Feedback show:

```typescript
// A second defineFlow of the guest variant defined under Explicit Feedback:
// defineFlow(userState.guest, { ... }); // throws: Flow is already defined: user.guest [SF093] Call defineFlow once per variant, with all its reducers.
```

## Key Principles in Practice

1. **Design the states first:** their props and variants, the messages each takes, the handlers each variant runs and the outcomes each may answer.
2. **Name signals for their intent, facts for what happened.**
3. **Test the logic on dummies,** then write the real handlers and test them on a fake world.
4. **Send through `lock()`,** and chain `.expect(...).done()`.
5. **Let the row decide:** validation and resolution in pure rows; handlers apply what their arguments say, and bring the world's data in as outcomes.
6. **Release after the commit:** a commit delegate or a `DisposableBox` for what a step replaces, the step's `AbortSignal` for what a refused step made.
7. **Let the types work:** declare payloads, props, outcomes and the flow's definitions, and let the compiler check the rest.
