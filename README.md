# StateFlow

Type-safe, immutable state management for TypeScript, built on **signals**, **flows**, and frozen **state snapshots**.

[![npm version](https://img.shields.io/npm/v/@state-flow/core.svg)](https://www.npmjs.com/package/@state-flow/core)
[![CI](https://github.com/ilya-pirogov/stateflow/actions/workflows/ci.yml/badge.svg)](https://github.com/ilya-pirogov/stateflow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A state file says what a thing is, what it can be and what happens to it: its variants, the rows by which each variant
answers a signal from the application or a fact from the world, the handlers each variant runs with the outcomes each
may answer, and the events the application hears. So the whole logic of a product is written, and tested on generated
dummies, before any real handler exists; the real handlers come last, on that frame.

## Why StateFlow

- **Rows decide, handlers act.** A row is a pure, synchronous function from an instance and a message to what the
  instance becomes. Every effect lives in a handler that its variant's flow declares by name, with the arguments it gets
  and the outcomes it may answer; a handler never chooses the next state, and the world's data reaches props only as an
  outcome that a row takes.
- **Declared, so checked.** The engine refuses a target's first send while a declared handler has no implementation.
  An implementation is registered by the handler's ref and typed from its declaration: its arguments, and one answer
  factory per outcome. `checkOutcomes` of the tools reports each outcome the definitions declare that nothing in the
  program answers: one an implementation never answers, and every outcome of a handler no `implement` call registers.
  Each finding says its `kind`: an outcome `unanswered`, or a registration the check could not read, `unread`.
- **Logic first, on dummies.** `dummies(target)` of the tools stands in for every declared handler of a target, with a
  spy and the declared outcomes to answer; a test scripts only the answers it is about.
- **Waiting for the world is declared.** A transition (`StateResult.transition(next, temp, failed)`) holds the lock
  while its work runs; a background handler (`on: "background"`) runs with the lock free, and its answer comes later
  as a step of its own. The engine owns the AbortSignal and the timeout of both.
- **Deeply immutable snapshots.** Instances are deep-frozen. A live resource sits in an opaque `Box`, whose `deref()`
  throws inside a row, or in a `DisposableBox`, which the engine disposes once no state holds it.
- **Events in the state.** A state declares its events; the engine decides them when the lock is released (a commit
  made with no lock held decides its own, and so do a transition's temp step and its end) and delivers them after, so
  a listener sees the states before and after a whole operation.
- **Type safety end to end.** Payloads, rows, outcomes and their data, implementations, events and sibling reads by
  name (`ctx.read`, `isIn`) are checked at compile time.

## Installation

```bash
npm install @state-flow/core
npm install --save-dev @state-flow/tools
```

**Requirements.** The types need **TypeScript 5.6+**: `implement` uses `NoInfer` (5.4), and `Items` returns
`MapIterator` (5.6). The package is built for ES2020 and polyfills `Symbol.dispose` and `Symbol.asyncDispose`, so it
runs on Node.js 18+ and current browsers. The examples use `using` and `await using`, which need the
`ESNext.Disposable` lib. `@state-flow/tools` is a development dependency, shipped as TypeScript source.

## Quick start: a microphone

The application opens a microphone with the constraints it wants, turns its sound on and off, resets its echo
canceller and closes it; the browser may refuse, or end the track. The state file, the class and the real handlers
below are the files of [`packages/core/examples/microphone`](./packages/core/examples/microphone) as they are, with the
engine imported by its package name and a first line that names the file. The logic test is three of the cases of
[`microphone-example.spec.ts`](./packages/tools/src/.tests/microphone-example.spec.ts), the example's test in the
tools. They come in the order they are written.

### 1. The state file

```typescript
// microphone.state.ts
/**
 * The microphone: the app opens it with the constraints it wants, turns its sound on and off, and closes it. Opening
 * waits for the browser, which may first ask the user, so the microphone keeps taking the app's signals meanwhile.
 *
 * Who moves it
 *   the app        the signals open, close, setEnabled and resetEcho
 *   the browser    the fact streamEnded: the track ended (the device was unplugged, the permission revoked)
 *   its handlers   openStream's outcome, once the browser answered
 *
 * The words of this page
 *   instance  the microphone's value at one time: its variant (off, live or failed) with its props, frozen
 *   signal    what the app asks for
 *   fact      what the world reports. The engine takes it as it takes a signal; the log says which it was.
 *             streamEnded comes from the track's onended, which openStream's implementation sets
 *             (microphone.handlers.ts): it takes the lock and sends the fact
 *   step      the microphone takes one signal, fact or openStream's outcome: its row decides the next instance, the
 *             handlers that run inside the step run, and the instance commits
 *   lock      one sender at a time: a sender takes the microphone's lock, and its steps run while it holds it.
 *             openStream's outcome waits for the lock as a sender does, unless the send that entered live still holds
 *             it: then it runs under that send's lock. microphone.ts lets the lock go before it awaits the outcome
 *   row       what a variant does with one signal, fact or outcome, given in its defineFlow: a function under the
 *             message's name, or the one an outcome's declaration takes by `.row()`. A variant ignores a message it
 *             has no row for, as live ignores open
 *   handler   what a variant asks of the world (the browser here), declared under `handlers` in its defineFlow: when
 *             it runs (`on`), what it gets (`args`), and its outcomes. defineFlow returns the handlers' refs, such as
 *             microphoneLive.openStream, by which microphone.handlers.ts registers their implementations
 *   outcome   what a handler answers: its name, its kind and its data's type; a comment says what its name does not
 *   on        the moment: when a handler runs, and what its outcomes' rows do. This file uses three of the seven:
 *               "background"  after the step that entered live committed, with the lock free. Each outcome is a step
 *                             of its own, decided by its row: required on an outcome with data and on a rejected one,
 *                             optional on the rest, which without one change nothing here
 *               "update"      inside a step that keeps live, when its arguments changed; entering live is
 *                             no update. Only an ok outcome with data has a row; it folds: it puts the data into live
 *                             in the same step. applyEnabled's outcomes carry none
 *               "call"        inside the step whose row answered StateResult.call("<name>", args), by the name of a
 *                             call live's defineFlow declares: its ref does not exist yet inside that defineFlow, and
 *                             the compiler checks the name and the arguments all the same. No row: a call's outcomes
 *                             carry no data
 *             enter, exit, commit and transition: the API reference, "Declared handlers"; examples.ts uses each
 *   kind      ok, ignored or rejected: what the outcome says of the world, and the kind of its record (microphone.ts
 *             reads it). Inside a step, a rejected outcome refuses the step. A background outcome's row alone decides
 *             its step, so an ignored outcome may still move the microphone (nothingAsked) and a rejected one refuses
 *             nothing (refused)
 *
 * Another state, such as a level meter, takes an outcome of openStream under `takes` in its own defineFlow. `from` is
 * a function, which the engine calls once every module has loaded:
 *   takes: [{ from: () => [microphoneLive.openStream], rows: { gotStream: (meter, { stream }) => ... } }]
 *
 * Besides openStream's outcomes the engine records two of its own, whose kind and name are both `error` or both
 * `dropped`: error when openStream threw, which leaves the microphone live without a stream until the app closes it,
 * and dropped when the microphone left live, or its flow was disposed, before the browser answered.
 *
 * microphone.mmd beside this file is its diagram, which drawStates of @state-flow/tools draws from this file's code,
 * with no walk.
 */
import {
  type DisposableBox,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  ignored,
  isIn,
  ok,
  passedByCaller,
  rejected,
  StateResult,
} from "@state-flow/core";

/** What the app asks the browser for: true for any microphone, false for no audio at all, or constraints. */
export type AudioConstraints = boolean | { readonly deviceId?: string; readonly echoCancellation?: boolean };

/** The browser's audio track, as much of it as the microphone uses. */
export interface AudioTrack {
  /** Whether the track sends sound. */
  enabled: boolean;
  readonly readyState: "live" | "ended";
  /** Called once the browser ended the track; not when the app stopped it. */
  onended: (() => void) | null;
  stop(): void;
  /** The track's echo canceller; null when the device has none. */
  readonly echoCanceller: { reset(): void } | null;
}

/** The stream the browser opened, as the microphone holds it: disposing it stops its track. */
export class OpenStream implements Disposable {
  constructor(readonly track: AudioTrack) {}

  [Symbol.dispose](): void {
    this.track.stop();
  }
}

type MicrophoneProps = {
  /** What the app asked for when it opened the microphone. */
  constraints: AudioConstraints;
  /** The open stream; null while the browser has not answered, and in off and failed. Dropping it stops the track. */
  stream: DisposableBox<OpenStream> | null;
  /** Whether the stream came from the browser's defaults because the device could not meet the constraints. */
  fallback: boolean;
  /** Whether the app wants sound; kept while the microphone is off, and applied to every stream it opens. */
  enabled: boolean;
  /** In failed, why it failed; null elsewhere. */
  error: string | null;
};

/** What the microphone holds once it has let its stream go: the engine stops a stream once no state holds its box. */
const released = { stream: null, fallback: false } as const;

export const microphoneSignals = {
  /** Opens the microphone from `constraints`. */
  open: defineSignal<{ constraints: AudioConstraints }>("open"),
  /** Lets the microphone go, and its stream with it. */
  close: defineSignal("close"),
  /** Turns the sound on or off without reopening the stream. */
  setEnabled: defineSignal<{ enabled: boolean }>("setEnabled"),
  /** Has the echo canceller forget the room it learned, as after the user moved the speakers. */
  resetEcho: defineSignal("resetEcho"),
};

export const microphoneFacts = {
  /** The browser ended the track of `stream`. */
  streamEnded: defineFact<{ stream: DisposableBox<OpenStream> }>("streamEnded"),
};

export const microphoneState = defineState<MicrophoneProps>()
  // its name in the log, and the field of the target that holds its instance (microphone.ts)
  .name("microphone")
  .signals(microphoneSignals)
  .facts(microphoneFacts)

  // the app has not opened the microphone, or closed it, or asked for no audio
  .variant("off", { initial: true })

  // the app opened the microphone: first while the browser answers, then holding the stream it opened
  .variant("live")

  // the browser refused the microphone, or its track ended; `error` says why
  .variant("failed")

  .events({
    /** The stream opened; `fallback` says whether from the browser's defaults. */
    opened: (before, after) =>
      isIn(after, "live") && after.stream !== null && !after.stream.equals(before?.stream)
        ? { fallback: after.fallback }
        : undefined,
    /** The microphone failed. */
    failed: (before, after) => (isIn(after, "failed") && !isIn(before, "failed") ? { error: after.error } : undefined),
  })
  .build();

defineFlow(microphoneState.off, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});

export const microphoneLive = defineFlow(microphoneState.live, {
  signals: {
    close: (mic) => microphoneState.off({ ...mic, ...released }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
    resetEcho: (mic) =>
      mic.stream === null
        ? StateResult.ignored("the stream has not opened")
        : StateResult.call("resetCanceller", { stream: mic.stream }),
  },

  facts: {
    // The report waits for the lock, and the app may have opened another stream meanwhile.
    streamEnded: (mic, { stream }) =>
      mic.stream?.equals(stream) === true
        ? microphoneState.failed({ ...mic, ...released, error: "the track ended" })
        : StateResult.ignored("a stream the microphone no longer holds"),
  },

  handlers: {
    // It would start again only if its arguments changed while it waits, and no row of live changes the constraints.
    openStream: {
      on: "background",
      args: (mic) => ({ constraints: mic.constraints }),
      outcomes: {
        // The browser opened a stream that meets the constraints.
        gotStream: ok<{ stream: DisposableBox<OpenStream> }>().row((mic, { stream }) => ({
          ...mic,
          stream,
          fallback: false,
        })),

        // The device could not meet the constraints, so the browser opened its default stream.
        gotFallbackStream: ok<{ stream: DisposableBox<OpenStream> }>().row((mic, { stream }) => ({
          ...mic,
          stream,
          fallback: true,
        })),

        // The constraints ask for no audio.
        nothingAsked: ignored().row((mic) => microphoneState.off({ ...mic, ...released })),

        refused: rejected<{ name: string }>().row((mic, { name }) =>
          microphoneState.failed({ ...mic, ...released, error: name }),
        ),
      },
    },

    applyEnabled: {
      on: "update",
      args: (mic) => ({ stream: mic.stream, enabled: mic.enabled }),
      outcomes: {
        applied: ok(), // The track sends sound as the app wants.
        noStream: ignored(), // The stream has not opened yet; it gets the sound when it lands.
        ended: ignored(), // The track has ended; streamEnded fails the microphone.
      },
    },

    resetCanceller: {
      on: "call",
      args: passedByCaller<{ stream: DisposableBox<OpenStream> }>(),
      outcomes: {
        reset: ok(), // The echo canceller forgot the room.
        noCanceller: rejected(),
      },
    },
  },
});

defineFlow(microphoneState.failed, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints, error: null }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});
```

A row that returns props keeps its variant; one that returns an instance, `microphoneState.off({...})`, moves the
microphone to that variant.

### 2. The logic test, on dummies

No handler is written yet: the dummies stand in for all three, and each case scripts only the answers it is about.
Unscripted, a handler that runs inside its step does nothing, and a background handler waits until the test answers
its call (`pending`). `standInBox` stands in for the browser's stream: a box the engine can dispose, which counts its
disposals.

```typescript
// microphone.test.ts
import { isIn, settled } from "@state-flow/core";
import { dummies, recordEvents, standInBox } from "@state-flow/tools";
import { describe, expect, it } from "vitest";
import { Microphone } from "./microphone";
import { microphoneLive, microphoneState, type OpenStream } from "./microphone.state";

describe("the microphone, on its dummies", () => {
  const { openStream, applyEnabled } = microphoneLive;
  const { opened, failed } = microphoneState.events;

  it("got a stream: the microphone holds it, the app hears it opened, and closing stops it", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));

    expect(await mic.open({ deviceId: "usb" })).toBe("gotStream");
    expect(world.calls(openStream)).toEqual([{ constraints: { deviceId: "usb" } }]);
    expect(mic.microphone).toMatchObject({ stream, fallback: false });

    await mic.close();
    expect(isIn(mic.microphone, "off")).toBe(true);
    expect(stream.deref().disposals).toBe(1);
    await settled(mic);
    expect(heard).toEqual([["microphone.opened", { fallback: false }]]);
  });

  it("the browser refused: the microphone fails with the refusal's name, and the app hears it", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    world.answer(openStream, (_args, answer) => answer.refused({ name: "NotAllowedError" }));

    expect(await mic.open(true)).toBe("refused");
    expect(isIn(mic.microphone, "failed")).toBe(true);
    expect(mic.microphone.error).toBe("NotAllowedError");
    await settled(mic);
    expect(heard).toEqual([["microphone.failed", { error: "NotAllowedError" }]]);
  });

  it("the sound: kept while off, applied when the stream lands and whenever it changes after", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");

    await mic.setEnabled(false);
    // Entering live runs no update handler, so nothing is applied until live's arguments change: here the app's sound
    // while the stream has not landed, then the stream.
    const opening = mic.open(true);
    await mic.setEnabled(true);
    const [call] = world.pending(openStream);
    call.resolve((answer) => answer.gotStream({ stream }));
    await opening;
    await mic.setEnabled(false);
    // The same value again changes no argument, so nothing is applied.
    await mic.setEnabled(false);

    expect(world.calls(applyEnabled)).toEqual([
      { stream: null, enabled: true },
      { stream, enabled: true },
      { stream, enabled: false },
    ]);
  });
});
```

### 3. The class

```typescript
// microphone.ts
import { applyFlow, type InstanceOf, lock, type Result, ResultKind, type Signal, type StateManager } from "@state-flow/core";
import { type AudioConstraints, microphoneLive, microphoneSignals, microphoneState } from "./microphone.state";

/** The app's microphone. */
export class Microphone {
  /** Where the microphone is: off, live or failed. applyFlow finds the field by the state's name, "microphone", and
   * puts the new instance here on every commit. */
  microphone: InstanceOf<typeof microphoneState> = microphoneState.off({
    constraints: false,
    stream: null,
    fallback: false,
    enabled: true,
    error: null,
  });

  /**
   * `handlers` registers the microphone's handlers: `microphoneHandlers(browser)` in the app. A logic test registers
   * none and calls `dummies(mic)` of @state-flow/tools, which stands in for every declared handler and answers what the
   * test scripts. The handlers get the microphone to send it the fact streamEnded.
   */
  constructor(handlers: (sm: StateManager, mic: Microphone) => void) {
    applyFlow(this, [microphoneState], (sm) => handlers(sm, this));
  }

  /**
   * Opens the microphone from `constraints`. Resolves once the browser answered, to the name of openStream's outcome,
   * or to "dropped" when the app closed the microphone first. Rejects when the microphone is live already (live
   * ignores open, and expect(OK) throws on Ignored), and with what openStream threw when it threw.
   */
  async open(constraints: AudioConstraints) {
    const opening = (await this.#send(microphoneSignals.open({ constraints }))).expect(ResultKind.OK);
    // A list, one record per place in the target that holds the state; the microphone is in one.
    const [opened] = (await opening.done()).outcomesOf(microphoneLive.openStream);
    if (opened.kind === "error") {
      throw opened.data;
    }
    return opened.name;
  }

  /** Lets the microphone go; its stream stops. */
  async close(): Promise<void> {
    await this.#send(microphoneSignals.close());
  }

  /** Turns the sound on or off: of the open stream, and of every stream the microphone opens later. */
  async setEnabled(enabled: boolean): Promise<void> {
    await this.#send(microphoneSignals.setEnabled({ enabled }));
  }

  /** Has the echo canceller forget the room. Resolves to false when there is no open stream or no canceller. */
  async resetEcho(): Promise<boolean> {
    // A call runs inside its step, so its outcome is on the send's result at once.
    const records = (await this.#send(microphoneSignals.resetEcho())).outcomesOf(microphoneLive.resetCanceller);
    return records.some(({ name }) => name === "reset");
  }

  /**
   * Takes the microphone's lock, sends `signal`, and lets the lock go before it returns the send's result. So open()
   * awaits done() with the lock released, and close() does not wait behind the browser, which may take as long as the
   * user does.
   */
  async #send(signal: Signal): Promise<Result> {
    await using send = await lock(this);
    return send(signal);
  }
}
```

### 4. The real handlers

```typescript
// microphone.handlers.ts
import { DisposableBox, lock, type StateManager } from "@state-flow/core";
import type { Microphone } from "./microphone";
import {
  type AudioConstraints,
  type AudioTrack,
  microphoneFacts,
  microphoneLive,
  OpenStream,
} from "./microphone.state";

/** The browser, as much of it as the microphone needs. */
export interface Browser {
  /** Opens a stream with one audio track; rejects with an error whose name says why (see the handlers below). */
  getUserMedia(constraints: { audio: AudioConstraints }): Promise<{ getAudioTracks(): AudioTrack[] }>;
}

/** The microphone's handlers on `browser`: `new Microphone(microphoneHandlers(navigator.mediaDevices))`. */
export function microphoneHandlers(browser: Browser) {
  return (sm: StateManager, mic: Microphone): void => {
    // live, entered: the browser opens the stream from the constraints, or from its defaults when the device cannot
    // meet them (it then rejects with an OverconstrainedError)
    sm.implement(microphoneLive.openStream, async ({ constraints }, { answer }) => {
      if (constraints === false) {
        return answer.nothingAsked();
      }

      try {
        return answer.gotStream({ stream: held(await browser.getUserMedia({ audio: constraints })) });
      } catch (error) {
        if (nameOf(error) !== "OverconstrainedError") {
          return answer.refused({ name: nameOf(error) });
        }
      }

      try {
        return answer.gotFallbackStream({ stream: held(await browser.getUserMedia({ audio: true })) });
      } catch (error) {
        return answer.refused({ name: nameOf(error) });
      }
    });

    // live, changed: the track sends sound or not
    sm.implement(microphoneLive.applyEnabled, ({ stream, enabled }, { answer }) => {
      if (stream === null) {
        return answer.noStream();
      }

      const { track } = stream.deref();
      if (track.readyState === "ended") {
        return answer.ended();
      }
      track.enabled = enabled;
      return answer.applied();
    });

    // live, called: the echo canceller forgets the room
    sm.implement(microphoneLive.resetCanceller, ({ stream }, { answer }) => {
      const canceller = stream.deref().track.echoCanceller;
      if (canceller === null) {
        return answer.noCanceller();
      }
      canceller.reset();
      return answer.reset();
    });

    /** The box of the stream the browser opened; the browser's end of its track reaches the microphone as a fact. */
    function held(stream: { getAudioTracks(): AudioTrack[] }): DisposableBox<OpenStream> {
      const [track] = stream.getAudioTracks();
      const box = DisposableBox.of(new OpenStream(track));
      track.onended = async () => {
        await using send = await lock(mic);
        send(microphoneFacts.streamEnded({ stream: box }));
      };
      return box;
    }
  };
}

/** The name of what getUserMedia rejected with, always an Error: a DOMException, such as NotAllowedError or
 * OverconstrainedError, or a TypeError. */
function nameOf(error: unknown): string {
  return (error as Error).name;
}
```

The logic test cannot notice a real handler that answers otherwise than its script: the handlers' own test, on a fake
browser, does. `drawStates` of the tools draws the microphone's diagram from the state file's code
([`microphone.mmd`](./packages/core/examples/microphone/microphone.mmd)).

## Core concepts

| Concept | What it is |
| --- | --- |
| **Signal and fact** | A typed message: a signal is what the application asks for (`defineSignal`), a fact what the world reports (`defineFact`). The engine takes both alike; `.signals()` takes only signals and `.facts()` only facts. |
| **State** | An immutable definition with named variants, made with `defineState`: `.variant(name, { initial, transitional, async })` (a `transitional` variant is held only while a transition runs; an `async` one is entered only as a transition's next), `.holds()` for the props that hold nested states, `.events()`. |
| **Row** | What a variant does with one signal, fact or outcome: a pure function from the instance to props (the variant stays), an instance of its state, or a `StateResult`. `defineFlow(variant, { signals, facts, handlers, takes, failure })` gives a variant its rows and its handlers; an outcome's row is written on its declaration, `ok<D>().row(fn)`, and another state's outcome is taken under `takes`. |
| **Step** | One message taken by a target: the rows decide, the handlers inside the step run, and the instances commit. A refused step commits nothing, or the failed its row named. |
| **Declared handler** | `{ on, args, outcomes }` under `handlers` in a variant's `defineFlow`. `on` is `enter`, `update`, `exit`, `commit`, `transition`, `background` or `call`; `args` builds what it gets from the instance; `outcomes` are what it may answer: `ok`, `ignored`, `rejected`, each with the type of its data and a comment where its name does not say what it means, `timedOut(ms)`, which only a background or a transition handler declares, and `threw()`, which only a background handler declares. |
| **`implement`** | Registers the implementation of a declared handler by its ref, which `defineFlow` returns (`microphoneLive.openStream`), in `applyFlow`'s setup. The first send throws while one is missing (SF103). |
| **Declared transition** | `StateResult.transition(next, temp, failed, options?)`: temp commits at once, the transition handlers of the asynchronous variant next enters do the work under the lock, then next or failed commits. |
| **Background handler** | Work that does not hold the lock: started once its variant is entered, aborted when the node leaves it; its outcome is a step of its own, and `done()` of the send whose step, or whose transition's end, started it waits for that step. |
| **Call** | `StateResult.call("<handler>", args)`: the node stays as it is, and the call handler of that name runs in the step. |
| **`failed` and `failure`** | Where a node goes when a handler refuses its step or a transition's work fails, and the row that gets the failure's `{ kind, reason, error, handler, outcome, data }` there. |
| **Nested states and `Items`** | A prop declared by `.holds()` that holds another state's instance, an instance of one of several listed states, or an immutable map or keyed set of one state's instances (`def.items()`). |
| **Events** | Declared on the state, decided at a lock's release, at a commit made with no lock held, and at a transition's temp step and end; heard with `listen`. |
| **`lock` / `send`** | An exclusive, queued lock and the `send` that dispatches under it. |
| **`replaceHandlers` / `noOutcome`** | Stand in for every declared handler of one target; a stand-in that answers `noOutcome` does nothing. The tools' dummies are built on it. |
| **`Box` / `DisposableBox`** | An opaque handle for a live resource in state (`deref` throws in rows), and one the engine disposes once no state holds it. |

## Documentation

Full documentation lives at **[stateflow.dev](https://stateflow.dev)**: core concepts, the signal system, state
consistency and visibility, the API reference, a media-player example, testing, and the architecture guide.

**For coding agents:** the package ships `agent-guide.md` (`node_modules/@state-flow/core/agent-guide.md` once
installed), written for its version.

The site's source is in [`docs/`](./docs) (a Next.js app). To run it locally:

```bash
cd docs
yarn install
yarn dev
```

## Development

```bash
npm install      # install dependencies
npm test         # run the test suite (vitest)
npm run build    # bundle (tsup) + emit type declarations (tsc)
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## License

[MIT](./LICENSE) © Ilya Pirogov
