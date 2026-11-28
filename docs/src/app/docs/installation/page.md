---
title: Installation
description: Get started with StateFlow in your project
---

Install the packages, set up TypeScript, and run a first flow. {% .lead %}

## Package Installation

{% callout type="note" %}
StateFlow's types need **TypeScript 5.6+**: `addHandler` uses `NoInfer` (5.4), and `Items` returns `MapIterator`
(5.6). The package is built for ES2020 and polyfills `Symbol.dispose` and `Symbol.asyncDispose`, so it runs on
Node.js 18+ and current browsers.
{% /callout %}

`@state-flow/core` is the engine. `@state-flow/tools`, the tools for testing and reading code built on it (the
dummies, the walk, the outcome check, the diagram), is a development dependency, shipped as TypeScript source: it
needs `typescript` installed beside it.

### Using npm

```bash
npm install @state-flow/core
npm install --save-dev @state-flow/tools
```

### Using yarn

```bash
yarn add @state-flow/core
yarn add --dev @state-flow/tools
```

### Using pnpm

```bash
pnpm add @state-flow/core
pnpm add --save-dev @state-flow/tools
```

## TypeScript Configuration

A `tsconfig.json` for an application that uses StateFlow:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "lib": ["ES2023", "ESNext.Disposable", "DOM"],
    "strict": true,
    "moduleResolution": "Bundler"
  }
}
```

- **`strict: true`**: the library's sources and the examples on these pages compile under it.
- **`ESNext.Disposable`** provides `Disposable`, `AsyncDisposable` and `Symbol.dispose`, which StateFlow's types and
  the `using` / `await using` syntax of the examples need.
- **`ES2022`** as the target is this example's choice. The published bundle is ES2020, so an application may target
  anything from ES2020 up without a bundler that downlevels dependencies. `ESNext` modules allow the top-level `await`
  of the minimal example below.
- **`DOM`** is for browser applications only.

## Framework Integration

StateFlow needs no adapter: a state declares the events the UI hears, a component listens with `listen()`, and it
sends signals through `lock()`. The helpers below share an `app-state` module, whose playback state tells every change
of its instance as its event `changed`:

```typescript
// app-state.ts
import { applyFlow, defineFlow, defineSignal, defineState, type InstanceOf } from "@state-flow/core";

export const signals = { play: defineSignal("play"), pause: defineSignal("pause") };

export const playbackState = defineState<{ position: number }>()
  .name("playback")
  .signals(signals)
  .variant("paused", { initial: true })
  .variant("playing")
  // The instance after a change; a top-level state's builder runs wherever anything in the flow changed.
  .events({ changed: (before, after) => (after !== before ? after : undefined) })
  .build();

defineFlow(playbackState.paused, { signals: { play: (p) => playbackState.playing(p) } });
defineFlow(playbackState.playing, { signals: { pause: (p) => playbackState.paused(p) } });

export type Playback = InstanceOf<typeof playbackState>;

export class MyApp {
  playback: Playback = playbackState.paused({ position: 0 });

  constructor() {
    applyFlow(this, [playbackState], () => {});
  }
}
```

### React Integration

```tsx {% unchecked="needs React, which this repository does not install" %}
import { useEffect, useState } from "react";
import { isIn, listen, lock } from "@state-flow/core";
import { type MyApp, type Playback, playbackState, signals } from "./app-state";

function usePlayback(app: MyApp): Playback {
  const [playback, setPlayback] = useState(app.playback);

  useEffect(() => {
    // Not `using`: that would stop listening as soon as this callback returns.
    const listener = listen(app, playbackState.events.changed, (state) => setPlayback(state));
    return () => listener[Symbol.dispose]();
  }, [app]);

  return playback;
}

export function PlayerControls({ app }: { app: MyApp }) {
  const playback = usePlayback(app);

  const toggle = async () => {
    await using send = await lock(app);
    await send(isIn(playback, "playing") ? signals.pause() : signals.play()).done();
  };

  return <button onClick={toggle}>{isIn(playback, "playing") ? "Pause" : "Play"}</button>;
}
```

### Vue Integration

```typescript {% unchecked="needs Vue, which this repository does not install" %}
import { onUnmounted, shallowRef } from "vue";
import { listen } from "@state-flow/core";
import { type MyApp, playbackState } from "./app-state";

export function usePlayback(app: MyApp) {
  const playback = shallowRef(app.playback);

  const listener = listen(app, playbackState.events.changed, (state) => {
    playback.value = state;
  });
  onUnmounted(() => listener[Symbol.dispose]());

  return playback;
}
```

### Angular Integration

```typescript {% unchecked="needs Angular and RxJS, which this repository does not install" %}
import { Injectable, type OnDestroy } from "@angular/core";
import { BehaviorSubject } from "rxjs";
import { listen } from "@state-flow/core";
import { type MyApp, type Playback, playbackState } from "./app-state";

@Injectable({ providedIn: "root" })
export class PlaybackService implements OnDestroy {
  private readonly listeners: Disposable[] = [];

  playback(app: MyApp): BehaviorSubject<Playback> {
    const subject = new BehaviorSubject(app.playback);
    this.listeners.push(listen(app, playbackState.events.changed, (state) => subject.next(state)));
    return subject;
  }

  ngOnDestroy(): void {
    for (const listener of this.listeners) {
      listener[Symbol.dispose]();
    }
  }
}
```

An event is decided when the lock that changed the state is released, or at once after a commit made with no lock
held, and delivered on a later turn of the flow's timers (see [Events](/docs/api-reference#events) for every delivery
point). A binding that must see every commit, including those inside one lock, uses `subscribeFlow()` instead.

## Bundlers

The package ships an ES module (`dist/index.mjs`), a CommonJS build (`dist/index.js`) and type declarations, all
for ES2020. A bundler that targets ES2020 or later takes it as it is.

## First Steps Checklist

{% callout type="note" title="Quick Start Checklist" %}
1. Install the packages
2. Configure TypeScript 5.6+ with `strict` and `ESNext.Disposable`
3. Define signals, facts and a state, with the handlers each variant declares and the events it tells
4. Define each variant's rows with `defineFlow`
5. Test the logic on the tools' dummies
6. Put the state on a target with `applyFlow`, and register the real handlers with `addHandler`
7. Send signals through `lock()`, and listen to the events in the UI
{% /callout %}

## Minimal Working Example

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

{
  await using send = await lock(app);
  await send(signals.increment()).done();
}
console.log(`${app.counter}`); // "counter.active(count=1)"
```

## Troubleshooting

- **Type errors in StateFlow's types**: TypeScript older than 5.6, or a `lib` without `ESNext.Disposable`.
- **`State object <name> not found`** from `applyFlow`: the target holds no props under that state's name.
- **`<target> doesn't contain state flows`**: a call on a target that `applyFlow` never set up.
- **`no implementation is set for <handlers>`** from the first send: a declared handler has no implementation;
  register each with `addHandler`, or stand in for them in a test (`dummies` of the tools).
- **`Lock is held`** or **`A transition is pending`** from `dispatch()`: send through `lock()` instead.
- **`Cannot dispatch to <name> from inside its own dispatch`**: a handler sent a signal to its own target; a
  follow-up belongs to the same dispatch (see [Signal system](/docs/signal-system#follow-ups-belong-to-the-same-dispatch)).

## Next Steps

- [Core Concepts](/docs/core-concepts): the model, piece by piece
- [Signal System](/docs/signal-system): signals, results and declared transitions
- [Media Player Example](/docs/media-player-example): a complete application
- [Testing](/docs/testing): the logic on dummies, the handlers on a fake world, and controlled time
