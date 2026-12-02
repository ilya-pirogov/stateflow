---
title: Testing
description: Testing strategies and patterns for StateFlow applications
---

A product on StateFlow is tested twice. The logic test drives the real object through its real methods while the tools' dummies stand in for every declared handler: it proves what the states do with every answer the world may give, before any real handler exists. The handlers' test runs the real handlers on a fake world: it proves that each answers what the logic expects. {% .lead %}

{% callout title="Complete files" %}
Each block below that imports `vitest` is a complete test file. The microphone's files are those of the [README](https://github.com/ilya-pirogov/stateflow#quick-start-a-microphone), in `packages/core/examples/microphone`; `./player` is the player of [Transitions and Time](#transitions-and-time).
{% /callout %}

## Testing Philosophy

- **Rows are pure functions:** an invalid request is `Rejected` and a redundant one changes nothing, with no effect to stub.
- **Results are explicit:** a test asserts the kind, the message, the outcome records and the state that committed.
- **Effects live in declared handlers:** the dummies stand in for all of them, so the logic runs on the answers a test scripts.
- **Time is the flow's:** every timer of a flow goes through its config, so a test controls it.

## What Each Test Proves

| | The logic test, on dummies | The handlers' test, on a fake world |
|---|---|---|
| Runs | the product's real states, rows and methods; every declared handler a dummy | the real handlers, the real states and methods; the world a fake |
| Proves | what every outcome, refusal, throw, timeout and abort does to the state, the results and the events | that each handler asks the world what its arguments say and answers the outcome the world's reply means |
| Cannot prove | that a real handler answers what its dummy's script does | every path of the logic: the fake world reaches only some |

A dummy answers what its script says, so the logic test cannot notice a real handler that answers otherwise: a script can drift from the handler it stands for. The handlers' own test is what catches that drift, so each outcome a handler declares is reached by one of its cases; `checkOutcomes` of the tools reports an outcome that nothing answers at all, the outcomes of a handler no implementation is registered for included.

## Definitions

```typescript
import { describe, expect, test } from "vitest";
import { defineSignal, defineState } from "@state-flow/core";

describe("definitions", () => {
  test("a variant builds frozen instances that print their state and variant", () => {
    const userState = defineState<{ id: string; name: string }>()
      .name("user")
      .variant("guest", { initial: true })
      .variant("authenticated")
      .build();

    const guest = userState.guest({ id: "u0", name: "Guest" });

    expect(guest.name).toBe("Guest");
    expect(Object.isFrozen(guest)).toBe(true);
    expect(String(guest)).toBe("user.guest(id=u0 name=Guest)");
  });

  test("a signal carries its name and its payload", () => {
    const login = defineSignal<{ email: string }>("login");

    const signal = login({ email: "test@example.com" });

    expect(signal[Symbol.toStringTag]).toBe("login");
    expect(signal.email).toBe("test@example.com");
  });
});
```

## Rows

A flow is exercised by sending messages to a target it was applied to. A state that declares no handler needs no dummies:

```typescript
import { describe, expect, test } from "vitest";
import { applyFlow, defineFlow, defineSignal, defineState, isIn, lock, ResultKind, StateResult } from "@state-flow/core";

const signals = {
  login: defineSignal<{ email: string; password: string }>("login"),
  failedLogin: defineSignal("failedLogin"),
  logout: defineSignal("logout"),
};

const userState = defineState<{ id: string; email: string; loginAttempts: number }>()
  .name("user")
  .signals(signals)
  .variant("guest", { initial: true })
  .variant("authenticated")
  .variant("locked")
  .build();

defineFlow(userState.guest, {
  signals: {
    login: (s, { email, password }) =>
      password === "correct"
        ? userState.authenticated({ id: "user123", email, loginAttempts: 0 })
        : StateResult.rejected("invalid credentials"),
    failedLogin: (s) =>
      s.loginAttempts + 1 >= 3
        ? userState.locked({ ...s, loginAttempts: s.loginAttempts + 1 })
        : { ...s, loginAttempts: s.loginAttempts + 1 },
  },
});
defineFlow(userState.authenticated, {
  signals: { logout: () => userState.guest({ id: "", email: "", loginAttempts: 0 }) },
});

function createApp() {
  const app = { user: userState.guest({ id: "", email: "", loginAttempts: 0 }) };
  applyFlow(app, [userState], () => {});
  return app;
}

describe("user flow", () => {
  test("a correct login authenticates", async () => {
    const app = createApp();

    await using send = await lock(app);
    const result = send(signals.login({ email: "test@example.com", password: "correct" }));

    expect(result.kind).toBe(ResultKind.OK);
    expect(isIn(app.user, "authenticated")).toBe(true);
    expect(app.user.email).toBe("test@example.com");
  });

  test("a wrong password is rejected, and nothing changes", async () => {
    const app = createApp();
    const before = app.user;

    await using send = await lock(app);
    const result = send(signals.login({ email: "test@example.com", password: "wrong" }));

    expect(result.kind).toBe(ResultKind.Rejected);
    expect(result.message).toBe("invalid credentials");
    expect(app.user).toBe(before);
  });

  test("three failed logins lock the account", async () => {
    const app = createApp();

    await using send = await lock(app);
    send(signals.failedLogin());
    send(signals.failedLogin());
    send(signals.failedLogin());

    expect(isIn(app.user, "locked")).toBe(true);
    expect(app.user.loginAttempts).toBe(3);
  });
});
```

A send that declares no transition and starts no background handler returns its final result at once; `await send(signal).done()` fits every kind. `expect()` checks the kind a result has at the call, and `done()` the final result: a send that starts a background handler has its step's kind at once, so a test that expects the result of its answer's step writes `(await send(signal).done()).expect(ResultKind.Rejected)`.

## The Logic Test, on Dummies

The logic is written and tested first, before any real handler exists: the product is built as production builds it, with no handler registered, and `dummies(target)` stands in for every handler its flow declares. Each dummy records its calls and answers what the test scripts:

- `answer(handler, script)`: from now on the handler answers what `script` picks with its outcome factories; a transition or a background handler answers without waiting for the test.
- Unscripted, a handler that runs inside its step answers `noOutcome`: the step goes on and nothing folds. A transition or a background handler leaves its call open until the test resolves it from `pending(handler)`; a background handler's answer is taken in a step of its own after `resolve` returns, so the test awaits `done()` of the send that started the handler to see it. A call stays open until the test resolves it, also after its transition or its background run ended (a timeout, an abort, leaving the variant), and resolving it then changes nothing: the engine drops a late answer. An accepted abort waits for the aborted work, no longer than the last bound of a handler of the work that has not answered. The test either resolves the work's open call, which ends the wait (the engine drops the answer), or moves the clock past that bound.
- `calls(handler)`: the arguments of every call, oldest first.
- A script that throws is a handler that threw. The engine checks a script's answer as it checks an implementation's: an outcome of another handler's factory is an Error (SF053).
- A later `dummies(target)` or `replaceHandlers` on the target replaces these dummies: their scripts and their dispose then do nothing.

`standInBox(name)` stands in for a world object a state holds: a `DisposableBox` the engine can dispose, which counts its disposals. `recordEvents(target, ...events)` records each payload the target delivers for the declared events, in the order delivered.

The microphone of the README, on its dummies (`packages/tools/src/.tests/microphone-example.spec.ts` in the repository holds every case):

```typescript
import { describe, expect, it } from "vitest";
import { isIn, lock, settled } from "@state-flow/core";
import { dummies, recordEvents, standInBox } from "@state-flow/tools";
import { Microphone } from "./microphone";
import { microphoneFacts, microphoneLive, microphoneState, type OpenStream } from "./microphone.state";

const { openStream, applyEnabled } = microphoneLive;
const { opened, failed } = microphoneState.events;

describe("the microphone's logic", () => {
  it("nothing asked: the microphone goes back to off", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    world.answer(openStream, (_args, answer) => answer.nothingAsked());

    expect(await mic.open(false)).toBe("nothingAsked");
    expect(world.calls(openStream)).toEqual([{ constraints: false }]);
    expect(isIn(mic.microphone, "off")).toBe(true);
  });

  it("openStream threw: open rejects with what it threw, and the microphone stays live without a stream", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const thrown = new Error("no media devices");
    world.answer(openStream, () => {
      throw thrown;
    });

    await expect(mic.open(true)).rejects.toBe(thrown);
    expect(isIn(mic.microphone, "live")).toBe(true);
    expect(mic.microphone.stream).toBe(null);
  });

  it("the browser answers after the app closed the microphone: the answer is dropped and its stream stopped", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");

    const opening = mic.open(true);
    await mic.close();
    expect(await opening).toBe("dropped");

    const [call] = world.pending(openStream);
    call.resolve((answer) => answer.gotStream({ stream }));
    await settled(mic);
    expect(isIn(mic.microphone, "off")).toBe(true);
    expect(stream.deref().disposals).toBe(1);
  });

  it("the browser ends the stream the microphone holds: it fails, and the app hears it", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));
    await mic.open(true);

    // The world reports the end as the real openStream's track will: a fact, under the microphone's lock.
    {
      await using send = await lock(mic);
      send(microphoneFacts.streamEnded({ stream }));
    }

    expect(mic.microphone.error).toBe("the track ended");
    expect(stream.deref().disposals).toBe(1);
    await settled(mic);
    expect(heard).toEqual([
      ["microphone.opened", { fallback: false }],
      ["microphone.failed", { error: "the track ended" }],
    ]);
  });

  it("an ended track: setEnabled changes only what the app wants, and the microphone stays live", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));
    world.answer(applyEnabled, (_args, answer) => answer.ended());
    await mic.open(true);

    await mic.setEnabled(false);
    expect(world.calls(applyEnabled)).toEqual([
      { stream, enabled: true },
      { stream, enabled: false },
    ]);
    expect(isIn(mic.microphone, "live")).toBe(true);
  });
});
```

A dummy stands in per target, never for the page: make it after the product is built and before its first send, and other targets keep their handlers. While it is in force every declared handler counts as set; once it is disposed, the target's next send checks again that every declared handler has an implementation.

## The Handlers' Test, on a Fake World

The real handlers come last, on the frame the logic test fixed, and their test drives the same object with them on a fake of the world. It proves what no dummy can: that each handler asks the world what its arguments say, and answers the outcome the world's reply means. The microphone's handlers on a fake browser (`packages/core/src/.tests/microphone-example-handlers.spec.ts` holds every case):

```typescript
import { describe, expect, it } from "vitest";
import { Microphone } from "./microphone";
import { type Browser, microphoneHandlers } from "./microphone.handlers";
import type { AudioConstraints, AudioTrack } from "./microphone.state";

/** A browser's track that counts how often it was stopped. */
class FakeTrack implements AudioTrack {
  enabled = true;
  readyState: "live" | "ended" = "live";
  onended: (() => void) | null = null;
  stops = 0;
  readonly echoCanceller = null;

  stop(): void {
    this.stops += 1;
  }
}

/** A browser whose getUserMedia answers each call with the next of `answers`: a track, or the name of a refusal. */
function fakeBrowser(...answers: Array<FakeTrack | string>) {
  const asked: AudioConstraints[] = [];
  const browser: Browser = {
    getUserMedia: async ({ audio }) => {
      asked.push(audio);
      const answer = answers[asked.length - 1];
      if (typeof answer === "string") {
        throw Object.assign(new Error(answer), { name: answer });
      }
      return { getAudioTracks: () => [answer] };
    },
  };
  return { browser, asked };
}

describe("the microphone's handlers, on a fake browser", () => {
  it("opens the stream from the constraints, and stops it on close", async () => {
    const track = new FakeTrack();
    const { browser, asked } = fakeBrowser(track);
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open({ deviceId: "usb" })).toBe("gotStream");
    expect(asked).toEqual([{ deviceId: "usb" }]);

    await mic.close();
    expect(track.stops).toBe(1);
  });

  it("opens the stream from the browser's defaults when the device cannot meet the constraints", async () => {
    const { browser, asked } = fakeBrowser("OverconstrainedError", new FakeTrack());
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open({ deviceId: "gone" })).toBe("gotFallbackStream");
    expect(asked).toEqual([{ deviceId: "gone" }, true]);
  });

  it("fails with the name of the browser's refusal", async () => {
    const { browser } = fakeBrowser("NotAllowedError");
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open(true)).toBe("refused");
    expect(mic.microphone.error).toBe("NotAllowedError");
  });
});
```

## Transitions and Time

A player whose driver activates by fetching a manifest, a declared transition; its handlers are a function of the world, so a test passes either the real ones on a fake world or none, for the dummies:

```typescript
// player.ts
import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowConfig,
  type InstanceOf,
  lock,
  ok,
  type Result,
  ResultKind,
  rejected,
  type StateManager,
  StateResult,
} from "@state-flow/core";

export type Manifest = { url: string; tracks: string[] };

/** Everything outside StateFlow the player calls. */
export interface World {
  fetchManifest(url: string, init: { signal: AbortSignal }): Promise<Manifest | null>;
  attach(manifest: Manifest): void;
  detach(): void;
}

export const playerSignals = {
  play: defineSignal<{ url: string }>("play"),
  stop: defineSignal("stop"),
};

type DriverProps = { url: string; manifest: Manifest | null; reason: string | null };

export const driverState = defineState<DriverProps>()
  .name("driver")
  .signals(playerSignals)
  .variant("idle", { initial: true })
  .variant("activating", { transitional: true })
  .variant("active", { async: true })
  .variant("failed")
  .build();

const idle = (d: DriverProps) => driverState.idle({ ...d, url: "", manifest: null, reason: null });

// activating commits at once; active's transition handler is the work; a refusal or the timeout commits failed.
const play = (d: DriverProps, { url }: { url: string }) =>
  StateResult.transition(
    driverState.active({ ...d, url, manifest: null, reason: null }),
    driverState.activating({ ...d, url, reason: null }),
    driverState.failed({ ...d, url, manifest: null }),
    { timeoutMs: 5000 },
  );

defineFlow(driverState.idle, { signals: { play } });
defineFlow(driverState.activating, { signals: { stop: idle } }); // the abort row
export const driverActive = defineFlow(driverState.active, {
  signals: { stop: idle },
  handlers: {
    fetchManifest: {
      on: "transition",
      args: (d) => ({ url: d.url }),
      outcomes: {
        loaded: ok<{ manifest: Manifest }>().row((d, { manifest }) => ({ ...d, manifest })),
        noManifest: rejected(),
      },
    },
    // The end step's enter handlers run after the work's outcome folded, so the manifest is in props.
    attach: { on: "enter", args: (d) => ({ manifest: d.manifest }), outcomes: { attached: ok() } },
    detach: { on: "exit", args: () => ({}), outcomes: { detached: ok() } },
  },
});
defineFlow(driverState.failed, {
  signals: { play, stop: idle },
  failure: (d, { reason }) => ({ ...d, reason: reason ?? null }),
});

/** The player's handlers on `world`: `new Player(worldHandlers(world))`. */
export function worldHandlers(world: World) {
  return (sm: StateManager): void => {
    sm.implement(driverActive.fetchManifest, async ({ url }, { answer, signal }) => {
      const manifest = await world.fetchManifest(url, { signal });
      signal.throwIfAborted();
      return manifest === null ? answer.noManifest() : answer.loaded({ manifest });
    });
    sm.implement(driverActive.attach, ({ manifest }, { answer }) => {
      if (manifest !== null) {
        world.attach(manifest);
      }
      return answer.attached();
    });
    sm.implement(driverActive.detach, (_args, { answer }) => {
      world.detach();
      return answer.detached();
    });
  };
}

export class Player {
  /** applyFlow puts each new instance of the driver here. */
  driver: InstanceOf<typeof driverState> = driverState.idle({ url: "", manifest: null, reason: null });

  /** `config`: the flow's, such as a test's clock as its `timers`. */
  constructor(handlers: (sm: StateManager) => void, config?: FlowConfig) {
    applyFlow(this, [driverState], handlers, config);
  }

  /** Resolves once active committed; rejects once failed or idle committed when the world refuses, the timeout
   * passes, or a stop aborts the play. */
  async play(url: string): Promise<Result> {
    await using send = await lock(this);
    return send(playerSignals.play({ url })).expect(ResultKind.OK).done();
  }

  /** Aborts a play still waiting for its manifest, or stops as any signal does. The abort skips the lock, which the
   * pending play holds; a stop of an idle driver is ignored, so it rejects. */
  async stop(): Promise<Result> {
    return dispatch(this, playerSignals.stop(), { abort: true }).expect(ResultKind.OK).done();
  }
}
```

Every timer of a flow goes through the `timers` of its config: a declared transition's timeout, a background handler's `timedOut`, an accepted abort's wait for the work, the deliveries of events and subscribers, and `settled`'s wait for them. The tools' `TestClock` moves only when the test moves it: `advance(ms)` runs each timer that falls due, earliest first, and `idle()` runs what is due now and fires no timeout. On it, `settled()` resolves only while the clock is driven, so a test waits with `idle()`.

```typescript
import { describe, expect, it } from "vitest";
import { isIn, ResultKind } from "@state-flow/core";
import { dummies, TestClock } from "@state-flow/tools";
import { driverActive, Player } from "./player";

const { fetchManifest, attach } = driverActive;
const manifest = { url: "https://example.com/a", tracks: ["video"] };

describe("the player's logic, on its dummies", () => {
  it("play reaches active, and attaches the manifest the world gave", async () => {
    const player = new Player(() => {});
    using world = dummies(player);
    world.answer(fetchManifest, (_args, answer) => answer.loaded({ manifest }));

    expect((await player.play(manifest.url)).kind).toBe(ResultKind.OK);
    expect(isIn(player.driver, "active")).toBe(true);
    expect(world.calls(attach)).toEqual([{ manifest }]);
  });

  it("a refusal of the work rejects play, once failed committed with the reason", async () => {
    const player = new Player(() => {});
    using world = dummies(player);
    world.answer(fetchManifest, (_args, answer) => answer.noManifest());

    await expect(player.play("https://example.com/missing")).rejects.toThrow("noManifest");
    expect(isIn(player.driver, "failed")).toBe(true);
    expect(player.driver.reason).toBe("noManifest");
  });

  it("play times out when the test moves the clock to its timeout, and not before", async () => {
    const clock = new TestClock();
    const player = new Player(() => {}, { timers: clock });
    using world = dummies(player); // fetchManifest's call stays open
    const timeout =
      "driver did not reach driver.active within 5000 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.";

    const failed = expect(player.play("https://example.com/slow")).rejects.toThrow(timeout);
    await clock.idle(); // play holds the lock; its transition is pending
    expect(world.pending(fetchManifest)).toHaveLength(1);

    await clock.advance(4999);
    expect(isIn(player.driver, "activating")).toBe(true);

    await clock.advance(1);
    await failed;
    expect(isIn(player.driver, "failed")).toBe(true);
    expect(player.driver.reason).toBe(timeout);
  });

  it("stop during play aborts it, and the world's late answer is dropped", async () => {
    const clock = new TestClock();
    const player = new Player(() => {}, { timers: clock });
    using world = dummies(player);

    const aborted = expect(player.play("https://example.com/slow")).rejects.toThrow("aborted by stop");
    await clock.idle();
    const stopping = player.stop();
    // The engine waits for the work to settle before it commits the abort's step.
    const [call] = world.pending(fetchManifest);
    call.resolve((answer) => answer.loaded({ manifest }));

    expect((await stopping).kind).toBe(ResultKind.OK);
    await aborted;
    expect(isIn(player.driver, "idle")).toBe(true);
    expect(world.calls(attach)).toEqual([]);
  });
});
```

The same player's handlers, on a fake world:

```typescript
import { expect, it, vi } from "vitest";
import { type Manifest, Player, type World, worldHandlers } from "./player";

it("the handlers fetch the manifest of the url and attach what the world gave", async () => {
  const manifest: Manifest = { url: "https://example.com/a", tracks: ["video"] };
  const world: World = { fetchManifest: vi.fn(async () => manifest), attach: vi.fn(), detach: vi.fn() };
  const player = new Player(worldHandlers(world));

  await player.play(manifest.url);

  expect(world.fetchManifest).toHaveBeenCalledWith(manifest.url, { signal: expect.any(AbortSignal) });
  expect(world.attach).toHaveBeenCalledWith(manifest);
});
```

While a transition is pending, the lock holder's other sends queue behind it and are reduced in order after it ends; `sync(target)` resolves once no transition is pending, and a lock's release waits for that too.

## Events

A state's events are decided when the lock is released, at a declared transition's temp step and end, or at once after a commit made with no lock held, and delivered on later turns of the flow's timers. `settled(target)` resolves once every delivery set so far has run, the deliveries their commits set in turn included, and once the locks they asked for have been served. It takes the lock itself, so a test awaits it after releasing its own lock. `recordEvents` of the tools gives the payloads in the order delivered, as the microphone's logic test above shows; `listen` serves a case that needs its own listener:

```typescript
import { describe, expect, test } from "vitest";
import { applyFlow, defineFlow, defineSignal, defineState, listen, lock, settled } from "@state-flow/core";

const counterSignals = { increment: defineSignal("increment") };

const counterState = defineState<{ count: number }>()
  .name("counter")
  .signals(counterSignals)
  .variant("active", { initial: true })
  .events({
    /** The count is even again; a lock's release tells once, however many commits it made. */
    // before and after are undefined where the node held no instance of the state.
    even: (before, after) =>
      after !== undefined && after.count !== before?.count && after.count % 2 === 0 ? { count: after.count } : undefined,
  })
  .build();

defineFlow(counterState.active, { signals: { increment: (s) => ({ count: s.count + 1 }) } });

/** Sends `times` increments under one lock, and releases it. */
async function increment(target: object, times: number): Promise<void> {
  await using send = await lock(target);
  for (let i = 0; i < times; i += 1) {
    send(counterSignals.increment());
  }
}

describe("events", () => {
  test("an event reaches its listener once settled resolves, once per lock's release", async () => {
    const counter = { counter: { count: 0 } };
    applyFlow(counter, [counterState], () => {});
    const heard: number[] = [];
    using even = listen(counter, counterState.events.even, ({ count }) => heard.push(count));

    await increment(counter, 2);
    expect(heard).toEqual([]); // delivered on a later timer turn
    await settled(counter);
    await increment(counter, 2);
    await settled(counter);

    expect(heard).toEqual([2, 4]);
  });

  test("a listener that sends through the lock is done when settled resolves", async () => {
    const counter = { counter: { count: 0 } };
    applyFlow(counter, [counterState], () => {});
    using onEven = listen(counter, counterState.events.even, async () => {
      await using send = await lock(counter);
      send(counterSignals.increment());
    });

    await increment(counter, 2);
    await settled(counter);

    expect(counter.counter.count).toBe(3);
  });
});
```

## Error Conditions

Every error the engine raises has a stable `code`, and its message ends with that code in brackets and a short fix; a refusal whose text the engine writes names its code on the result (see [Error Types](/docs/api-reference#error-types)). What a refusal or a throw does at each moment is on [Refusals](/docs/refusals).

A row's throw is an Error result. A handler's throw refuses the step, and its log entry names the handler; entries are delivered after the send returns, so the test lets a timer turn pass:

```typescript
import { describe, expect, test } from "vitest";
import { applyFlow, defineFlow, defineSignal, defineState, lock, ok, ResultKind, type StateFlowLogEntry } from "@state-flow/core";

const storeSignals = { corrupt: defineSignal("corrupt"), open: defineSignal("open") };

const storeState = defineState<{ items: string[] }>()
  .name("store")
  .signals(storeSignals)
  .variant("ready", { initial: true })
  .variant("open")
  .build();

defineFlow(storeState.ready, {
  signals: {
    corrupt: () => {
      throw new Error("data corruption detected");
    },
    open: (s) => storeState.open(s),
  },
});
const storeOpen = defineFlow(storeState.open, {
  handlers: { openStore: { on: "enter", args: () => ({}), outcomes: { opened: ok() } } },
});

const nextTimerTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("errors", () => {
  test("a row that throws gives an Error result, and expect() throws with its message", async () => {
    const app = { store: { items: [] as string[] } };
    // Never entered here, but the engine refuses the first send while a declared handler is unset.
    applyFlow(app, [storeState], (sm) => sm.implement(storeOpen.openStore, (_args, { answer }) => answer.opened()));

    await using send = await lock(app);
    const result = send(storeSignals.corrupt());

    expect(result.kind).toBe(ResultKind.Error);
    expect(() => result.expect(ResultKind.OK)).toThrow("data corruption detected");
  });

  test("a handler that throws refuses the step, and its entry names it", async () => {
    const entries: StateFlowLogEntry[] = [];
    const app = { store: { items: [] as string[] } };
    applyFlow(
      app,
      [storeState],
      (sm) =>
        sm.implement(storeOpen.openStore, () => {
          throw new Error("disk full");
        }),
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    await using send = await lock(app);
    const result = send(storeSignals.open());

    expect(result.kind).toBe(ResultKind.Error);
    expect(String(app.store)).toBe("store.ready(items=[])"); // nothing committed

    await nextTimerTurn();
    expect(entries.at(-1)?.handlerResults).toContainEqual({
      type: "enter",
      handlerName: "store.open.openStore",
      stateName: "store",
      result: "Error: disk full",
    });
  });
});
```

## Starting in the Middle

A test that begins in the middle of a session starts the flow from given states with `start` in `applyFlow`'s config, in place of sending the messages that lead there. Nothing runs for it, not even an enter or a background handler, so the instance may be in an asynchronous variant whose work was never done. A box the state would hold from the world is a `standInBox`:

```typescript
const resumed = { driver: { url: "", manifest: null, reason: null } };
applyFlow(resumed, [driverState], () => {}, {
  start: { driver: driverState.active({ url: fakeManifest.url, manifest: fakeManifest, reason: null }) },
});

String(stateVar(resumed.driver)); // "driver.active"
```

The start writes no log entry, and events compare the first delivery point with it. A variant marked transitional is refused, since no transition is pending. Nothing else is checked: a name that matches no state is ignored, and an instance of another definition is taken as it is.

## The Tools

`@state-flow/core` lists the definitions as plain data (see [listStates, listHandlers and declaredTree](/docs/api-reference#list-states-list-handlers-and-declared-tree)):

- **`listStates(states)`**: each variant with its handlers, their moments and outcomes, and whether each outcome carries a row (`row`); a variant that takes outcomes of other states (see [Outcomes of other states](/docs/api-reference#outcomes-of-other-states)) also lists them under `takes`, by the handler's id.
- **`listHandlers(target)`**: each handler of an applied target with what runs for it (`set`): `"implementation"`, `"stand-in"` or `null`.

`@state-flow/tools` reads and runs a product without its real handlers. See [Tools](/docs/api-reference#tools) for each signature.

- **`handlersOff()`**: until the scope ends, every target sent to stands in for its declared handlers, each answering `noOutcome`, so a whole run touches no world. A target that has dummies keeps them, and dummies made after a target's first send in the scope replace its stand-in.
- **`dryRun(target, signal, build)`**: what a message would do to a target now, without touching it, on a copy `build` makes from the config it is given: the first step's result, whether that step is a declared transition's temp step, the nodes it would commit, the declared handlers it would call, each with its moment as `kind`, and under `events` the declared events it would decide.
- **`walk(subject, options)`**: drives a product through every action, every fact a current variant has a row for, every outcome a transition handler declares, a timedOut by the clock, the silence to its transition's deadline, and every outcome of a background handler that has a row, on its declaration or under a `takes` that names the handler, its threw by failing its call, breadth first and then at random, checking after each step that it settles, that only refusals are thrown, that no engine Error occurs, that a repeated or stale fact changes nothing and that the subject's invariants hold; it names the shortest path to a failure. It holds those handlers' calls on dummies too: what the build scripts answers by its script, and what it leaves unscripted the walk answers by its moves, each named `<handler id>:<outcome> at <node path>`. Each fact and outcome it moves by needs a sample in the subject, given by name, a transition handler's and a scripted handler's included. An outcome has one sample per name: the walk gives it to each outcome of that name that carries data (a rejected one, or an ok one whose declaration carries a row) and answers the others with none, so handlers that declare one name with different data share the sample, which must fit each of them.
- **`checkPurity(run)`**: runs a scenario twice and names the first step whose rows answered differently.
- **`checkAbort(world, run)`**: checks that the transition handlers a scenario reaches stop using the world once their signal aborts.
- **`startCoverage(states)`** and **`coverageGate(report, level)`**: what the tests reach of the variants, rows, ends of transitions, refusals of handlers and phases of collections.
- **`flowReport(states)`**: the model as sorted lines for a checked-in file, so a change of the model shows as its own lines; a row of an outcome is named `<handler id>:<outcome>`, on its declaration or under `takes`, since two handlers may declare outcomes of one name.
- **`recordSessions()`** and **`replay(record, definitions, build)`**: record a session of every flow of the page, and run it again on new objects, answering each declared handler from the record; the replay lists every difference. A background handler started by a send made inside `build` is not answered from the record. A record holds no key function: when it holds a keyed set, the replay first builds an object with no start to read the key functions of its keyed sets, so that object must hold a keyed set of each such definition in its initial states, or the replay throws naming the definition.

```typescript
import { dryRun } from "@state-flow/tools";

const idlePlayer = new Player(() => {});
const planned = await dryRun(idlePlayer, playerSignals.play({ url: fakeManifest.url }), (config) => new Player(() => {}, config));
planned.transition; // "temp": the step is the transition's temp step
planned.handlers; // [{ variant: "driver.active", kind: "transition", name: "fetchManifest" }]
String(stateVar(idlePlayer.driver)); // "driver.idle"
```

Two tools read the source, through the TypeScript program a `tsconfig` names:

- **`checkOutcomes(definitions, { tsconfig })`** lists every outcome the handlers of the definitions and of those they hold declare, except a `timedOut` and a `threw`, that nothing answers. It walks each implementation an `implement` call registers and every function of the program's own sources the walked code calls or names, wherever it is declared, and lists beside a missing outcome the calls it could not follow. A call through an alias is read through; one through a `let`, a parameter or a destructured name, which may hold another value, is listed as not followed. A function or a name written in what a local binding holds (an object literal's method, a class's, a function under a cast) counts only once the code names the binding; a member the sources declare, `rules.accept`, is reached by its own name, and a name in a type is no use. A declared handler that no `implement` call registers has each of its outcomes listed with `registered` empty, so the check answers for the whole product while its logic runs on dummies. Its limits: an `implement` call inside a generic helper is a finding of its own, of kind `unread`, never a pass; an answer factory is told by the type `Answers` of the engine's folder, so a type of the program's own by that name is none; it throws while the program does not compile.
- **`drawStates(definitions, { tsconfig })`** draws a Mermaid state diagram from the source alone: each definition with its variants, an arrow per move a row's code makes, a row's transition through its temporary variant to its next and its failed end, and notes with the declared handlers, outcomes, events and nested states; an outcome's row, on its declaration or under `takes`, draws one arrow per handler, labelled with the outcome's name; a row that can only ignore or refuse draws no arrow, and the arrows from a variant to itself, such as each row that leaves it in place, are one arrow that lists them, since Mermaid draws only one transition from a state to itself. A row it cannot read is listed after the diagram. A row's code is read as `checkOutcomes` reads an implementation: a function is drawn in the role of the call that reaches it, or of the code that names it when the row only names it, wherever it is declared, and one nothing refers to draws nothing. Its limits: a helper called in two roles in one row is drawn in its first; a nested node whose parent's row declares its transition shows its entries and not the way from its temporary variant to its end.

```typescript
import { checkOutcomes, drawStates } from "@state-flow/tools";
import { microphoneState } from "./microphone.state";

/** The checks a project runs over its own sources, with its own tsconfig. */
function checkSources(tsconfig: string) {
  return { missing: checkOutcomes([microphoneState], { tsconfig }), diagram: drawStates([microphoneState], { tsconfig }) };
}
```

The microphone's diagram, drawn so (`packages/core/examples/microphone/microphone.mmd`):

```mermaid
stateDiagram-v2
  state microphone {
    state "off" as microphone.off
    state "live" as microphone.live
    state "failed" as microphone.failed
    [*] --> microphone.off
    microphone.off --> microphone.live: open
    microphone.off --> microphone.off: setEnabled
    microphone.live --> microphone.off: close
    microphone.live --> microphone.live: setEnabled, resetEcho, gotStream, gotFallbackStream
    microphone.live --> microphone.failed: streamEnded
    microphone.live --> microphone.off: nothingAsked
    microphone.live --> microphone.failed: refused
    microphone.failed --> microphone.live: open
    microphone.failed --> microphone.failed: setEnabled
    note right of microphone.live
      openStream on background: gotStream ok, gotFallbackStream ok, nothingAsked ignored, refused rejected
      applyEnabled on update: applied ok, noStream ignored, ended ignored
      resetCanceller on call: reset ok, noCanceller rejected
    end note
  }
  note right of microphone
    events: opened, failed
  end note
```

## Practices

1. Write the state file first, and test its logic on dummies before any real handler exists.
2. Script only the answers a case is about; an unscripted transition or background call is the world not answering yet.
3. Test the real handlers on a fake world, one case per outcome each declares, and run `checkOutcomes` over the sources.
4. Assert refusals as well as successes: the kind, the message, the outcome records, and that nothing else committed.
5. Await `settled(target)`, after releasing the lock, before asserting on events or subscribers.
6. Control time through the flow's `timers`, a `TestClock`, never by waiting on the wall clock.
