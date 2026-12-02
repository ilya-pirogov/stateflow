/**
 * Three worked examples, each a scenario a test can run: the counter, rows and three handlers; the player, whose
 * activation waits for the world through a declared transition; and the session, whose media holds a transport and a
 * map of producers as nested states. The definitions sit at module level, and each variant's flow declares its
 * handlers; the driver and the producer also declare the events an application hears. Each run function sets up a new
 * target, plays its signals, and returns the states it ends in. A run reaches the world only through the `world` it is
 * given, and only from a handler. So with every handler stood in by one that does nothing (handlersOff of
 * @state-flow/tools) a run changes nothing outside StateFlow, which
 * packages/tools/src/.tests/examples-simulation.spec.ts checks; packages/core/src/.tests/examples.spec.ts tests the
 * player and the session through their own methods on stand-ins that give the world's answers.
 */
import {
  applyFlow,
  Box,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type InstanceOf,
  type Items,
  isIn,
  lock,
  ok,
  type ReducerContext,
  type Result,
  ResultKind,
  rejected,
  StateResult,
} from "../src";

/** What the world gives the player for a url: where its media is, and its tracks. */
export type Manifest = { url: string; tracks: string[] };

/** A media track a session sends, as a camera or a microphone gives it. */
export type Track = { id: string };

/** The world's sender of one track: pausing it holds the track back until it resumes, and closing it stops sending. */
export type RtpProducer = { close(): void; pause(): void; resume(): void };

/** The world's connection a session sends its tracks over. */
export type WireSocket = { close(): void };

/** How a failure came about: the `kind` that a `failure` row gets for a failed state. */
type FailureKind = "rejected" | "error" | "timeout" | "aborted";

/** Everything outside StateFlow that the examples change or ask. A test passes a recording stand-in. */
export type World = {
  /** Turns the light on or off. */
  light(on: boolean): void;
  /** Tells the application that something happened. */
  notify(message: string): void;
  /** The manifest of `url`, or null when there is none; aborting `init.signal` cancels the request, which then
   * rejects with the signal's reason. */
  fetchManifest(url: string, init: { signal: AbortSignal }): Promise<Manifest | null>;
  /** Puts the media of `manifest` on the screen. */
  attach(manifest: Manifest): void;
  /** Takes the media off the screen. */
  detach(): void;
  /** Opens the connection a session sends over; aborting `init.signal` cancels it, which then rejects with the
   * signal's reason. */
  connect(init: { signal: AbortSignal }): Promise<WireSocket>;
  /** Starts sending `track`; aborting `init.signal` cancels it, which then rejects with the signal's reason. */
  produce(track: Track, init: { signal: AbortSignal }): Promise<RtpProducer>;
};

/**
 * A world that records each call, those on each socket and producer it gives included. fetchManifest answers by url:
 * ".../ok" gives a manifest, ".../missing" none, and ".../slow" never answers; produce never answers for a track whose
 * id is "slow".
 */
export function recordingWorld(): { world: World; calls: string[] } {
  const calls: string[] = [];
  const world: World = {
    light(on) {
      calls.push(`light ${on}`);
    },
    notify(message) {
      calls.push(`notify ${message}`);
    },
    fetchManifest(url, init) {
      calls.push(`fetchManifest ${url}`);
      if (url.endsWith("/slow")) {
        return unanswered(init.signal);
      }
      return Promise.resolve(url.endsWith("/ok") ? { url, tracks: ["video", "audio"] } : null);
    },
    attach(manifest) {
      calls.push(`attach ${manifest.url}`);
    },
    detach() {
      calls.push("detach");
    },
    connect() {
      calls.push("connect");
      return Promise.resolve({ close: () => calls.push("close socket") });
    },
    produce(track, init) {
      calls.push(`produce ${track.id}`);
      if (track.id === "slow") {
        return unanswered(init.signal);
      }
      return Promise.resolve({
        close: () => calls.push(`close producer ${track.id}`),
        pause: () => calls.push(`pause producer ${track.id}`),
        resume: () => calls.push(`resume producer ${track.id}`),
      });
    },
  };
  return { world, calls };
}

/** A request the world never answers: once `signal` aborts, it rejects with the signal's reason, as fetch does. */
function unanswered<T>(signal: AbortSignal): Promise<T> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

//#region Counter example

// The counter: second counts the nexts that ask for it, and moves on only while first allows it. Both states
// declare both signals, so every send reaches both.
const signals = {
  // `allow`: first allows second from here on; `incr`: second counts this next
  next: defineSignal<{ allow: boolean; incr: boolean }>("next"),
  // `critical`: second refuses it; otherwise second records in `msg` that an error came
  err: defineSignal<{ critical: boolean }>("err"),
};

// first: whether second may move on
const first = defineState<{ perm: boolean }>()
  // the target's field that holds it, and its name in the log
  .name("first")

  .signals(signals)

  // the variant applyFlow starts it in
  .variant("zero", { initial: true })

  // its string form, in String(instance) and the log
  .stringRepr((v) => (v.perm ? "allowed" : "forbidden"))

  .build();

// second: how many nexts it counted, and the message of the last error it kept. It is good from the first next after
// first allowed it, and done once it counted two; in good, a next that leaves the count below two is refused. Its
// string form is its count and its message.
const second = defineState<{ counter: number; msg: string }>()
  .name("second")
  .signals(signals)
  .variant("initial", { initial: true })
  .variant("good")
  .variant("done")
  .stringRepr((v) => `c=${v.counter};m=${v.msg}`)
  .build();

// A rule of a group of states is a plain function the rows call. `second` moves on only while `first`
// allows it. Every row reads the snapshot from before the signal, so `first(ctx)` is `first` as committed: a
// `next` that makes `first` allow it moves `second` from the following `next` on.
function waitForFirst(ctx: ReducerContext): StateResult | null {
  return first(ctx).perm ? null : StateResult.ignored("first does not allow it yet");
}

// A flow gives a variant its rows. Under `signals`, one per signal the state takes, which gets the instance's props,
// the signal's payload and a ctx that reads the other states (waitForFirst above). A variant ignores a signal it has
// no row for.
defineFlow(first.zero, {
  signals: {
    // a row returns the new props or a new instance
    next(_s, { allow }) {
      if (allow) {
        return { perm: true };
      }
      // or a StateResult: first ignores a next that does not allow second to move on
      return StateResult.ignored("nothing to do");
    },
  },
});

defineFlow(second.initial, {
  signals: {
    next(s, { incr }, ctx) {
      return waitForFirst(ctx) ?? second.good({ ...s, counter: incr ? s.counter + 1 : s.counter });
    },
    err(s, { critical }) {
      if (critical) {
        // a row may reject the signal: nothing commits and no handler runs
        return StateResult.rejected("bad state");
      }

      // props alone keep the variant
      return { ...s, msg: "bad state" };
    },
  },
});

// A flow can be defined only once: defining it again throws.
//
// Besides its rows, good's flow declares its handlers by name: when each runs (`on`), what it is given (`args`, built
// from the instance) and what it may answer (`outcomes`). It returns their refs, which runCounterExample registers.
const secondGood = defineFlow(second.good, {
  signals: {
    next(s, { incr }, ctx) {
      const counter = incr ? s.counter + 1 : s.counter;
      if (counter < 2) {
        return StateResult.rejected(`we are not done yet! counter=${counter} < 2`);
      }
      return waitForFirst(ctx) ?? second.done({ ...s, counter });
    },
    err(s, { critical }) {
      if (critical) {
        return StateResult.rejected("still bad state");
      }
      return { ...s, msg: "still bad state" };
    },
  },

  handlers: {
    // runs in a step that enters good, before the commit
    lightOn: { on: "enter", args: () => ({}), outcomes: { lit: ok("the light is on") } },
    // runs in a step that leaves good, before the commit
    lightOff: { on: "exit", args: () => ({}), outcomes: { dark: ok("the light is off") } },
  },
});

// done takes no signal: its flow declares only its handler
const secondDone = defineFlow(second.done, {
  handlers: {
    // runs right after a step that entered done committed, so it cannot refuse it; its outcome is only logged, and
    // names what the handler did
    notifyDone: {
      on: "commit",
      args: (s) => ({ counter: s.counter }),
      outcomes: { told: ok("the application heard it") },
    },
  },
});

/**
 * Plays the counter scenario on a new target. The light is on while `second` is good, and the application
 * hears when `second` is done.
 *
 * @returns The states it ends in: `first`, then `second`.
 */
export async function runCounterExample(world: World): Promise<string[]> {
  // the target may be a class instance or a plain object holding each state's initial props
  const target = { first: { perm: false }, second: { counter: 0, msg: "" } };

  // the order of the states is the order their rows run and their handlers are called in, within each
  // moment. The callback registers an implementation for each handler the flows declare, by its ref: it gets the
  // arguments its declaration builds and answers one of its outcomes
  applyFlow(target, [first, second] as const, (sm) => {
    sm.implement(secondGood.lightOn, (_args, { answer }) => {
      world.light(true);
      return answer.lit();
    });
    sm.implement(secondGood.lightOff, (_args, { answer }) => {
      world.light(false);
      return answer.dark();
    });
    sm.implement(secondDone.notifyDone, ({ counter }, { answer }) => {
      world.notify(`counter done at ${counter}`);
      return answer.told();
    });
  });

  // send() dispatches while the lock is held; the lock is released at the end of the scope
  await using send = await lock(target);

  // Ignored: first has nothing to do, and second waits for first ("nothing to do; first does not allow it yet")
  send(signals.next({ allow: false, incr: true }));

  // Rejected by second.initial's row: bad state
  send(signals.err({ critical: true }));

  // OK: first allows it now; second still reads first as committed, and waits
  send(signals.next({ allow: true, incr: true }));

  // OK: second is good (c=1); the light turns on. first ignores it ("nothing to do") and stays allowed
  send(signals.next({ allow: false, incr: true }));

  // Rejected: still bad state
  send(signals.err({ critical: true }));

  // OK: second stays good with m=still bad state, an update
  send(signals.err({ critical: false }));

  // Rejected by second.good's row: we are not done yet! counter=1 < 2
  send(signals.next({ allow: false, incr: false }));

  // OK: second is done (c=2); the light turns off and the application hears it
  send(signals.next({ allow: false, incr: true }));

  // Ignored: second.done has no row for next, and first ignores it ("nothing to do")
  send(signals.next({ allow: false, incr: true }));

  return [String(target.first), String(target.second)];
}

//#endregion

//#region Player example

// A player whose driver activates by fetching a manifest. The world's answer reaches props through an outcome:
// fetchManifest, active's transition handler, answers `loaded` with the manifest, and loaded's row puts it in. Why an
// activation failed reaches props through failed's `failure` row, which puts the failure's kind and reason in.
const playerSignals = {
  play: defineSignal<{ url: string; timeoutMs?: number }>("play"),
  stop: defineSignal("stop"),
};

type DriverProps = { url: string; manifest: Manifest | null; reason?: string; failure?: FailureKind };

export const driverState = defineState<DriverProps>()
  .name("driver")
  .signals(playerSignals)
  .variant("idle", { initial: true })
  // Committed only while play's transition waits for the manifest, so stop there aborts it.
  .variant("activating", { transitional: true })
  // Entered only through a transition, whose work is fetchManifest, and only by its loaded, which puts the manifest in.
  .variant("active", { async: true })
  .variant("failed")
  .stringRepr((d) => (d.reason === undefined ? d.url : `${d.url}: ${d.reason}`))
  // What the application hears; each event is decided when the lock is released, and when a transition's temporary
  // variant or its end commits
  .events({
    /** The media of `url` is on the screen. */
    playing: (before, after) => (isIn(after, "active") && !isIn(before, "active") ? { url: after.url } : undefined),
    /** The driver failed; `reason` says why. */
    failed: (before, after) =>
      isIn(after, "failed") && !isIn(before, "failed") ? { reason: after.reason } : undefined,
  })
  .build();

// play declares the transition into active: activating commits at once, and fetchManifest is the work. When it gives
// a manifest, active commits with the manifest folded in; when it refuses, fails or times out, failed commits, and
// its `failure` row puts the failure's kind and reason in.
function play(_s: DriverProps, { url, timeoutMs }: { url: string; timeoutMs?: number }): StateResult {
  const playing = { url, manifest: null };
  return StateResult.transition(
    driverState.active(playing),
    driverState.activating(playing),
    driverState.failed(playing),
    { timeoutMs },
  );
}

const stop = () => driverState.idle({ url: "", manifest: null });

defineFlow(driverState.idle, { signals: { play } });
// activating's row of stop is the abort row: stop during play cancels the request and commits idle.
defineFlow(driverState.activating, { signals: { stop } });
export const driverActive = defineFlow(driverState.active, {
  signals: { stop },
  handlers: {
    // The activation: the request takes the transition's signal, so an abort or the timeout cancels it.
    fetchManifest: {
      on: "transition",
      args: (s) => ({ url: s.url }),
      outcomes: {
        loaded: ok<{ manifest: Manifest }>("the world gave the manifest").row((s, { manifest }) => ({
          ...s,
          manifest,
        })),
        noManifest: rejected("no manifest"),
      },
    },
    // Runs in the transition's end step, after loaded folded, so the manifest is set.
    attach: {
      on: "enter",
      args: (s) => ({ manifest: s.manifest as Manifest }),
      outcomes: { attached: ok("the media is on the screen") },
    },
    detach: { on: "exit", args: () => ({}), outcomes: { detached: ok("the media is off the screen") } },
  },
});
defineFlow(driverState.failed, {
  signals: { play, stop },
  failure: (s, { kind, reason }) => ({ ...s, failure: kind, reason }),
});

/**
 * A player: its whole state is its driver, in StateFlow, and every outside call is in a handler. Its methods are
 * plain code over lock(), send() and an abort, and each asserts with `expect(ResultKind.OK)` that its signal reached
 * its end: one no row takes, or a refusal, throws at once, and a transition that ends in failed rejects with the
 * failure once failed committed.
 */
export class Player {
  /** The driver's initial props; applyFlow puts its instance here. */
  readonly driver: DriverProps = { url: "", manifest: null };

  constructor(world: World) {
    applyFlow(this, [driverState], (sm) => {
      sm.implement(driverActive.fetchManifest, async ({ url }, { answer, signal }) => {
        const manifest = await world.fetchManifest(url, { signal });
        signal.throwIfAborted();
        return manifest === null ? answer.noManifest() : answer.loaded({ manifest });
      });
      sm.implement(driverActive.attach, ({ manifest }, { answer }) => {
        world.attach(manifest);
        return answer.attached();
      });
      sm.implement(driverActive.detach, (_args, { answer }) => {
        world.detach();
        return answer.detached();
      });
    });
  }

  /** Plays `url`: resolves once active committed with the manifest the world gave; rejects when the world refuses,
   * times out or a stop aborts it, the refusal then the failed driver's reason. */
  async play(url: string, timeoutMs?: number): Promise<Result> {
    await using send = await lock(this);
    return send(playerSignals.play({ url, timeoutMs })).expect(ResultKind.OK).done();
  }

  /** Stops: aborts a play still waiting for its manifest, or, with nothing pending, stops as any signal does; throws
   * on an idle driver, which takes no stop. */
  async stop(): Promise<Result> {
    return dispatch(this, playerSignals.stop(), { abort: true }).expect(ResultKind.OK).done();
  }
}

/**
 * Plays the player scenario on a new player: a play that reaches active, one the world refuses, one that times
 * out, and one that stop aborts. Each but the last is stopped after its end.
 *
 * @returns The state each of the four plays ends in.
 */
export async function runPlayerExample(world: World): Promise<string[]> {
  const player = new Player(world);
  const ends: string[] = [];

  // OK: active with the manifest the world gave; attach puts it on the screen
  await player.play("https://example.com/ok");
  ends.push(String(player.driver));
  // Nothing is pending, so stop is an ordinary dispatch: detach takes the media off the screen
  await player.stop();

  // The world has no manifest: play rejects with "no manifest", which failed holds as its reason. The rejections
  // below are what the scenario plays, and the ends record them.
  await player.play("https://example.com/missing").catch(() => {});
  ends.push(String(player.driver));
  await player.stop();

  // The world does not answer: once 50 ms pass, play rejects with a TransitionAborted of kind timeout, whose message
  // failed holds as its reason; then the transition's signal cancels the request
  await player.play("https://example.com/slow", 50).catch(() => {});
  ends.push(String(player.driver));
  await player.stop();

  // stop during play aborts it: the request is cancelled, idle commits, and play rejects with "aborted by stop"
  const playing = player.play("https://example.com/slow").catch(() => {});
  // One timer turn: play holds the lock and its transition is pending
  await new Promise((resolve) => setTimeout(resolve, 0));
  await player.stop();
  await playing;
  ends.push(String(player.driver));

  return ends;
}

//#endregion

//#region Session example

// A session sends tracks over one transport. Its media state holds the transport and a producer per track as
// nested states: plain props whose types say what they hold.

// A producer: a state with signals of its own, living inside media under its key.
const producerSignals = {
  pause: defineSignal<{ key: string }>("pause"),
  resume: defineSignal<{ key: string }>("resume"),
};

type ProducerProps = {
  track: Box<Track>;
  producer: Box<RtpProducer> | null;
  paused: boolean;
  reason?: string;
  failure?: FailureKind;
};

export const producer = defineState<ProducerProps>()
  .name("producer")
  .signals(producerSignals)
  // Committed only while addProducer's transition waits for the world to create the producer.
  .variant("creating", { transitional: true })
  // Entered only through a transition, whose work is produce, and only by its created, which puts the producer in. A
  // paused producer stays active: only its flag changes.
  .variant("active", { async: true })
  .variant("failed")
  // Whether the world's producer is in, whether it is paused, and why it failed; a Box's own string form carries a
  // running number.
  .stringRepr(
    (p) =>
      `${p.producer === null ? "no rtp" : "rtp"}${p.paused ? " paused" : ""}${p.reason === undefined ? "" : `: ${p.reason}`}`,
  )
  // A nested state's events are decided for each node that changed; `key` is the node's key in media's producers.
  .events({
    /** The producer under `key` sends its track. */
    sending: (before, after, { key }) => (isIn(after, "active") && !isIn(before, "active") ? { key } : undefined),
  })
  .build();

// The transport: a state without signals, one inside media.
export const transport = defineState<{ socket: Box<WireSocket> | null }>()
  .name("transport")
  .variant("closed", { initial: true })
  // Entered only through a transition, whose work is connect, and only by its opened, which puts the socket in.
  .variant("open", { async: true })
  .stringRepr((t) => (t.socket === null ? "no socket" : "socket"))
  .build();

/** What media holds in its `transport` prop. */
type Transport = InstanceOf<typeof transport>;

const mediaSignals = {
  open: defineSignal("open"),
  addProducer: defineSignal<{ key: string; track: Box<Track> }>("addProducer"),
  removeProducer: defineSignal<{ key: string }>("removeProducer"),
  close: defineSignal("close"),
};

type MediaProps = { transport: Transport; producers: Items<typeof producer> };

export const media = defineState<MediaProps>()
  .name("media")
  .holds({ transport, producers: producer })
  .signals(mediaSignals)
  .variant("idle", { initial: true })
  // Committed only while open's transition waits for the world to connect, so close there aborts it.
  .variant("opening", { transitional: true })
  .variant("active")
  .build();

// The parent decides its children: an empty map and a closed transport take each one out of its variant.
const close = () => media.idle({ transport: transport.closed({ socket: null }), producers: producer.items() });

// open declares the transition into active: media is opening while connect, the transport's transition handler,
// connects, and the socket it answers folds into the open transport through opened's row. A throw of connect or the
// timeout takes media back to idle.
defineFlow(media.idle, {
  signals: {
    open: (s) =>
      StateResult.transition(
        media.active({ ...s, transport: transport.open({ socket: null }) }),
        media.opening(s),
        media.idle(s),
      ),
  },
});

// opening's row of close is the abort row: close during open cancels the connection and commits idle.
defineFlow(media.opening, { signals: { close } });

defineFlow(media.active, {
  signals: {
    // The element is creating while the world creates its producer; a throw of produce or the timeout leaves it in
    // failed.
    addProducer: (s, { key, track }) =>
      s.producers.has(key)
        ? StateResult.rejected(`${key} already exists`)
        : StateResult.transition(
            media.active({
              ...s,
              producers: s.producers.with(key, producer.active({ track, producer: null, paused: false })),
            }),
            media.active({
              ...s,
              producers: s.producers.with(key, producer.creating({ track, producer: null, paused: false })),
            }),
            media.active({
              ...s,
              producers: s.producers.with(key, producer.failed({ track, producer: null, paused: false })),
            }),
            { timeoutMs: 5000 },
          ),
    removeProducer: (s, { key }) => media.active({ ...s, producers: s.producers.without(key) }),
    // While addProducer waits, close is the row that aborts it.
    close,
  },
});

// pause and resume reach every active producer; each picks itself by its key in media's producers, and only its flag
// changes.
export const producerActive = defineFlow(producer.active, {
  signals: {
    pause: (p, { key }, ctx) => (ctx.key === key ? producer.active({ ...p, paused: true }) : StateResult.ignored()),
    resume: (p, { key }, ctx) => (ctx.key === key ? producer.active({ ...p, paused: false }) : StateResult.ignored()),
  },
  handlers: {
    // The world's producer of the track: the request takes the transition's signal, so an abort or the timeout
    // cancels it.
    produce: {
      on: "transition",
      args: (p) => ({ track: p.track }),
      outcomes: {
        created: ok<{ producer: Box<RtpProducer> }>("the world created the producer").row((p, data) => ({
          ...p,
          producer: data.producer,
        })),
      },
    },
    // Runs only when its arguments changed, and within active only the flag does: pause and resume make the world's
    // producer hold back or send again.
    pauseOrResume: {
      on: "update",
      args: (p) => ({ rtp: p.producer as Box<RtpProducer>, paused: p.paused }),
      outcomes: { applied: ok("the world's producer sends as the flag says") },
    },
    // Leaving active stops sending: the producer leaves on a removal or a close. An exit runs in every step that
    // leaves its variant, a refused one included, so the close waits for the step's commit.
    closeProducer: {
      on: "exit",
      args: (p) => ({ rtp: p.producer as Box<RtpProducer> }),
      outcomes: { closed: ok("the world's producer closes once the step commits") },
    },
  },
});

// A failed producer holds how and why it failed. The failed is media's, whose row declared the transition, and the
// step into it enters the producer's failed inside media, so its `failure` row takes the failure too.
defineFlow(producer.failed, {
  failure: (p, { kind, reason }) => ({ ...p, failure: kind, reason }),
});

// A state without signals has only its handlers and their outcomes' rows.
export const transportOpen = defineFlow(transport.open, {
  handlers: {
    // The connection: the request takes the transition's signal, so an abort or the timeout cancels it.
    connect: {
      on: "transition",
      args: () => ({}),
      outcomes: {
        opened: ok<{ socket: Box<WireSocket> }>("the world connected").row((t, data) => ({
          ...t,
          socket: data.socket,
        })),
      },
    },
    // Leaving open closes the socket once the step commits, as closeProducer closes its producer.
    closeSocket: {
      on: "exit",
      args: (t) => ({ socket: t.socket as Box<WireSocket> }),
      outcomes: { disconnected: ok("the socket closes once the step commits") },
    },
  },
});

/**
 * A session: its whole state is its media, in StateFlow, and every outside call is in a handler. Its methods are
 * plain code over lock(), send() and an abort, and each asserts with `expect(ResultKind.OK)` that its signal reached
 * its end: one no row takes, or a refusal, throws at once, and a transition that ends in failed rejects with the
 * failure once failed committed.
 */
export class Session {
  /** The media's initial props; applyFlow puts its instance here. */
  readonly media: MediaProps = { transport: transport.closed({ socket: null }), producers: producer.items() };

  constructor(world: World) {
    applyFlow(this, [media], (sm) => {
      // A nested state's handlers are registered as a top-level state's are, and run for each node in their variant.
      sm.implement(transportOpen.connect, async (_args, { answer, signal }) => {
        const socket = await world.connect({ signal });
        signal.throwIfAborted();
        return answer.opened({ socket: Box.of(socket) });
      });
      sm.implement(producerActive.produce, async ({ track }, { answer, signal }) => {
        const rtp = await world.produce(track.deref(), { signal });
        signal.throwIfAborted();
        return answer.created({ producer: Box.of(rtp) });
      });
      sm.implement(producerActive.pauseOrResume, ({ rtp, paused }, { answer }) => {
        if (paused) {
          rtp.deref().pause();
        } else {
          rtp.deref().resume();
        }
        return answer.applied();
      });
      // A commit delegate (onCommit) runs once the step commits; a refused step drops it.
      sm.implement(producerActive.closeProducer, ({ rtp }, { answer }) =>
        answer.closed().onCommit(() => rtp.deref().close()),
      );
      sm.implement(transportOpen.closeSocket, ({ socket }, { answer }) =>
        answer.disconnected().onCommit(() => socket.deref().close()),
      );
    });
  }

  /** Opens the transport: resolves once media is active with the socket the world connected. */
  async open(): Promise<Result> {
    await using send = await lock(this);
    return send(mediaSignals.open()).expect(ResultKind.OK).done();
  }

  /** Sends `track` under `key`: resolves once its producer is active with the producer the world created. */
  async addProducer(key: string, track: Track): Promise<Result> {
    await using send = await lock(this);
    return send(mediaSignals.addProducer({ key, track: Box.of(track) }))
      .expect(ResultKind.OK)
      .done();
  }

  /** Pauses the producer under `key`. */
  async pause(key: string): Promise<Result> {
    await using send = await lock(this);
    return send(producerSignals.pause({ key })).expect(ResultKind.OK).done();
  }

  /** Resumes the producer under `key`. */
  async resume(key: string): Promise<Result> {
    await using send = await lock(this);
    return send(producerSignals.resume({ key })).expect(ResultKind.OK).done();
  }

  /** Takes the producer under `key` out of the session. */
  async removeProducer(key: string): Promise<Result> {
    await using send = await lock(this);
    return send(mediaSignals.removeProducer({ key })).expect(ResultKind.OK).done();
  }

  /** Closes: aborts an open still waiting for its connection or an addProducer still waiting for its producer, or,
   * with nothing pending, closes as any signal does; throws on idle media, which takes no close. */
  async close(): Promise<Result> {
    return dispatch(this, mediaSignals.close(), { abort: true }).expect(ResultKind.OK).done();
  }
}

/**
 * Plays the session scenario on a new session: it opens, sends two tracks, pauses one and removes the other;
 * then close cuts off a third track that the world is slow to send.
 *
 * @returns The media's state after the removal and after the close.
 */
export async function runSessionExample(world: World): Promise<string[]> {
  const session = new Session(world);
  const ends: string[] = [];

  // OK: active, with the socket the world connected folded into the open transport
  await session.open();
  // OK: cam and mic are active, each with the producer the world created
  await session.addProducer("cam", { id: "cam" });
  await session.addProducer("mic", { id: "mic" });
  // OK: only cam's flag changes: pauseOrResume pauses its producer; mic and media get no call
  await session.pause("cam");
  // OK: mic leaves, and closeProducer closes its producer
  await session.removeProducer("mic");
  ends.push(String(session.media));

  // close during addProducer aborts it: the request is cancelled and addProducer rejects with "aborted by close",
  // which the scenario plays; then the producers, the transport and media exit, in that order: cam's closeProducer
  // closes its producer, and the transport's closeSocket closes the socket
  const adding = session.addProducer("slow", { id: "slow" }).catch(() => {});
  // One timer turn: addProducer holds the lock and its transition is pending
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.close();
  await adding;
  ends.push(String(session.media));

  return ends;
}

//#endregion
