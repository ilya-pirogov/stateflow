---
title: Architecture Guide
description: Patterns for building scalable StateFlow applications
---

Patterns for large StateFlow applications, such as media players and real-time clients: how to organize messages and states, where each kind of work belongs, and how resources live and end with the states that hold them. {% .lead %}

## Message Organization at Scale

### Grouping Signals and Facts

Group messages by domain: the signals the application sends, and the facts the world reports. Each state lists the groups it takes. A row runs for the message whose name is its key, so each key is its message's name (`build()` throws for one that is not), and names stay unique across the groups of one flow: two messages that shared a name would run each other's rows.

```typescript
/** The app's socket: disposing it closes it. */
interface Socket extends Disposable {
  send(data: string): void;
  onDrop(listener: () => void): void;
}

const signals = {
  connection: {
    connect: defineSignal<{ url: string }>("connect"),
    disconnect: defineSignal("disconnect"),
  },
  media: {
    loadMedia: defineSignal<{ url: string }>("loadMedia"),
  },
  playback: {
    play: defineSignal("play"),
    pause: defineSignal("pause"),
    seek: defineSignal<{ position: number; precise?: boolean }>("seek"),
  },
};

const facts = {
  connection: {
    socketDropped: defineFact<{ socket: DisposableBox<Socket> }>("socketDropped"),
  },
  playback: {
    tick: defineFact<{ currentTime: number }>("tick"),
  },
};
```

A payload may be a union, `defineSignal<{ by: "time"; time: number } | { by: "frame"; frame: number }>("seekTo")`: the factory takes any member, and a row narrows the payload by its discriminant.

### Naming Conventions

- A signal names the action: `connect`, `loadMedia`, `seek`.
- A fact names what happened: `socketDropped`, `tick`, `trackEnded`.
- A handler names what it does: `openSocket`, `probe`, `startVideo`.
- An outcome names what the world gave or refused: `opened`, `loaded`, `unauthorized`.

## Multi-State Applications

### Coordinated States

An application is a set of focused states, each with its own messages, rows and handlers. Declaring the flow's definitions on each state, `defineState<Props, AppStates>()`, types `ctx.read` by name. A state lists its variants; each variant's rows and handlers come in its `defineFlow`, below:

```typescript
type AppStates = { connection: typeof connectionState; media: typeof mediaState; playback: typeof playbackState };

const connectionState = defineState<
  { url: string; retryCount: number; socket: DisposableBox<Socket> | null; reason: string | null },
  AppStates
>()
  .name("connection")
  .signals(signals.connection)
  .facts(facts.connection)
  .variant("disconnected", { initial: true })
  .variant("connecting", { transitional: true })
  .variant("connected", { async: true })
  .variant("failed")
  .events({
    /** The connection failed or dropped; `reason` says why. */
    lost: (before, after) => (isIn(after, "failed") && !isIn(before, "failed") ? { reason: after.reason } : undefined),
  })
  .build();

const mediaState = defineState<{ url: string; duration: number }, AppStates>()
  .name("media")
  .signals(signals.media)
  .variant("idle", { initial: true })
  .variant("loading", { transitional: true })
  .variant("ready", { async: true })
  .variant("error")
  .build();

const playbackState = defineState<{ position: number; duration: number }, AppStates>()
  .name("playback")
  .signals(signals.playback)
  .facts(facts.playback)
  .variant("stopped", { initial: true })
  .variant("playing")
  .variant("paused")
  .build();
```

### Rules Over Several States

A row reads the other states, as they were before the message, through `ctx`. A rule over several states is a plain function of `ctx`, which every row it concerns calls; `isIn` checks a variant by name:

```typescript
// Playback needs a connection and loaded media.
function playbackRefusal(ctx: ReducerContext<AppStates>): StateResult | null {
  if (!isIn(ctx.read("connection"), "connected")) {
    return StateResult.rejected("cannot play while disconnected");
  }
  if (!isIn(ctx.read("media"), "ready")) {
    return StateResult.rejected("media not ready for playback");
  }
  return null;
}

// Loading is a declared transition; its work answers the duration as ready's outcome loaded.
defineFlow(mediaState.idle, {
  signals: {
    loadMedia: (s, { url }) =>
      StateResult.transition(mediaState.ready({ ...s, url }), mediaState.loading({ ...s, url }), mediaState.error({ ...s, url })),
  },
});
const mediaReady = defineFlow(mediaState.ready, {
  handlers: {
    probe: {
      on: "transition",
      args: (m) => ({ url: m.url }),
      outcomes: { loaded: ok<{ duration: number }>().row((s, { duration }) => ({ ...s, duration })) },
    },
  },
});

defineFlow(playbackState.stopped, {
  signals: { play: (s, _, ctx) => playbackRefusal(ctx) ?? playbackState.playing(s) },
  // media's loaded reaches this row too, in the step that folds it into media.
  takes: [{ from: () => [mediaReady.probe], rows: { loaded: (s, { duration }) => ({ ...s, duration }) } }],
});
const playbackPaused = defineFlow(playbackState.paused, {
  signals: { play: (s, _, ctx) => playbackRefusal(ctx) ?? playbackState.playing(s) },
  handlers: { pauseVideo: { on: "enter", args: () => ({}), outcomes: { halted: ok() } } },
});
const playbackPlaying = defineFlow(playbackState.playing, {
  signals: {
    pause: (s) => playbackState.paused(s),
    seek: (s, { position }) => ({ ...s, position }),
  },
  facts: { tick: (s, { currentTime }) => ({ ...s, position: currentTime }) },
  handlers: {
    startVideo: { on: "enter", args: () => ({}), outcomes: { started: ok() } },
    // Runs when the position changed by a seek or a tick: what the row approved.
    seekVideo: { on: "update", args: (p) => ({ position: p.position }), outcomes: { moved: ok() } },
    // Right after a step that entered playing committed; it cannot refuse it.
    announce: { on: "commit", args: (p) => ({ position: p.position }), outcomes: { told: ok() } },
  },
});
```

Every row of one message runs on the same snapshot, so none sees another's answer to that message. When one fact must move several states, each state has its own row for the message that carries it, or a row under `takes` for the outcome that carries it: an entry names the handlers whose outcome it takes, by their refs, and its row runs in the step that takes the outcome (see [Outcomes of other states](/docs/api-reference#outcomes-of-other-states)).

### State Machines with Complex Transitions

A row branches on the message and the state:

```typescript
const downloadSignals = { pauseDownload: defineSignal("pauseDownload") };

const downloadFacts = {
  progress: defineFact<{ progress: number; bytes: number }>("progress"),
  networkError: defineFact<{ message: string; recoverable: boolean }>("networkError"),
};

const downloadState = defineState<{
  url: string;
  progress: number;
  bytes: number;
  resumeFrom: number | null;
  error: string | null;
}>()
  .name("download")
  .signals(downloadSignals)
  .facts(downloadFacts)
  .variant("idle", { initial: true })
  .variant("downloading")
  .variant("paused")
  .variant("completed")
  .variant("failed")
  .build();

defineFlow(downloadState.downloading, {
  signals: { pauseDownload: (s) => downloadState.paused({ ...s, resumeFrom: s.bytes }) },
  facts: {
    progress: (s, { progress, bytes }) =>
      progress >= 100 ? downloadState.completed({ ...s, progress: 100, bytes }) : { ...s, progress, bytes },
    networkError: (s, { message, recoverable }) =>
      recoverable
        ? downloadState.paused({ ...s, resumeFrom: s.bytes, error: message })
        : downloadState.failed({ ...s, error: message }),
  },
});
```

### Composition in Depth

A prop may hold another state's instance, or an `Items` of them: nested states, with their own messages, rows and handlers. The parent declares them with `.holds()` and decides its children: its instance says which children exist and in which variants, and the engine enters, exits and updates them as the parent's instance changes. A prop may also hold one of several states, `.holds({ driver: [webrtcDriver, hlsDriver] })`: putting in an instance of another listed state exits the old node and enters the new one.

```typescript
const producerSignals = { pauseProducer: defineSignal<{ key: string }>("pauseProducer") };

const producer = defineState<{ track: Box<MediaStreamTrack>; paused: boolean }>()
  .name("producer")
  .signals(producerSignals)
  .variant("active", { initial: true })
  .build();

const transport = defineState<{ socket: Box<WebSocket> | null }>()
  .name("transport")
  .variant("closed", { initial: true })
  .variant("open")
  .build();

const sessionSignals = {
  addProducer: defineSignal<{ key: string; track: Box<MediaStreamTrack> }>("addProducer"),
  close: defineSignal("close"),
};

const session = defineState<{ transport: InstanceOf<typeof transport>; producers: Items<typeof producer> }>()
  .name("session")
  .signals(sessionSignals)
  .holds({ transport, producers: producer })
  .variant("idle", { initial: true })
  .variant("active")
  .build();

defineFlow(producer.active, {
  signals: { pauseProducer: (p, { key }, ctx) => (ctx.key === key ? { ...p, paused: true } : p) },
});
defineFlow(session.active, {
  signals: {
    addProducer: (s, { key, track }) =>
      session.active({ ...s, producers: s.producers.with(key, producer.active({ track, paused: false })) }),
    // An empty map takes every producer out of its variant; the transport stays closed, as a new instance.
    close: () => session.idle({ transport: transport.closed({ socket: null }), producers: producer.items() }),
  },
});
```

On `close`, the exits run children first and later siblings first: the producers, the last added first, then the session. Then the transport, kept in `closed` as a new instance, gets its update, and the session enters `idle`: updates and enters run after every exit, parents first. A node that changes only because a child changed is rebuilt around it, which is an update of that node: its update handler runs when its builder makes other arguments from the new instance. So `pauseProducer` runs no handler of the session: it declares no update handler, and one it declared would run only when its builder read what the pause changes.

## The Row Decides, the Handler Applies

The decision, validation and resolution live in the pure rows, and the handlers only apply what the rows resolved. A request the flow does not approve never reaches an effect:

```typescript
type Quality = { name: string; url: string };

type PlayerProps = {
  qualities: Quality[];
  preferredQuality: string | null;
  currentSourceUrl: string | null;
  pendingSourceUrl: string | null; // the source the row approved, for the handler to load
};

const qualitySignals = { setQuality: defineSignal<{ name: string }>("setQuality") };

const qualityFacts = {
  qualitiesLoaded: defineFact<{ list: Quality[] }>("qualitiesLoaded"),
  srcLoaded: defineFact<{ url: string }>("srcLoaded"),
};

const playerState = defineState<PlayerProps>()
  .name("player")
  .signals(qualitySignals)
  .facts(qualityFacts)
  .variant("playing", { initial: true })
  .build();

// Decide, validate and resolve from the state's own props: the source to load, null for nothing to do, or the
// refusal.
function resolvePendingSource(s: PlayerProps): string | null | StateResult {
  if (s.preferredQuality === null) {
    return null;
  }
  const q = s.qualities.find((x) => x.name === s.preferredQuality);
  if (q === undefined) {
    // A loaded list without the name is an invalid request; a list not loaded yet keeps the preference for later.
    return s.qualities.length > 0 ? StateResult.rejected(`unknown quality: ${s.preferredQuality}`) : null;
  }
  return q.url === s.currentSourceUrl ? null : q.url;
}

const playerPlaying = defineFlow(playerState.playing, {
  signals: {
    // The request: a refusal goes back to the caller, and the resolved source goes on the pending prop.
    setQuality: (s, { name }) => {
      const next = { ...s, preferredQuality: name };
      const url = resolvePendingSource(next);
      return url instanceof StateResult ? url : { ...next, pendingSourceUrl: url };
    },
  },
  facts: {
    // The authoritative data: a stale preference must not refuse a fresh list, so it stays unapplied.
    qualitiesLoaded: (s, { list }) => {
      const next = { ...s, qualities: list };
      const url = resolvePendingSource(next);
      return { ...next, pendingSourceUrl: url instanceof StateResult ? null : url };
    },
    // The record: the element loaded the source, which clears the pending prop.
    srcLoaded: (s, { url }) => ({ ...s, currentSourceUrl: url, pendingSourceUrl: null }),
  },
  handlers: {
    // Runs only when the pending source changed, so a record that clears it loads nothing.
    loadPending: { on: "update", args: (s) => ({ url: s.pendingSourceUrl }), outcomes: { loading: ok(), nothing: ignored() } },
  },
});

// The handler loads only what the row resolved; the element's load event sends srcLoaded.
sm.implement(playerPlaying.loadPending, ({ url }, { answer }) => {
  if (url === null) {
    return answer.nothing();
  }
  loadSource(url);
  return answer.loading();
});
```

- **Reject or wait on "not found":** reject only when the list is loaded and the name is absent; while the list loads, keep the preference.
- **Data updates do not refuse:** a row that takes the system's own data maps a refusal to "nothing to apply".
- **No reload loop:** the handler's argument is the resolved prop, so it runs only when that changes, and the record clears it.

## Where Each Kind of Work Belongs

| You want to… | Use | When it runs |
|---|---|---|
| Decide the next state, validate, resolve | a row (pure) | first, before any effect |
| Hold a rule over several states | a plain function the rows call on `ctx` | inside each row |
| Apply a state to the world on entry, exit or update | a handler `on: "enter"`, `"exit"` or `"update"` | before the commit; its refusal refuses the step |
| Act once on a message, the state staying as it is | a handler `on: "call"`, which a row asks for with `StateResult.call` | inside the step |
| Bring the world's data into props | an outcome's data, folded by the row on its declaration, `ok<D>().row(fn)` | in the step, before the commit |
| Release what a refused step made | the step's `AbortSignal` (enter, update and call handlers) | when the step does not commit |
| Release what a step replaces | a commit delegate, `answer.<outcome>(data).onCommit(fn)`, or a `DisposableBox` | after the commit |
| Tell the world that a state was entered | a handler `on: "commit"` | right after the commit; cannot refuse |
| Wait for the world on entry, holding the lock | an `{ async: true }` variant, entered by `StateResult.transition(next, temp, failed)`; the work is its handlers `on: "transition"` | temp at once; next or failed when the work settles or times out |
| Wait for the world with the lock free | a handler `on: "background"` | once the variant was entered; its answer is a step of its own |
| Tell the application what changed | an event the state declares, heard with `listen()` | a later timer turn after a [delivery point](/docs/api-reference#events) |
| See every change | `subscribeFlow()` | a timer turn per change |
| Report something the world did | a fact, sent through the lock by whoever hears it | in order, under the lock |
| Follow up on another target | `lock(otherTarget)` and `send` | in order, under that target's lock |
| Wait until the flow is quiet | `settled(target)` | after every delivery and the locks they asked for |

Handlers read their arguments, never the target:

- **The arguments are the step's values.** During an enter, update, exit, call or transition handler the target still holds the instances from before the commit; an enter, update or transition handler's builder makes the arguments from the new instance, and may read the other states of the step's snapshot through its `ctx`; an exit handler's builder makes them from the instance it leaves, and its `ctx` reads the states as they stood beside it; a background handler's builder gets only `{ key }` in its place.
- **A resource belongs to the state that holds it.** It is acquired by a handler of that variant (the transition handler, for an entry that waits for it), enters props as an outcome's data in a `Box`, and is released when a committed step drops it. An event from the resource becomes a fact, sent through a lock, never a write from its callback.
- **Handlers apply; rows decide.** A check that must refuse a message belongs in a row, which refuses before any effect.

## Resource Management

### Acquire on Entry, Release on Drop

Connecting is a declared transition: the work of the transition into `connected` opens the socket, which enters props as the outcome `opened` in a `DisposableBox`. The engine disposes it once no committed state holds it: after the step that drops it, at `disposeFlow`, and when the transition ends without committing it. A drop is a fact the socket reports, which its listener sends through the lock. `auth.token`, `openSocket` and `probeDuration` are the application's, and each rejects when the signal aborts:

```typescript
const connect = (s: Infer<typeof connectionState>, url: string) =>
  StateResult.transition(
    connectionState.connected({ ...s, url, socket: null, reason: null }),
    connectionState.connecting({ ...s, url }),
    connectionState.failed({ ...s, url, retryCount: s.retryCount + 1 }),
    { timeoutMs: 5000 },
  );

defineFlow(connectionState.disconnected, { signals: { connect: (s, { url }) => connect(s, url) } });
defineFlow(connectionState.failed, {
  signals: { connect: (s, { url }) => connect(s, url) },
  failure: (s, { reason }) => ({ ...s, reason: reason ?? null }),
});
// connecting's row is the abort row: disconnect while the socket opens.
const connectionConnecting = defineFlow(connectionState.connecting, {
  signals: { disconnect: (s) => connectionState.disconnected(s) },
  handlers: { hideIndicator: { on: "exit", args: () => ({}), outcomes: { hidden: ok() } } },
});
const connectionConnected = defineFlow(connectionState.connected, {
  signals: { disconnect: (s) => connectionState.disconnected({ ...s, socket: null }) },
  facts: {
    // The report waits for the lock, and the connection may hold another socket meanwhile.
    socketDropped: (s, { socket }) =>
      s.socket?.equals(socket) === true
        ? connectionState.failed({ ...s, socket: null, reason: "the socket dropped" })
        : StateResult.ignored("a socket the connection no longer holds"),
  },
  handlers: {
    openSocket: {
      on: "transition",
      args: (c) => ({ url: c.url }),
      outcomes: {
        opened: ok<{ socket: DisposableBox<Socket> }>().row((s, { socket }) => ({ ...s, socket })),
        unauthorized: rejected(), // The server refused the token.
      },
    },
  },
});

const app = {
  connection: { url: "", retryCount: 0, socket: null, reason: null },
  media: { url: "", duration: 0 },
  playback: { position: 0, duration: 0 },
};

applyFlow(app, [connectionState, mediaState, playbackState], (sm) => {
  sm.implement(connectionConnected.openSocket, async ({ url }, { answer, signal }) => {
    const token = await auth.token({ signal });
    // In a DisposableBox the socket is the engine's: it disposes it at every end that does not commit it.
    const socket = DisposableBox.of(await openSocket(url, token, { signal }));
    socket.deref().onDrop(async () => {
      await using send = await lock(app);
      send(facts.connection.socketDropped({ socket }));
    });
    return answer.opened({ socket });
  });

  // The temp's exit handler runs in every step that leaves it: the end, the failed end, an abort's step. After a
  // refused end step it runs again in the failed end, so hiding twice must be harmless.
  sm.implement(connectionConnecting.hideIndicator, (_args, { answer }) => {
    hideConnectingIndicator();
    return answer.hidden();
  });

  // The load's work; playback takes the outcome it answers, as its row above says.
  sm.implement(mediaReady.probe, async ({ url }, { answer, signal }) =>
    answer.loaded({ duration: await probeDuration(url, { signal }) }),
  );

  registerVideo(sm, video);
  registerAnalytics(sm, services);
});

{
  await using send = await lock(app);
  await send(signals.connection.connect({ url: "wss://example.com" })).done();
  await send(signals.media.loadMedia({ url: "https://example.com/a.mp4" })).done();
  await send(signals.playback.play()).done();
}
String(stateVar(app.playback)); // "playback.playing"
app.playback.duration; // 120
```

### Replacing a Resource

A handler that replaces a resource keeps the old one until the step commits. With a plain `Box`, it releases the old one in a commit delegate, and the new one when the step's signal aborts:

```typescript
type Decoder = { close(): void };

const stream = defineState<{ codec: string; decoder: Box<Decoder> | null }>()
  .name("stream")
  .signals({ setCodec: defineSignal<{ codec: string }>("setCodec") })
  .variant("live", { initial: true })
  .build();

const streamLive = defineFlow(stream.live, {
  signals: { setCodec: (s, { codec }) => ({ ...s, codec }) },
  handlers: {
    // `old` is the decoder the instance still holds: the row kept it, and the new one folds in after this handler.
    recode: {
      on: "update",
      args: (s) => ({ codec: s.codec, old: s.decoder }),
      outcomes: {
        decoding: ok<{ decoder: Box<Decoder> }>().row((s, { decoder }) => ({ ...s, decoder })),
      },
    },
  },
});

sm.implement(streamLive.recode, ({ codec, old }, { answer, signal }) => {
  const decoder = createDecoder(codec);
  signal.addEventListener("abort", () => decoder.close(), { once: true });
  return answer.decoding({ decoder: Box.of(decoder) }).onCommit(() => old?.deref().close());
});
```

With a `DisposableBox`, the engine does both. An exit handler runs in every step that leaves its instance, so a refused step and the failed step after it may both call it: what it does at once must bear a second call, and a release that must happen once goes in its commit delegate or in a `DisposableBox` (see [Releases After the Commit](/docs/state-consistency#releases-after-the-commit)).

### Disposal

`disposeFlow(target)` tears the flow down: no exit handler runs, every `DisposableBox` the final states hold is disposed, a pending transition ends with an Error and its work's signal aborts (kind `disposed`), every background handler is aborted, its send's `done()` getting a record of kind `dropped`, and from then on every send answers `Rejected`, whatever its lock: one taken before, one still waiting, or one asked for afterwards. A payload decided before it still reaches its listeners, and `settled(target)` waits for those deliveries:

```typescript
class VideoPlayerApplication implements AsyncDisposable {
  connection: InstanceOf<typeof connectionState> = connectionState.disconnected({
    url: "",
    retryCount: 0,
    socket: null,
    reason: null,
  });

  constructor() {
    applyFlow(this, [connectionState], (sm) => {
      // the handlers of the connection, as above
    });
    listen(this, connectionState.events.lost, ({ reason }) => console.warn("connection lost:", reason));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    disposeFlow(this); // closes the socket, which a DisposableBox holds
    await settled(this); // a `lost` decided before has been heard
  }
}

// The caller owns the player: `await using player = new VideoPlayerApplication();`
```

## Integration Patterns

### Services

An implementation reaches a service by closure, and gets what it needs of the state as its arguments. Registering the handlers of each concern in a function of its own keeps one setup short:

```typescript
interface Services {
  analytics: { track(event: string, data: Record<string, unknown>): void };
}

function registerAnalytics(sm: StateManager, services: Services): void {
  // A report to the outside belongs to a commit handler: it runs after the commit and cannot refuse it.
  sm.implement(playbackPlaying.announce, ({ position }, { answer }) => {
    services.analytics.track("playback_started", { position });
    return answer.told();
  });
}
```

### Events In and Out

What happens outside becomes a fact, sent through a lock so that it queues behind a pending transition. What the states mean for the outside world is done by handlers:

```typescript
function forwardVideoEvents(target: object, video: HTMLVideoElement): void {
  video.addEventListener("timeupdate", async () => {
    await using send = await lock(target);
    // muted: no log entry for a fact four times a second
    await send(facts.playback.tick({ currentTime: video.currentTime }), { mute: true }).done();
  });
}

function registerVideo(sm: StateManager, video: HTMLVideoElement): void {
  sm.implement(playbackPlaying.startVideo, (_args, { answer }) => {
    void video.play();
    return answer.started();
  });
  sm.implement(playbackPlaying.seekVideo, ({ position }, { answer }) => {
    if (Math.abs(video.currentTime - position) > 0.5) {
      video.currentTime = position;
    }
    return answer.moved();
  });
  sm.implement(playbackPaused.pauseVideo, (_args, { answer }) => {
    video.pause();
    return answer.halted();
  });
}
```

A state that the application must hear declares its events, as `connectionState` declares `lost`, and the application listens with `listen()` (see [State Visibility](/docs/state-visibility#declared-events)).

## Performance

- **Tell narrowly.** An event's builder returns a payload only for the changes the application needs, so a listener runs only for those; a release tells once for all the commits made under its lock since the last delivery point.
- **Count equal answers as no change.** With `equalAnswers: "value"` in the flow's config, a row's answer of its node's variant with equal props counts as the node's instance, so no handler runs and nothing commits there; the price is a walk of the props for such answers.
- **Run an update handler only for what it applies.** Its builder returns only what the handler reads, so a step that changes other props runs nothing.
- **Mute what is frequent.** `send(signal, { mute: true })` writes no log entry, and a lock whose only commits are muted writes no `release` entry either. When rows ignore the signal most of the time and the log must show the one that acts on it, `{ mute: "ignored" }` writes none only for an Ignored result.
- **Know the price of `DisposableBox`.** Until the process makes its first one, a send skips the box checks and scans. From then on, every send reads the props of every node of the states it may commit: on Node 24, a bare dispatch of a six-prop state with a nested state and a box takes about 10% longer than one with no box made (see [DisposableBox](/docs/api-reference#disposable-box)).

```typescript
// Renders the media at most once per microtask, with its latest instance.
let scheduled = false;
using onMedia = subscribeFlow(app, (change) => {
  if (change.stateName === "media" && !scheduled) {
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      renderMedia(app.media);
    });
  }
});
```

### Validation at the Boundary

A state's parser gets what a factory is given and returns the props, a plain object; a throw from it is the row's Error. A schema library's parse fits, as does a hand-written check:

```typescript
type TrackProps = { id: string; kind: "audio" | "video"; bitrate: number };

const trackState = defineState<TrackProps>()
  .name("track")
  .variant("ready", { initial: true })
  .parser((value) => {
    const { id, kind, bitrate } = value as Partial<TrackProps>;
    if (typeof id !== "string" || (kind !== "audio" && kind !== "video") || !(typeof bitrate === "number" && bitrate > 0)) {
      throw new TypeError(`invalid track: ${serializeDebug(value)}`);
    }
    return { id, kind, bitrate };
  })
  .build();
```

## Error Handling and Recovery

A failure is a state of its own: the row names it, and the reason reaches it through its `failure` row (see [Refusals](/docs/refusals)). Degradation that the rows can decide from the data is a variant too:

```typescript
type QualityLevel = { name: string; bitrate: number };

const adaptiveFacts = {
  networkDegraded: defineFact<{ bandwidth: number; reason: string }>("networkDegraded"),
  networkImproved: defineFact<{ bandwidth: number }>("networkImproved"),
};

const adaptiveQuality = defineState<{ current: QualityLevel; available: QualityLevel[]; note: string | null }>()
  .name("adaptiveQuality")
  .facts(adaptiveFacts)
  .variant("auto", { initial: true })
  .variant("degraded")
  .variant("unavailable")
  .build();

// The best level that fits the bandwidth, if any.
const bestFor = (levels: QualityLevel[], bandwidth: number): QualityLevel | undefined =>
  levels.filter((level) => level.bitrate <= bandwidth).sort((a, b) => b.bitrate - a.bitrate)[0];

defineFlow(adaptiveQuality.auto, {
  facts: {
    networkDegraded: (s, { bandwidth, reason }) => {
      const fallback = bestFor(s.available, bandwidth);
      return fallback === undefined
        ? adaptiveQuality.unavailable({ ...s, note: "no level fits the network" })
        : adaptiveQuality.degraded({ ...s, current: fallback, note: `downgraded: ${reason}` });
    },
  },
});

defineFlow(adaptiveQuality.degraded, {
  facts: {
    networkImproved: (s, { bandwidth }) => {
      const better = bestFor(s.available, bandwidth);
      return better !== undefined && better.bitrate > s.current.bitrate
        ? adaptiveQuality.auto({ ...s, current: better, note: null })
        : StateResult.ignored("no better level");
    },
  },
});
```
