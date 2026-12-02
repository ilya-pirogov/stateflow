---
title: Media Player Example
description: Complete implementation of a media player using StateFlow
---

A media player built on StateFlow: four states share one set of signals and facts, loading and starting playback are declared transitions, the element's answers reach props through their outcomes' rows, a failure's reason arrives through the `failure` row, and the player's state declares the events the application hears. Every call to the element sits in a handler its variant's flow declares, so the whole player is tested on dummies before its element handlers exist. {% .lead %}

## Signals and Facts

Every state lists the messages it takes, so they come first: the signals the application sends, and the facts the element reports.

```typescript
type Range = { start: number; end: number };

const mediaSignals = {
  load: defineSignal<{ url: string }>("load"),
  play: defineSignal("play"),
  pause: defineSignal("pause"),
  stop: defineSignal("stop"),
  retry: defineSignal("retry"),
  seek: defineSignal<{ position: number; preview?: boolean }>("seek"),
  setPlaybackRate: defineSignal<{ rate: number }>("setPlaybackRate"),
  setVolume: defineSignal<{ level: number }>("setVolume"),
  mute: defineSignal("mute"),
  unmute: defineSignal("unmute"),
  toggleMute: defineSignal("toggleMute"),
  showControls: defineSignal("showControls"),
  hideControls: defineSignal("hideControls"),
  startSeeking: defineSignal("startSeeking"),
  endSeeking: defineSignal("endSeeking"),
};

const mediaFacts = {
  timeUpdate: defineFact<{ position: number }>("timeUpdate"),
  bufferUpdate: defineFact<{ ranges: Range[]; health: number }>("bufferUpdate"),
  mediaError: defineFact<{ message: string }>("mediaError"),
};
```

## State Architecture

### Playback

Playback runs from loading to the end. Two variants are transitional: `loading` and `starting` hold the player only while a declared transition's work runs. Two are asynchronous: `ready` and `playing` are entered only at the end of a declared transition, once the element did its work. The handlers that touch the element are declared with each variant's rows (see [State Flows](#state-flows)).

```typescript
// The variants in which the player has media. starting is one: play's temp step is a delivery point, so the
// application sees starting between ready and playing.
const withMedia = ["ready", "starting", "playing", "paused"] as const;

const playbackState = defineState<{
  position: number; // seconds
  duration: number; // seconds
  playbackRate: number;
  stalled: boolean; // playing, but the buffer is starving
  mediaUrl: string | null;
  lastError: string | null; // why the last load, play or playback failed
  ticker: DisposableBox<Ticker> | null;
}>()
  .name("playback")
  .signals(mediaSignals)
  .facts(mediaFacts)
  .variant("idle", { initial: true })
  .variant("loading", { transitional: true })
  .variant("ready", { async: true })
  .variant("starting", { transitional: true })
  .variant("playing", { async: true })
  .variant("paused")
  .variant("ended")
  .variant("error")
  .stringRepr((s) => {
    const base = `${s.position.toFixed(1)}/${s.duration.toFixed(1)}s`;
    if (s.lastError !== null) {
      return `${base} - ${s.lastError}`;
    }
    return s.playbackRate === 1 ? base : `${base} @${s.playbackRate}x`;
  })
  // An event is decided at each delivery point (a lock's release, a commit made with no lock held, a transition's temp
  // step and its end) from the states before and after it, so each is written on what holds at a point, never on a
  // variant entered and left between two of them.
  .events({
    /** The player has media where it had none; `duration` is in seconds. */
    loaded: (before, after) =>
      isIn(after, ...withMedia) && !isIn(before, ...withMedia) ? { duration: after.duration } : undefined,
    /** The playback reached the end. */
    ended: (before, after) => (isIn(after, "ended") && !isIn(before, "ended") ? {} : undefined),
    /** The load or the playback failed; `reason` says why. A refused play is no failure: it pauses, `lastError` set. */
    failed: (before, after) =>
      isIn(after, "error") && !isIn(before, "error") ? { reason: after.lastError } : undefined,
  })
  .build();
```

### Volume, Buffer and Controls

```typescript
const volumeState = defineState<{ level: number; muted: boolean; previousLevel: number }>()
  .name("volume")
  .signals(mediaSignals)
  .variant("audible", { initial: true })
  .variant("muted")
  .stringRepr((s) => (s.muted ? "muted" : `${Math.round(s.level * 100)}%`))
  .build();

const bufferState = defineState<{ bufferedRanges: Range[]; isBuffering: boolean; bufferHealth: number }>()
  .name("buffer")
  .facts(mediaFacts)
  .variant("empty", { initial: true })
  .variant("buffering")
  .variant("sufficient")
  .variant("starving")
  .stringRepr((s) => `health ${s.bufferHealth.toFixed(2)}`)
  .build();

const uiState = defineState<{ seekPreview: number | null }>()
  .name("ui")
  .signals(mediaSignals)
  .variant("hidden", { initial: true })
  .variant("visible")
  .variant("seeking")
  .stringRepr((s) => (s.seekPreview === null ? "" : `preview at ${s.seekPreview}s`))
  .build();
```

## State Flows

### Playback

Loading and starting wait for the element, so they are declared transitions into asynchronous variants: the row names next, temp and failed, the engine commits temp at once, and the transition handler of the variant entered does the work (see [The Handlers](#the-handlers)). The work answers an outcome; where the player goes in either case is the row's decision.

Each variant's flow declares the handlers that touch the element: `ready`'s `loadMedia` answers the duration the element reports, and its `startTicker` the ticker that reports progress while media is attached; each outcome's row folds its data into props. The reason of a refusal reaches `lastError` through the `failure` rows of `error` and `paused`, the two failed states.

```typescript
type PlaybackProps = Infer<typeof playbackState>;

// loading commits at once; ready commits, the duration folded in, when the load's work answers metadata; error
// commits, with the reason, when the work fails or times out.
const loadTransition = (s: PlaybackProps) =>
  StateResult.transition(playbackState.ready(s), playbackState.loading(s), playbackState.error(s), { timeoutMs: 30_000 });

// starting commits at once; playing follows when the element plays, and paused, with the reason, when it refuses.
const playTransition = (s: PlaybackProps) =>
  StateResult.transition(
    playbackState.playing({ ...s, stalled: false, lastError: null }),
    playbackState.starting(s),
    playbackState.paused(s),
    { timeoutMs: 5_000 },
  );

// The failure row of paused and error. FailureData is what led to the failed step: its kind, reason and data.
const recordFailure = (s: PlaybackProps, { reason }: FailureData) => ({ ...s, lastError: reason ?? null });

/** A buffer with less than a tenth of its target ahead is starving: the playback and the buffer both read it. */
const isStarving = (health: number) => health < 0.1;

// idle drops the ticker, which the engine then disposes.
const stop = () =>
  playbackState.idle({ position: 0, duration: 0, playbackRate: 1, stalled: false, mediaUrl: null, lastError: null, ticker: null });

// A preview moves the controls' preview (see the ui flows), not the playback.
const seek = (s: PlaybackProps, { position, preview }: { position: number; preview?: boolean }) => {
  if (preview === true) {
    return StateResult.ignored("a preview does not move the playback");
  }
  if (position < 0 || position > s.duration) {
    return StateResult.rejected(`invalid seek position: ${position}`);
  }
  return { ...s, position };
};

const playbackIdle = defineFlow(playbackState.idle, {
  signals: {
    load: (s, { url }) => loadTransition({ ...s, mediaUrl: url, position: 0, duration: 0, lastError: null }),
    play: () => StateResult.rejected("no media loaded"),
    seek: () => StateResult.rejected("no media loaded"),
  },
  handlers: {
    // idle is the initial variant: its enter handler does not run for the initial instance, which no step entered.
    detach: { on: "enter", args: () => ({}), outcomes: { detached: ok("the element holds no media") } },
  },
});

// A transitional variant's rows are abort rows: dispatch(player, stop(), { abort: true }) cancels a load.
const playbackLoading = defineFlow(playbackState.loading, {
  signals: { stop },
  handlers: {
    // A temp's commit handler runs before its work, and its exit handler on every end that leaves it.
    showSpinner: { on: "commit", args: () => ({}), outcomes: { spinning: ok() } },
    hideSpinner: { on: "exit", args: () => ({}), outcomes: { spinnerHidden: ok() } },
  },
});

const playbackReady = defineFlow(playbackState.ready, {
  signals: { play: (s) => playTransition(s), stop, seek },
  handlers: {
    loadMedia: {
      on: "transition",
      args: (s) => ({ url: s.mediaUrl }),
      outcomes: {
        metadata: ok<{ duration: number }>("the element read the media's metadata").row((s, { duration }) => ({
          ...s,
          duration,
        })),
      },
    },
    startTicker: {
      on: "enter",
      args: () => ({}),
      outcomes: {
        tracking: ok<{ ticker: DisposableBox<Ticker> }>("the ticker reports progress").row((s, { ticker }) => ({
          ...s,
          ticker,
        })),
      },
    },
  },
});

// A pause while the element starts aborts the play: dispatch(player, pause(), { abort: true }).
defineFlow(playbackState.starting, { signals: { pause: (s) => playbackState.paused(s) } });

const playbackPlaying = defineFlow(playbackState.playing, {
  signals: {
    pause: (s) => playbackState.paused({ ...s, stalled: false }),
    stop,
    seek,
    setPlaybackRate: (s, { rate }) =>
      rate < 0.25 || rate > 4 ? StateResult.rejected("the rate must be between 0.25 and 4") : { ...s, playbackRate: rate },
  },
  facts: {
    timeUpdate: (s, { position }) =>
      s.duration > 0 && position >= s.duration - 0.1
        ? playbackState.ended({ ...s, position, stalled: false, ticker: null })
        : { ...s, position },
    // The playback follows the buffer: the same fact reaches both states, which read it the same way.
    bufferUpdate: (s, { health }) =>
      isStarving(health) === s.stalled ? StateResult.ignored("stall unchanged") : { ...s, stalled: isStarving(health) },
    mediaError: (s, { message }) => playbackState.error({ ...s, stalled: false, ticker: null, lastError: message }),
  },
  handlers: {
    startPlayback: {
      on: "transition",
      args: (s) => ({ playbackRate: s.playbackRate }),
      outcomes: { started: ok("the element plays"), blocked: rejected("the browser refused to play") },
    },
    // Each runs only when its own arguments changed.
    syncElement: {
      on: "update",
      args: (s) => ({ position: s.position, playbackRate: s.playbackRate }),
      outcomes: { synced: ok() },
    },
    showStall: { on: "update", args: (s) => ({ stalled: s.stalled }), outcomes: { stallShown: ok() } },
  },
});

const playbackPaused = defineFlow(playbackState.paused, {
  signals: { play: (s) => playTransition(s), stop, seek },
  handlers: { pauseElement: { on: "enter", args: () => ({}), outcomes: { halted: ok() } } },
  failure: recordFailure,
});

const playbackError = defineFlow(playbackState.error, {
  signals: {
    retry: (s) => (s.mediaUrl === null ? StateResult.rejected("no media to retry") : loadTransition({ ...s, lastError: null })),
    load: (s, { url }) => loadTransition({ ...s, mediaUrl: url, lastError: null }),
  },
  handlers: { dropSource: { on: "enter", args: () => ({}), outcomes: { cleared: ok() } } },
  failure: recordFailure,
});

defineFlow(playbackState.ended, { signals: { stop } });
```

### Buffer

The buffer's variant follows its health, and playback follows the buffer. One fact, `bufferUpdate`, reaches both states, and every row reads the snapshot from before the message, so neither sees the other's answer. The rule they share is the plain function `isStarving`, defined with the playback's rows, which both call on the fact:

```typescript
type BufferProps = Infer<typeof bufferState>;

const bufferRow = (s: BufferProps, { ranges, health }: { ranges: Range[]; health: number }) => {
  const next = { ...s, bufferedRanges: ranges, bufferHealth: health, isBuffering: health < 1 };
  if (ranges.length === 0) {
    return bufferState.empty(next);
  }
  if (isStarving(health)) {
    return bufferState.starving(next);
  }
  return health < 0.5 ? bufferState.buffering(next) : bufferState.sufficient(next);
};

defineFlow(bufferState.empty, { facts: { bufferUpdate: bufferRow } });
defineFlow(bufferState.buffering, { facts: { bufferUpdate: bufferRow } });
defineFlow(bufferState.sufficient, { facts: { bufferUpdate: bufferRow } });
defineFlow(bufferState.starving, { facts: { bufferUpdate: bufferRow } });
```

### Volume and Controls

```typescript
const checkLevel = (level: number) => (level < 0 || level > 1 ? StateResult.rejected("the volume must be between 0 and 1") : null);

const volumeAudible = defineFlow(volumeState.audible, {
  signals: {
    setVolume: (s, { level }) =>
      checkLevel(level) ?? { ...s, level, previousLevel: s.level > 0 ? s.level : s.previousLevel },
    mute: (s) => volumeState.muted({ ...s, muted: true, previousLevel: s.level }),
    toggleMute: (s) => volumeState.muted({ ...s, muted: true, previousLevel: s.level }),
  },
  handlers: {
    unmuteElement: { on: "enter", args: (s) => ({ level: s.level }), outcomes: { unmuted: ok() } },
    setElementVolume: { on: "update", args: (s) => ({ level: s.level }), outcomes: { leveled: ok() } },
  },
});

const volumeMuted = defineFlow(volumeState.muted, {
  signals: {
    unmute: (s) => volumeState.audible({ ...s, muted: false, level: s.previousLevel }),
    toggleMute: (s) => volumeState.audible({ ...s, muted: false, level: s.previousLevel }),
    // A new volume while muted unmutes.
    setVolume: (s, { level }) => checkLevel(level) ?? volumeState.audible({ ...s, muted: false, level }),
  },
  handlers: { muteElement: { on: "enter", args: () => ({}), outcomes: { silenced: ok() } } },
});

defineFlow(uiState.hidden, { signals: { showControls: (s) => uiState.visible(s) } });
defineFlow(uiState.visible, {
  signals: {
    hideControls: (s) => uiState.hidden(s),
    startSeeking: (s) => uiState.seeking({ ...s, seekPreview: null }),
  },
});
defineFlow(uiState.seeking, {
  signals: {
    // A preview moves the preview; the final seek ends the seeking.
    seek: (s, { position, preview }) =>
      preview === true ? { ...s, seekPreview: position } : uiState.visible({ ...s, seekPreview: null }),
    endSeeking: (s) => uiState.visible({ ...s, seekPreview: null }),
  },
});
```

## The Player

The player is the flow's target: it holds one prop per state, and all of its state lives in StateFlow. The element is the handlers' business, so the player is given them:

```typescript
class MediaPlayer {
  // applyFlow finds each field by its state's name and puts each new instance there.
  playback: InstanceOf<typeof playbackState> = playbackState.idle({
    position: 0,
    duration: 0,
    playbackRate: 1,
    stalled: false,
    mediaUrl: null,
    lastError: null,
    ticker: null,
  });
  volume: InstanceOf<typeof volumeState> = volumeState.audible({ level: 0.7, muted: false, previousLevel: 0.7 });
  buffer: InstanceOf<typeof bufferState> = bufferState.empty({ bufferedRanges: [], isBuffering: false, bufferHealth: 0 });
  ui: InstanceOf<typeof uiState> = uiState.hidden({ seekPreview: null });

  /** `handlers` registers the handlers: `elementHandlers(element)` in the app, none in a logic test. */
  constructor(handlers: (sm: StateManager, player: MediaPlayer) => void) {
    applyFlow(this, [playbackState, bufferState, volumeState, uiState], (sm) => handlers(sm, this), {
      logHandlers: [mediaPlayerLog],
    });
  }
}
```

## The Handlers

Every call to the element is the implementation of a declared handler, registered by the ref its flow returns. A flow that declares handlers is kept in a const named `<state><Variant>` (see [defineFlow](/docs/api-reference#define-flow)):

```typescript
/** The player's handlers on `element`: `new MediaPlayer(elementHandlers(video))`. */
function elementHandlers(element: HTMLVideoElement) {
  return (sm: StateManager, player: MediaPlayer): void => {
    // The load's work: it answers the duration; the element's error, the 30 s timeout or a stop's abort commits
    // another state, and waitForEvent rejects on the signal's abort.
    sm.addHandler(playbackReady.loadMedia, async ({ url }, { answer, signal }) => {
      element.src = url ?? "";
      element.load();
      await waitForEvent(element, "loadedmetadata", signal);
      return answer.metadata({ duration: element.duration });
    });

    // Entering ready starts the ticker. If the step does not commit, the engine disposes it with the outcome; once
    // committed, it is disposed by the step that drops it: stop, the end, an error.
    sm.addHandler(playbackReady.startTicker, (_args, { answer }) =>
      answer.tracking({ ticker: DisposableBox.of(new Ticker(element, player)) }),
    );

    sm.addHandler(playbackLoading.showSpinner, (_args, { answer }) => {
      showLoadingSpinner();
      return answer.spinning();
    });
    sm.addHandler(playbackLoading.hideSpinner, (_args, { answer }) => {
      hideLoadingSpinner();
      return answer.spinnerHidden();
    });

    sm.addHandler(playbackIdle.detach, (_args, { answer }) => {
      element.removeAttribute("src");
      element.load(); // detaches the old media
      return answer.detached();
    });
    sm.addHandler(playbackError.dropSource, (_args, { answer }) => {
      element.removeAttribute("src");
      return answer.cleared();
    });

    // The play's work. play() cannot be cancelled, so the handler pauses the element on every abort: a pause while
    // it is pending, the timeout, a failure. Once playing commits, the signal never aborts.
    sm.addHandler(playbackPlaying.startPlayback, async ({ playbackRate }, { answer, signal }) => {
      signal.addEventListener("abort", () => element.pause(), { once: true });
      try {
        await element.play();
      } catch {
        return answer.blocked();
      }
      signal.throwIfAborted();
      element.playbackRate = playbackRate;
      return answer.started();
    });

    sm.addHandler(playbackPaused.pauseElement, (_args, { answer }) => {
      element.pause();
      return answer.halted();
    });

    sm.addHandler(playbackPlaying.syncElement, ({ position, playbackRate }, { answer }) => {
      if (Math.abs(element.currentTime - position) > 0.5) {
        element.currentTime = position;
      }
      element.playbackRate = playbackRate;
      return answer.synced();
    });
    sm.addHandler(playbackPlaying.showStall, ({ stalled }, { answer }) => {
      setBufferingIndicator(stalled);
      return answer.stallShown();
    });

    sm.addHandler(volumeAudible.unmuteElement, ({ level }, { answer }) => {
      element.volume = level;
      element.muted = false;
      return answer.unmuted();
    });
    sm.addHandler(volumeAudible.setElementVolume, ({ level }, { answer }) => {
      element.volume = level;
      return answer.leveled();
    });
    sm.addHandler(volumeMuted.muteElement, (_args, { answer }) => {
      element.muted = true;
      return answer.silenced();
    });
  };
}
```

## Helper Functions

```typescript
/** Reports the element's position and buffer to the player four times a second, until it is disposed. */
class Ticker implements Disposable {
  readonly #interval: ReturnType<typeof setInterval>;

  constructor(element: HTMLMediaElement, player: MediaPlayer) {
    this.#interval = setInterval(() => void reportProgress(element, player), 250);
  }

  [Symbol.dispose](): void {
    clearInterval(this.#interval);
  }
}

async function reportProgress(element: HTMLMediaElement, player: MediaPlayer): Promise<void> {
  const { buffered, currentTime } = element;
  const ranges: Range[] = [];
  for (let i = 0; i < buffered.length; i += 1) {
    ranges.push({ start: buffered.start(i), end: buffered.end(i) });
  }
  const current = ranges.find((r) => currentTime >= r.start && currentTime <= r.end);
  const health = Math.min((current === undefined ? 0 : current.end - currentTime) / 10, 1); // 10 s ahead is full health

  // The lock queues these facts behind a pending transition; muted, they write no log entry.
  await using send = await lock(player);
  await send(mediaFacts.timeUpdate({ position: currentTime }), { mute: true }).done();
  await send(mediaFacts.bufferUpdate({ ranges, health }), { mute: true }).done();
}

/** Resolves on `event`; rejects on the element's error event, or when `signal` aborts. */
function waitForEvent(element: HTMLMediaElement, event: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      element.removeEventListener(event, onEvent);
      element.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(element.error ?? new Error("media error"));
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    element.addEventListener(event, onEvent);
    element.addEventListener("error", onError);
    signal.addEventListener("abort", onAbort);
  });
}

/** Logs each entry, with the handler results that did not succeed. */
const mediaPlayerLog: StateFlowLogHandler = (entry) => {
  const failures = entry.handlerResults.filter((h) => !/^(OK|Ignored)\b/.test(h.result));
  console.log(entry.message, ...(failures.length > 0 ? [failures] : []));
};
```

## Usage Examples

```typescript
const video = document.querySelector("video") as HTMLVideoElement;
const player = new MediaPlayer(elementHandlers(video));

using onLoaded = listen(player, playbackState.events.loaded, ({ duration }) => console.log(`loaded, ${duration}s`));
using onFailed = listen(player, playbackState.events.failed, ({ reason }) => console.error("playback failed:", reason));

// Load, then play, under one lock: the second send queues behind the first one's transition.
async function loadAndPlay(url: string): Promise<void> {
  await using send = await lock(player);
  await send(mediaSignals.load({ url })).expect(ResultKind.OK).done();
  await send(mediaSignals.play()).expect(ResultKind.OK).done();
}

// A pause while the element starts aborts the play: the abort skips the lock that the pending play holds.
function handlePauseClick(): void {
  dispatch(player, mediaSignals.pause(), { abort: true });
}

async function handleSeekDrag(position: number): Promise<void> {
  await using send = await lock(player);
  send(mediaSignals.seek({ position, preview: true }));
}

async function handleSeekEnd(position: number): Promise<void> {
  await using send = await lock(player);
  send(mediaSignals.seek({ position })).expect(ResultKind.OK);
}

async function handleVolumeKeys(event: KeyboardEvent): Promise<void> {
  await using send = await lock(player);
  const level = player.volume.level;
  if (event.key === "ArrowUp") {
    send(mediaSignals.setVolume({ level: Math.min(level + 0.1, 1) }));
  } else if (event.key === "ArrowDown") {
    send(mediaSignals.setVolume({ level: Math.max(level - 0.1, 0) }));
  } else if (event.key === "m") {
    send(mediaSignals.toggleMute());
  }
}

// Retry a network failure after 3 seconds.
using recovery = listen(player, playbackState.events.failed, async ({ reason }) => {
  if (reason?.includes("network")) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await using send = await lock(player);
    await send(mediaSignals.retry()).done();
  }
});

// Tear down: no exit handler runs, so the element is detached here; disposeFlow disposes the ticker.
async function closePlayer(): Promise<void> {
  disposeFlow(player);
  video.removeAttribute("src");
  await settled(player); // the events of the last commits have been delivered
}
```

## Testing the Media Player

The player's logic is tested before its element handlers exist: the tools' dummies stand in for every declared handler, and each test scripts only the answers it is about. Unscripted, a handler inside a step does nothing, and a transition handler waits until the test answers its call:

```typescript
import { dummies, recordEvents } from "@state-flow/tools";

describe("media player, on its dummies", () => {
  const { loadMedia } = playbackReady;
  const { startPlayback } = playbackPlaying;

  it("loads with the duration the element reports, then plays and pauses", async () => {
    const player = new MediaPlayer(() => {});
    using world = dummies(player);
    world.answer(loadMedia, (_args, answer) => answer.metadata({ duration: 120 }));
    world.answer(startPlayback, (_args, answer) => answer.started());
    await using send = await lock(player);

    // load declares a transition: loading commits at once.
    const loading = send(mediaSignals.load({ url: "test.mp4" }));
    expect(loading.kind).toBe(ResultKind.InTransition);
    expect(isIn(player.playback, "loading")).toBe(true);

    expect((await loading.done()).kind).toBe(ResultKind.OK);
    expect(isIn(player.playback, "ready")).toBe(true);
    expect(player.playback.duration).toBe(120);
    expect(world.calls(loadMedia)).toEqual([{ url: "test.mp4" }]);

    expect((await send(mediaSignals.play()).done()).kind).toBe(ResultKind.OK);
    expect(isIn(player.playback, "playing")).toBe(true);

    expect(send(mediaSignals.pause()).kind).toBe(ResultKind.OK);
    expect(isIn(player.playback, "paused")).toBe(true);
  });

  it("a refused play lands in paused, with the reason", async () => {
    const player = new MediaPlayer(() => {});
    using world = dummies(player);
    world.answer(loadMedia, (_args, answer) => answer.metadata({ duration: 120 }));
    world.answer(startPlayback, (_args, answer) => answer.blocked());
    await using send = await lock(player);
    await send(mediaSignals.load({ url: "test.mp4" })).done();

    const playing = await send(mediaSignals.play()).done();

    expect(playing.kind).toBe(ResultKind.Rejected);
    expect(isIn(player.playback, "paused")).toBe(true);
    expect(player.playback.lastError).toBe("the browser refused to play");
  });

  it("tells the application once playback reaches the end", async () => {
    const player = new MediaPlayer(() => {});
    using world = dummies(player);
    world.answer(loadMedia, (_args, answer) => answer.metadata({ duration: 120 }));
    world.answer(startPlayback, (_args, answer) => answer.started());
    const heard = recordEvents(player, playbackState.events.ended);

    {
      await using send = await lock(player);
      await send(mediaSignals.load({ url: "test.mp4" })).done();
      await send(mediaSignals.play()).done();
      send(mediaFacts.timeUpdate({ position: 120 }));
    }
    await settled(player);

    expect(isIn(player.playback, "ended")).toBe(true);
    expect(heard).toEqual([["playback.ended", {}]]);
  });

  it("tells the application once per load that the media loaded, whether play is sent under the load's lock or its own", async () => {
    const player = new MediaPlayer(() => {});
    using world = dummies(player);
    world.answer(loadMedia, (_args, answer) => answer.metadata({ duration: 120 }));
    world.answer(startPlayback, (_args, answer) => answer.started());
    const heard = recordEvents(player, playbackState.events.loaded);

    {
      await using send = await lock(player);
      await send(mediaSignals.load({ url: "a.mp4" })).done();
      await send(mediaSignals.play()).done();
    }
    await settled(player);
    expect(heard).toEqual([["playback.loaded", { duration: 120 }]]);

    // Stop, which leaves the media, then load and play, each under a lock of its own, released at the end of its turn.
    for (const signal of [mediaSignals.stop(), mediaSignals.load({ url: "b.mp4" }), mediaSignals.play()]) {
      await using send = await lock(player);
      await send(signal).done();
    }
    await settled(player);
    expect(heard).toEqual([
      ["playback.loaded", { duration: 120 }],
      ["playback.loaded", { duration: 120 }],
    ]);
  });

  it("refuses a volume out of range, and changes nothing", async () => {
    const player = new MediaPlayer(() => {});
    // Unscripted, the dummies only stand in: the engine refuses a send while a declared handler is unset.
    using world = dummies(player);
    await using send = await lock(player);

    expect(send(mediaSignals.setVolume({ level: 0.5 })).kind).toBe(ResultKind.OK);
    expect(send(mediaSignals.setVolume({ level: 1.5 })).kind).toBe(ResultKind.Rejected);
    expect(player.volume.level).toBe(0.5);
  });

  it("a preview seek moves the preview, and the final seek the playback", async () => {
    const player = new MediaPlayer(() => {});
    using world = dummies(player);
    world.answer(loadMedia, (_args, answer) => answer.metadata({ duration: 120 }));
    await using send = await lock(player);
    await send(mediaSignals.load({ url: "test.mp4" })).done();
    send(mediaSignals.showControls());
    send(mediaSignals.startSeeking());

    send(mediaSignals.seek({ position: 60, preview: true }));
    expect(player.ui.seekPreview).toBe(60);
    expect(player.playback.position).toBe(0);

    send(mediaSignals.seek({ position: 60 }));
    expect(isIn(player.ui, "visible")).toBe(true);
    expect(player.playback.position).toBe(60);
  });
});
```

A logic test cannot notice an element handler that answers otherwise than its script; the handlers' own test, on a fake element, does (see [Testing](/docs/testing)).
