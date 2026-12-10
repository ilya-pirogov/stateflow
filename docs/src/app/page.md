---
title: StateFlow
description: Type-safe, immutable state management with guaranteed signal handling
---

StateFlow is type-safe state management for TypeScript: a state file says what a thing is, what it can be and what
happens to it, pure rows decide where the state goes, declared handlers act on the world, and every state is a
frozen snapshot. {% .lead %}

## Why StateFlow?

- **Every message has a result.** A signal or a fact commits, is ignored, is rejected or fails, and the caller learns
  which; nothing is dropped silently.
- **One place for each decision.** Rows are pure and synchronous. Each variant's `defineFlow` declares its handlers,
  with the arguments each gets and the outcomes each may answer; a handler acts and answers an outcome, and the rows
  decide what it means.
- **The logic first.** The tools' dummies stand in for every declared handler, so a product's whole logic is written
  and tested before any real handler exists.
- **Immutable snapshots.** Every instance is deep-frozen. A live resource sits in a `Box`, or in a `DisposableBox`
  that the engine disposes once the state drops it.
- **Waiting for the world is declared.** A transition names its three ends and holds the lock while it waits; a
  background handler waits with the lock free, and its answer is a step of its own.
- **Visible.** Every step writes a log entry, and a state declares the events the application hears once an
  operation committed.

## Core Architecture

```typescript
// 1. Signals: what the application asks for
const signals = {
  play: defineSignal("play"),
  setVolume: defineSignal<{ level: number }>("setVolume"),
};

// 2. States: immutable snapshots with named variants
const playbackState = defineState<{ position: number; volume: number }>()
  .name("playback")
  .signals(signals)
  .variant("paused", { initial: true })
  .variant("playing")
  .build();

// 3. Flows: the pure rows of each variant
defineFlow(playbackState.paused, {
  signals: {
    play: (state) => playbackState.playing(state),
    setVolume: (state, { level }) => ({ ...state, volume: level }),
  },
});
```

## Quick Example

```typescript
import { applyFlow, defineFlow, defineSignal, defineState, lock } from "@state-flow/core";

const signals = { increment: defineSignal("increment") };

const counterState = defineState<{ count: number }>()
  .name("counter")
  .signals(signals)
  .variant("active", { initial: true })
  .stringRepr((s) => `count=${s.count}`)
  .build();

defineFlow(counterState.active, { signals: { increment: (s) => ({ count: s.count + 1 }) } });

const app = { counter: { count: 0 } };
applyFlow(app, [counterState], () => {});

// Signals go through a lock, and every send returns a result.
{
  await using send = await lock(app);
  await send(signals.increment()).done();
}
console.log(`${app.counter}`); // "counter.active(count=1)"
```

The types need TypeScript 5.6+, and `await using` an ES2022+ target; see [Installation](/docs/installation).

## Next Steps

- [Core Concepts](/docs/core-concepts): messages, states, rows, declared handlers, transitions and events
- [Testing](/docs/testing): the logic on dummies, the handlers on a fake world
- [API Reference](/docs/api-reference): every export, with its rules
