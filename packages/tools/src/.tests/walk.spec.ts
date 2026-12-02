import {
  applyFlow,
  Box,
  DisposableBox,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type Infer,
  type InstanceOf,
  type Items,
  lock,
  ok,
  ResultKind,
  rejected,
  SIGNALS,
  type Signal,
  StateResult,
  stateVar,
  threw,
  timedOut,
} from "@state-flow/core";
import { expect, it } from "vitest";
import { media, producer, transport } from "../../../core/examples/examples";
import { microphoneSignals, microphoneState } from "../../../core/examples/microphone/microphone.state";
import { dummies, standInBox, type TestClock, type WalkSamples, type WalkSubject, walk, walkPath } from "..";
import { meterState } from "./microphone-meter";

// A feed loads a url, takes the world's parts for it, and holds the world's connection in a DisposableBox. A mistake is
// planted in a feed of its own, as a variant takes one flow: "merge" adds parts where it should replace them, "stale"
// takes the parts of a url it does not hold, "live" reads the connection inside a reducer.
type Mistake = "none" | "merge" | "stale" | "live";
const signals = {
  load: defineSignal<{ url: string }>("load"),
  close: defineSignal("close"),
  answer: defineSignal<{ url: string; parts: string[] }>("answer"),
  connected: defineSignal<{ conn: DisposableBox<object> }>("connected"),
};
type FeedProps = {
  url: string | null;
  parts: readonly string[];
  partsUrl: string | null;
  conn: DisposableBox<object> | null;
};
function defineFeed(mistake: Mistake) {
  const feed = defineState<FeedProps>()
    .name("feed")
    .signals(signals)
    .variant("idle", { initial: true })
    .variant("opening", { transitional: true })
    .variant("open", { async: true })
    .build();
  const empty = { parts: [], partsUrl: null, conn: null };
  const load = (s: FeedProps, { url }: { url: string }) =>
    StateResult.transition(feed.open({ ...empty, url }), feed.opening({ ...s, url }), feed.idle(s));
  defineFlow(feed.idle, { signals: { load } });
  defineFlow(feed.open, {
    signals: {
      load,
      close: () => feed.idle({ ...empty, url: null }),
      connected: (s, { conn }) => ({ ...s, conn }),
      answer: (s, { url, parts }) => {
        if (mistake === "live") {
          s.conn?.deref();
        }
        if (mistake !== "stale" && url !== s.url) {
          return StateResult.ignored("parts of another url");
        }
        return { ...s, parts: mistake === "merge" ? [...s.parts, ...parts] : parts, partsUrl: url };
      },
    },
  });
  return feed;
}
const feeds = {
  none: defineFeed("none"),
  merge: defineFeed("merge"),
  stale: defineFeed("stale"),
  live: defineFeed("live"),
};

/** The object the walk drives: its methods assert OK, as an application's do. */
class Feed {
  readonly feed: FeedProps = { url: null, parts: [], partsUrl: null, conn: null };
  async load(url: string): Promise<void> {
    await using send = await lock(this);
    await send(signals.load({ url })).expect(ResultKind.OK).done();
  }
  async close(): Promise<void> {
    await using send = await lock(this);
    await send(signals.close()).expect(ResultKind.OK).done();
  }
  /** The url in capitals; a mistake: it throws a TypeError while no url is held. */
  title(): string {
    return (this.feed.url as string).toUpperCase();
  }
  /** A mistake: it sends after releasing its lock, which the engine refuses with a StateFlowError (SF020). */
  async closeAfterRelease(): Promise<void> {
    const send = await lock(this);
    await send[Symbol.asyncDispose]();
    send(signals.close());
  }
  /** The name of the connection's value, in capitals. */
  connName(): string | undefined {
    return (this.feed.conn?.deref() as { name: string } | undefined)?.name.toUpperCase();
  }
}
const ifUrl = <S>(f: Feed, signal: (url: string) => S) => (f.feed.url === null ? null : signal(f.feed.url));
function feedSubject(mistake: Mistake): WalkSubject<Feed> {
  return {
    build(flow) {
      const feed = new Feed();
      // An equal answer is no change, so a fact told again commits nothing unless its reducer gives something new.
      applyFlow(feed, [feeds[mistake]], () => {}, { ...flow, equalAnswers: "value" });
      return feed;
    },
    definitions: [feeds[mistake]],
    actions: {
      "load a": { call: (f) => f.load("a") },
      "load b": { call: (f) => f.load("b") },
      close: { call: (f) => f.close() },
      parts: { fact: (f) => ifUrl(f, (url) => signals.answer({ url, parts: ["p1"] })) },
      "stale parts": { fact: (f) => ifUrl(f, () => signals.answer({ url: "old", parts: ["p0"] })) },
      connected: { fact: (f) => ifUrl(f, () => signals.connected({ conn: boxed({}) })) },
    },
    invariants: { "parts are the url's": (f) => f.feed.partsUrl === null || f.feed.partsUrl === f.feed.url },
    stepTime: 0,
  };
}
const bfs = (depth: number) => ({ depth, runs: 0, runLength: 0, seed: 1 });
/** `value` itself in a DisposableBox, counting in `disposals` how often the engine disposed it. */
function boxed<T extends object>(value: T): DisposableBox<T & Disposable & { readonly disposals: number }> {
  const counted = Object.assign(value, {
    disposals: 0,
    [Symbol.dispose]: () => {
      counted.disposals += 1;
    },
  });
  return DisposableBox.of(counted);
}

it("reaches a fixed point of a correct feed, or stops at its bound, and reports states and steps", async () => {
  // Without boxes of its own per start, a sibling step after "close" from a state with a connection ends in SF028. States:
  // idle, then for each of two urls with or without parts and a connection. Steps: the first, 9 states times 6
  // actions, and 4 runs of 12.
  const report = await walk(feedSubject("none"), { depth: 8, runs: 4, runLength: 12, seed: 1 });
  expect(report).toMatchObject({ failure: null, fixedPoint: true, states: 9, steps: 103, depth: 12 });
  // The first state, then six actions on it; the three facts need a url, so on an idle feed they do nothing.
  expect(await walk(feedSubject("none"), bfs(1))).toMatchObject({
    failure: null,
    fixedPoint: false,
    states: 3,
    steps: 7,
    depth: 1,
  });
});
it("finds a planted merge by a shortest path, which reproduces it alone", async () => {
  const { failure } = await walk(feedSubject("merge"), bfs(4));
  expect(failure).toEqual({ check: "a repeated or stale fact changes nothing", path: ["load a", "parts"] });
  expect(await walkPath(feedSubject("merge"), failure?.path ?? [])).toEqual(failure);
});
it("finds a stale fact through an invariant, a live read as an engine Error, and throws that are no refusal", async () => {
  expect((await walk(feedSubject("stale"), bfs(4))).failure).toEqual({
    check: "parts are the url's",
    path: ["load a", "stale parts"],
  });
  expect((await walk(feedSubject("live"), bfs(4))).failure).toEqual({
    check: "no engine Error",
    path: ["load a", "connected", "parts"],
  });
  // "close" on an idle feed is refused (Ignored, which its expect turns into the refusal SF066) and passes. A
  // TypeError fails, and so does a StateFlowError that is no refusal.
  for (const [name, call] of [
    ["title", (f: Feed) => f.title()],
    ["close after release", (f: Feed) => f.closeAfterRelease()],
  ] as const) {
    const subject = feedSubject("none");
    subject.actions = { ...subject.actions, [name]: { call } };
    expect((await walk(subject, bfs(2))).failure).toEqual({ check: "throws only a refusal", path: [name] });
  }
});
it("fails a fact marked stale that commits when told once, and passes one the reducer ignores", async () => {
  const marked = (mistake: Mistake) => {
    const subject = feedSubject(mistake);
    subject.actions = {
      ...subject.actions,
      "stale parts": { stale: true, fact: (f) => ifUrl(f, () => signals.answer({ url: "old", parts: ["p0"] })) },
    };
    return subject;
  };
  // Unmarked, the same mistake passes this check, as its second telling gives an equal answer: an invariant finds it.
  expect((await walk(marked("stale"), bfs(4))).failure).toEqual({
    check: "a repeated or stale fact changes nothing",
    path: ["load a", "stale parts"],
  });
  expect((await walk(marked("none"), bfs(4))).failure).toBeNull();
});
it("fails a fact whose second telling commits an equal instance, in a flow that counts no equal answer", async () => {
  const subject = feedSubject("none");
  // The flow's default: only the instance a reducer was given is no change, so "parts" told again commits.
  subject.build = (flow) => {
    const feed = new Feed();
    applyFlow(feed, [feeds.none], () => {}, flow);
    return feed;
  };
  expect((await walk(subject, bfs(4))).failure).toEqual({
    check: "a repeated or stale fact changes nothing",
    path: ["load a", "parts"],
  });
});
it("finds a step that does not settle: a transition whose world never answers", async () => {
  expect((await walk(linkSubject(false, 0), bfs(2))).failure).toEqual({ check: "settles", path: ["go"] });
});
it("moves the clock stepTime after each action, so a world that answers within it is heard", async () => {
  const subject = feedSubject("none");
  // The timers each feed's flow runs on, kept by the builder for the action's own timer.
  const timers = new WeakMap<Feed, TestClock>();
  const build = subject.build;
  subject.build = (flow) => {
    const feed = build(flow);
    timers.set(feed, flow.timers);
    return feed;
  };
  subject.actions = {
    "load later": {
      call: async (f) => {
        await new Promise<void>((resolve) => timers.get(f)?.setTimeout(resolve, 100));
        await f.load("a");
      },
    },
  };
  expect(await walk({ ...subject, stepTime: 100 }, bfs(2))).toMatchObject({ failure: null, states: 2 });
  expect((await walk({ ...subject, stepTime: 99 }, bfs(2))).failure).toEqual({
    check: "settles",
    path: ["load later"],
  });
});
it("takes the same steps for the same seed, and reports a random run's failure by the path it took", async () => {
  const options = { depth: 0, runs: 20, runLength: 6, seed: 3 };
  const report = await walk(feedSubject("stale"), options);
  expect(await walk(feedSubject("stale"), options)).toEqual(report);
  // The seed is taken as ToUint32 takes it, and the report gives it so.
  expect(await walk(feedSubject("stale"), { ...options, seed: 3.5 + 2 ** 32 })).toEqual(report);
  expect(report.failure?.check).toBe("parts are the url's");
  expect(report.failure?.path.at(-1)).toBe("stale parts");
  expect(await walkPath(feedSubject("stale"), report.failure?.path ?? [])).toEqual(report.failure);
});
it("walks the examples' session, whose producers are an Items of nested states, to a fixed point", async () => {
  const { open, addProducer, removeProducer, close } = media[SIGNALS];
  const subject: WalkSubject<{ media: Infer<typeof media> }> = {
    build(flow) {
      const session = { media: { transport: transport.closed({ socket: null }), producers: producer.items() } };
      applyFlow(session, [media], () => {}, flow);
      return session;
    },
    definitions: [media],
    actions: {
      // told again after an attempt that failed, an opening starts again: a command, sent once from a call
      open: {
        call: async (s) => {
          await using send = await lock(s);
          await send(open()).done();
        },
      },
      "add cam": { fact: () => addProducer({ key: "cam", track: Box.of({ id: "cam" }) }) },
      // told again, a removal commits a new collection: a command, sent once from a call
      "remove cam": {
        call: async (s) => {
          await using send = await lock(s);
          await send(removeProducer({ key: "cam" })).done();
        },
      },
      close: { fact: () => close() },
    },
    samples: { facts: {}, outcomes: { opened: { socket: Box.of({}) }, created: { producer: Box.of({}) } } },
    invariants: { "no producer while idle": (s) => stateVar(s.media) === media.active || s.media.producers.size === 0 },
    stepTime: 0,
  };
  // Four states at rest: idle, active with no producer, active with cam, and active with cam failed by its deadline.
  // The other 43 have a call held (the transport's opening, a producer's creation), each with the actions that wait
  // behind it, by name. The farthest is 7 moves from the first.
  expect(await walk(subject, bfs(8))).toMatchObject({ failure: null, fixedPoint: true, states: 47 });
});

// A list of tracks: a keyed set of nested states, each holding the world's source in a DisposableBox, which its parser
// requires.
const listSignals = {
  add: defineSignal<{ id: string; source: DisposableBox<object> }>("add"),
  remove: defineSignal<{ id: string }>("remove"),
};
const track = defineState<{ id: string; source: DisposableBox<object> }>()
  .name("track")
  .parser((props) => {
    const { id, source } = props as { id: string; source: unknown };
    if (!(source instanceof DisposableBox)) {
      throw new TypeError("a track's source is a DisposableBox");
    }
    return { id, source };
  })
  .signals({})
  .variant("on", { initial: true })
  .build();
const list = defineState<{ tracks: Items<typeof track> }>()
  .name("list")
  .holds({ tracks: track })
  .signals(listSignals)
  .variant("on", { initial: true })
  .build();
// A track that is there, or one that is gone, is a fact: told again, its reducer ignores it.
defineFlow(list.on, {
  signals: {
    add: (s, { id, source }) =>
      s.tracks.has(id) ? StateResult.ignored("held") : { ...s, tracks: s.tracks.with(track.on({ id, source })) },
    remove: (s, { id }) =>
      s.tracks.has(id) ? { ...s, tracks: s.tracks.without(id) } : StateResult.ignored("not held"),
  },
});
it("walks a keyed set of nested states that hold DisposableBoxes", async () => {
  const subject: WalkSubject<{ list: Infer<typeof list> }> = {
    build(flow) {
      const target = { list: { tracks: track.items({ key: (t) => t.id }) } };
      applyFlow(target, [list], () => {}, flow);
      return target;
    },
    definitions: [list, track],
    actions: {
      "add a": { fact: () => listSignals.add({ id: "a", source: boxed({}) }) },
      "add b": { fact: () => listSignals.add({ id: "b", source: boxed({}) }) },
      "remove a": { fact: () => listSignals.remove({ id: "a" }) },
    },
    invariants: {},
    stepTime: 0,
  };
  // none, a, b, a then b, b then a: an Items keeps its order
  expect(await walk(subject, bfs(3))).toMatchObject({ failure: null, fixedPoint: true, states: 5 });
});
it("gives a method that reads a box's value what the fact put in it, in every object started from it", async () => {
  const subject = feedSubject("none");
  subject.actions = {
    "load a": subject.actions["load a"],
    "connected x": { fact: (f) => ifUrl(f, () => signals.connected({ conn: boxed({ name: "x" }) })) },
    "conn name": { call: (f) => f.connName() },
  };
  expect(await walk(subject, bfs(3))).toMatchObject({ failure: null, states: 3 });
});
it("never disposes a value a step started with, when the step's object drops it", async () => {
  const conn = boxed({});
  const subject = feedSubject("none");
  subject.actions = {
    "load a": subject.actions["load a"],
    connected: { fact: (f) => ifUrl(f, () => signals.connected({ conn })) },
    close: subject.actions.close,
  };
  // "close" drops the connection its step started with, and the engine disposes what a state drops.
  expect(await walk(subject, bfs(3))).toMatchObject({ failure: null, states: 3 });
  expect(conn.deref().disposals).toBe(0);
});
it("sees only its own objects' steps while another walk runs", async () => {
  const [none, live] = await Promise.all([walk(feedSubject("none"), bfs(4)), walk(feedSubject("live"), bfs(4))]);
  expect(none.failure).toBeNull();
  expect(live.failure?.check).toBe("no engine Error");
});
it("reports a throw of a fact's function or of an invariant as a failure with its path", async () => {
  const subject = feedSubject("none");
  subject.actions = { ...subject.actions, "bad fact": { fact: (f) => ifUrl(f, () => JSON.parse("{")) } };
  const check = "nothing throws outside the action";
  const fact = await walk(subject, bfs(3));
  expect(fact.failure).toEqual({ check, path: ["load a", "bad fact"] });
  expect(await walkPath(subject, fact.failure?.path ?? [])).toEqual(fact.failure);
  const invariant = feedSubject("none");
  invariant.invariants = { "url in capitals": (f) => f.title() !== "" };
  expect((await walk(invariant, bfs(2))).failure).toEqual({ check, path: [] });
});
it("walks a subject with no actions, random runs included", async () => {
  const subject = { ...feedSubject("none"), actions: {} };
  expect(await walk(subject, { depth: 3, runs: 2, runLength: 2, seed: 1 })).toMatchObject({
    failure: null,
    fixedPoint: true,
    states: 1,
    steps: 1,
  });
});
it("gives a boxed value's own keys and array-ness to a method that reads them", async () => {
  const subject = feedSubject("none");
  subject.actions = {
    "load a": subject.actions["load a"],
    "connected list": { fact: (f) => ifUrl(f, () => signals.connected({ conn: boxed(["a", "b"]) })) },
    "read list": {
      call: (f) => {
        const list = f.feed.conn?.deref();
        if (list !== undefined && !(Array.isArray(list) && JSON.stringify(list) === '["a","b"]')) {
          throw new TypeError("the list lost its elements");
        }
      },
    },
  };
  expect(await walk(subject, bfs(3))).toMatchObject({ failure: null, states: 3 });
});
it("runs a boxed value's method that reads a private field of its class, the same method on every read", async () => {
  class Named {
    readonly #name: string;
    constructor(name: string) {
      this.#name = name;
    }
    nameOf(): string {
      return this.#name;
    }
  }
  const subject = feedSubject("none");
  subject.actions = {
    "load a": subject.actions["load a"],
    "connected named": { fact: (f) => ifUrl(f, () => signals.connected({ conn: boxed(new Named("x")) })) },
    "read name": {
      call: (f) => {
        // Two reads of the method, as a listener added with one and removed with the other.
        const added = (f.feed.conn?.deref() as Named | undefined)?.nameOf;
        const removed = (f.feed.conn?.deref() as Named | undefined)?.nameOf;
        if (added !== removed) {
          throw new TypeError("a method read twice is two functions");
        }
        return (f.feed.conn?.deref() as Named | undefined)?.nameOf();
      },
    },
  };
  expect(await walk(subject, bfs(3))).toMatchObject({ failure: null, states: 3 });
});
// A link whose go declares a transition into up, within the default 500 ms; its connect is the world. connect declares
// no outcome: a dummy left open with nothing to move by keeps its transition pending, a world that never answers. With
// an outcome, the walk would hold the call and answer it.
const go = defineSignal("go");
const link = defineState<{ n: number }>()
  .name("link")
  .signals({ go })
  .variant("down", { initial: true })
  .variant("connecting", { transitional: true })
  .variant("up", { async: true })
  .build();
defineFlow(link.down, { signals: { go: (l) => StateResult.transition(link.up(l), link.connecting(l), link.down(l)) } });
const linkUp = defineFlow(link.up, {
  handlers: { connect: { on: "transition", args: () => ({}), outcomes: {} } },
});
/** A subject of the link on its dummies, whose connect throws when `throws` and otherwise never answers. */
function linkSubject(throws: boolean, stepTime: number): WalkSubject<{ link: Infer<typeof link> }> {
  return {
    build(flow) {
      const target = { link: { n: 0 } };
      applyFlow(target, [link], () => {}, flow);
      const world = dummies(target);
      if (throws) {
        world.answer(linkUp.connect, () => {
          throw new Error("network down");
        });
      }
      return target;
    },
    definitions: [link],
    actions: {
      go: {
        call: async (t) => {
          await using send = await lock(t);
          await send(go()).done();
        },
      },
    },
    invariants: {},
    stepTime,
  };
}
it("takes a world's failure, a timeout included, as the application's path, not an engine Error", async () => {
  for (const throws of [false, true]) {
    expect((await walk(linkSubject(throws, 500), bfs(2))).failure, String(throws)).toBeNull();
  }
});

it("stands in for every declared handler of the objects it builds: no implementation runs", async () => {
  const go = defineSignal("go");
  const job = defineState<{ n: number }>()
    .name("job")
    .signals({ go })
    .variant("idle", { initial: true })
    .variant("waiting", { transitional: true })
    .variant("done", { async: true })
    .build();
  defineFlow(job.idle, { signals: { go: (s) => StateResult.transition(job.done(s), job.waiting(s), job.idle(s)) } });
  const jobDone = defineFlow(job.done, {
    handlers: { work: { on: "transition", args: () => ({}), outcomes: { did: ok() } } },
  });
  const world: string[] = [];
  const subject: WalkSubject<{ job: Infer<typeof job> }> = {
    build(flow) {
      const target = { job: { n: 0 } };
      applyFlow(
        target,
        [job],
        (sm) =>
          sm.implement(jobDone.work, async (_args, { answer }) => {
            world.push("work");
            return answer.did();
          }),
        flow,
      );
      return target;
    },
    definitions: [job],
    actions: {
      go: {
        call: async (t) => {
          await using send = await lock(t);
          await send(go()).done();
        },
      },
    },
    samples: { facts: {}, outcomes: { did: undefined } },
    invariants: {},
    stepTime: 0,
  };
  // idle; waiting with go running, once however often go was sent; done, once the walk answered the work's held call
  expect(await walk(subject, bfs(2))).toMatchObject({ failure: null, states: 3 });
  expect(world).toEqual([]);
});

it("answers the handlers its subject scripts through dummies: a scripted answer folds, and an unscripted call is the walk's to answer with its sample", async () => {
  const go = defineSignal("go");
  const job = defineState<{ n: number }>()
    .name("job")
    .signals({ go })
    .variant("idle", { initial: true })
    .variant("waiting", { transitional: true })
    .variant("done", { async: true })
    .build();
  defineFlow(job.idle, { signals: { go: (s) => StateResult.transition(job.done(s), job.waiting(s), job.idle(s)) } });
  const jobDone = defineFlow(job.done, {
    handlers: {
      work: {
        on: "transition",
        args: () => ({}),
        outcomes: { did: ok<{ v: number }>().row((s, { v }) => ({ ...s, n: v })) },
      },
    },
  });
  const subjectOf = (scripted: boolean): WalkSubject<{ job: Infer<typeof job> }> => ({
    build(flow) {
      const target = { job: { n: 0 } };
      applyFlow(target, [job], () => {}, flow);
      const stub = dummies(target);
      if (scripted) {
        stub.answer(jobDone.work, (_args, answer) => answer.did({ v: 7 }));
      }
      return target;
    },
    definitions: [job],
    actions: {
      go: {
        call: async (t) => {
          await using send = await lock(t);
          await send(go()).done();
        },
      },
    },
    samples: { facts: {}, outcomes: { did: { v: 7 } } },
    invariants: { "done holds the work's answer": (t) => String(stateVar(t.job)) !== "job.done" || t.job.n === 7 },
    stepTime: 0,
  });
  expect(await walk(subjectOf(true), bfs(2))).toMatchObject({ failure: null, states: 2 });
  // idle; waiting with go running, once however often go was sent; done with the sample's 7
  expect(await walk(subjectOf(false), bfs(2))).toMatchObject({ failure: null, states: 3 });
});

// A task whose failed end reads the refusal's data, which a refusal with no data lacks, and whose poke is a muted
// dispatch of a signal the reducer throws on.
const taskSignals = { run: defineSignal("run"), poke: defineSignal("poke") };
const task = defineState<{ why: string | null }>()
  .name("task")
  .signals(taskSignals)
  .variant("idle", { initial: true })
  .variant("busy", { transitional: true })
  .variant("done", { async: true })
  .variant("failed")
  .build();
defineFlow(task.idle, {
  signals: {
    run: (s) => StateResult.transition(task.done(s), task.busy(s), task.failed(s)),
    poke: () => {
      throw new Error("poked");
    },
  },
});
const taskDone = defineFlow(task.done, {
  handlers: { work: { on: "transition", args: () => ({}), outcomes: { refused: rejected() } } },
});
defineFlow(task.failed, {
  failure: (s, { data }) => ({ ...s, why: (data as { why: string }).why.toUpperCase() }),
});
it("sees a reducer that throws on a dummy's refusal, and a muted dispatch whose reducer throws", async () => {
  const subject: WalkSubject<{ task: Infer<typeof task> }> = {
    build(flow) {
      const target = { task: { why: null } };
      applyFlow(target, [task], () => {}, flow);
      dummies(target).answer(taskDone.work, (_args, answer) => answer.refused());
      return target;
    },
    definitions: [task],
    samples: { facts: {}, outcomes: { refused: undefined } },
    actions: {
      run: {
        call: async (t) => {
          await using send = await lock(t);
          await send(taskSignals.run()).done();
        },
      },
    },
    invariants: {},
    stepTime: 0,
  };
  // The world refused and gave no Error: the step's Error is the failed end's reducer's own.
  expect((await walk(subject, bfs(1))).failure).toEqual({ check: "no engine Error", path: ["run"] });
  // A muted dispatch writes no log entry; its step's end is told all the same.
  subject.actions = { poke: { call: (t) => dispatch(t, taskSignals.poke(), { mute: true }) } };
  expect((await walk(subject, bfs(1))).failure).toEqual({ check: "no engine Error", path: ["poke"] });
});

// A lamp that, plugged in, warms in the background until it lights, burns out, or goes cold after a second; meanwhile
// a bulb may be fitted. The mains and the fitting are facts the world reports; the fitting carries the bulb in plain
// data. `flicker` has no row, so it changes nothing.
const plug = defineSignal("plug");
const lampFacts = {
  mains: defineFact<{ volts: number }>("mains"),
  fitted: defineFact<{ fit: { bulb: DisposableBox<object> } }>("fitted"),
};
const lamp = defineState<{ volts: number; lumens: number; bulb: DisposableBox<object> | null }>()
  .name("lamp")
  .signals({ plug })
  .facts(lampFacts)
  .variant("off", { initial: true })
  .variant("warming")
  .variant("on")
  .variant("broken")
  .build();
defineFlow(lamp.off, {
  signals: { plug: (s) => lamp.warming(s) },
  facts: { mains: (s, { volts }) => ({ ...s, volts }) },
});
defineFlow(lamp.warming, {
  facts: { fitted: (s, { fit }) => ({ ...s, bulb: fit.bulb }) },
  handlers: {
    warm: {
      on: "background",
      args: () => ({}),
      outcomes: {
        lit: ok<{ lumens: number }>().row((s, { lumens }) => lamp.on({ ...s, lumens })),
        // The bulb is dropped, and the engine disposes what a state drops.
        burnt: rejected().row((s) => lamp.broken({ ...s, bulb: null })),
        cold: timedOut(1000).row((s) => lamp.off(s)),
        shorted: threw().row((s) => lamp.broken(s)),
        flicker: ok(),
      },
    },
  },
});
const lampSamples = {
  facts: { mains: { volts: 230 }, fitted: { fit: { bulb: standInBox<object>("bulb") } } },
  outcomes: { lit: { lumens: 800 }, burnt: undefined },
};
function lampSubject(samples: WalkSamples | undefined, withDummies = false): WalkSubject<{ lamp: Infer<typeof lamp> }> {
  return {
    build(flow) {
      const target = { lamp: { volts: 0, lumens: 0, bulb: null } };
      applyFlow(target, [lamp], () => {}, { ...flow, equalAnswers: "value" });
      if (withDummies) {
        dummies(target);
      }
      return target;
    },
    definitions: [lamp],
    actions: {
      plug: {
        // done() waits for the fold of the background handler its send started: awaited with the lock released, so the
        // lamp takes facts while it warms.
        call: async (t) => {
          const send = await lock(t);
          const done = send(plug()).done();
          await send[Symbol.asyncDispose]();
          await done;
        },
      },
    },
    samples,
    invariants: {
      "a lit lamp gives the lumens lit gave": (t) => String(stateVar(t.lamp)) !== "lamp.on" || t.lamp.lumens === 800,
    },
    stepTime: 0,
  };
}

it("refuses to start while a fact or a background outcome it moves by has no sample, naming each, a timedOut, a threw and an outcome with no row needing none", async () => {
  let builds = 0;
  const subject = lampSubject({ facts: { mains: { volts: 230 } }, outcomes: { burnt: undefined } });
  const build = subject.build;
  subject.build = (flow) => {
    builds += 1;
    return build(flow);
  };
  const refusal = "walk: the subject gives no sample for the fact fitted, the outcome lit";
  await expect(walk(subject, bfs(2))).rejects.toThrow(refusal);
  await expect(walkPath(subject, [])).rejects.toThrow(refusal);
  expect(builds).toBe(0);
});

it("moves by each fact a current variant has a row for, and by each outcome of an open background call that has a row, a timedOut by the clock", async () => {
  // The steps counted: the first state, then from off plug and mains (fitted has no row there); at depth 2, from
  // warming with the call open, plug, fitted and the answers lit, burnt, cold and shorted (flicker has no row, and
  // mains none in warming), then plug and mains from off at 230.
  expect(await walk(lampSubject(lampSamples), bfs(1))).toMatchObject({ failure: null, steps: 3 });
  expect(await walk(lampSubject(lampSamples), bfs(2))).toMatchObject({ failure: null, steps: 11 });
});

it("moves by a background handler's threw by failing its held call, with no sample, and the engine answers the threw; on dummies too", async () => {
  for (const withDummies of [false, true]) {
    const subject = lampSubject(lampSamples, withDummies);
    subject.invariants = { "never broken": (t) => String(stateVar(t.lamp)) !== "lamp.broken" };
    const path = ["plug", "lamp.warming.warm:shorted at lamp"];
    expect(await walkPath(subject, path), String(withDummies)).toEqual({ check: "never broken", path });
  }
});

it("names an answer by its handler, outcome and node, and replays a path through it alone", async () => {
  const subject = lampSubject(lampSamples);
  subject.invariants = { "never broken": (t) => String(stateVar(t.lamp)) !== "lamp.broken" };
  const { failure } = await walk(subject, bfs(3));
  expect(failure).toEqual({ check: "never broken", path: ["plug", "lamp.warming.warm:burnt at lamp"] });
  expect(await walkPath(subject, failure?.path ?? [])).toEqual(failure);
});

it("tells each DisposableBox of a sample, at any depth of its plain data, in a box of its own each time, so a state that drops it disposes nothing of the sample", async () => {
  // plug, fitted, burnt drops the bulb; a later step takes plug and fitted again and lights the lamp with the bulb.
  expect(await walk(lampSubject(lampSamples), bfs(3))).toMatchObject({ failure: null });
  expect(lampSamples.facts.fitted.fit.bulb.deref().disposals).toBe(0);
});

it("tells apart a state where a call is open by its print, its open calls and its running actions, so it reaches a fixed point", async () => {
  // plug from warming changes nothing while the first plug still waits for the fold, and reaches the same state.
  expect(await walk(lampSubject(lampSamples), bfs(12))).toMatchObject({ failure: null, fixedPoint: true });
});

it("answers a background outcome that only another state has a row for, and asks a sample for it", async () => {
  // The heater's own declaration has no row for hot; the alarm takes it under takes, as a row takes another state's
  // outcome.
  const start = defineSignal("start");
  const heater = defineState<{ n: number }>()
    .name("heater")
    .signals({ start })
    .variant("idle", { initial: true })
    .variant("warming")
    .build();
  const alarm = defineState<{ n: number }>()
    .name("alarm")
    .variant("quiet", { initial: true })
    .variant("ringing")
    .build();
  defineFlow(heater.idle, { signals: { start: (s) => heater.warming(s) } });
  const heaterWarming = defineFlow(heater.warming, {
    handlers: { warm: { on: "background", args: () => ({}), outcomes: { hot: ok() } } },
  });
  defineFlow(alarm.quiet, { takes: [{ from: () => [heaterWarming.warm], rows: { hot: (s) => alarm.ringing(s) } }] });
  const subject: WalkSubject<{ heater: Infer<typeof heater>; alarm: Infer<typeof alarm> }> = {
    build(flow) {
      const target = { heater: { n: 0 }, alarm: { n: 0 } };
      applyFlow(target, [heater, alarm], () => {}, flow);
      return target;
    },
    definitions: [heater, alarm],
    actions: {
      start: {
        call: async (t) => {
          await using send = await lock(t);
          await send(start()).expect(ResultKind.OK);
        },
      },
    },
    samples: { facts: {}, outcomes: { hot: undefined } },
    invariants: { "the alarm stays quiet": (t) => String(stateVar(t.alarm)) === "alarm.quiet" },
    stepTime: 0,
  };
  const { failure } = await walk(subject, bfs(3));
  expect(failure).toEqual({ check: "the alarm stays quiet", path: ["start", "heater.warming.warm:hot at heater"] });
  expect(await walkPath(subject, failure?.path ?? [])).toEqual(failure);
  await expect(walk({ ...subject, samples: { facts: {}, outcomes: {} } }, bfs(3))).rejects.toThrow(
    "walk: the subject gives no sample for the outcome hot",
  );
});

it("moves by each outcome of a background handler declared in a flow whose declaration carries its row, by the handler's id, and runs the rows that take it under takes", async () => {
  // open moves the microphone to live, whose openStream's call stays open. From live the walk moves by open, by the
  // fact streamEnded and by openStream's four outcomes, in order; gotStream, the first, also has the meter measure.
  const subject: WalkSubject<{ microphone: Infer<typeof microphoneState>; meter: Infer<typeof meterState> }> = {
    build(flow) {
      const target = {
        microphone: { constraints: false, stream: null, fallback: false, enabled: true, error: null },
        meter: { fallback: false },
      };
      applyFlow(target, [microphoneState, meterState], () => {}, flow);
      return target;
    },
    definitions: [microphoneState, meterState],
    actions: {
      open: {
        call: async (t) => {
          await using send = await lock(t);
          await send(microphoneSignals.open({ constraints: true })).expect(ResultKind.OK);
        },
      },
    },
    samples: {
      facts: { streamEnded: { stream: standInBox("an ended stream") } },
      outcomes: {
        gotStream: { stream: standInBox("a stream") },
        gotFallbackStream: { stream: standInBox("a fallback stream") },
        nothingAsked: undefined,
        refused: { name: "NotAllowedError" },
      },
    },
    invariants: { "the meter stays idle": (t) => String(stateVar(t.meter)) === "meter.idle" },
    stepTime: 0,
  };
  const { failure } = await walk(subject, bfs(3));
  expect(failure).toEqual({
    check: "the meter stays idle",
    path: ["open", "microphone.live.openStream:gotStream at microphone"],
  });
  expect(await walkPath(subject, failure?.path ?? [])).toEqual(failure);
  await expect(
    walk({ ...subject, samples: { facts: subject.samples?.facts ?? {}, outcomes: {} } }, bfs(3)),
  ).rejects.toThrow(
    "walk: the subject gives no sample for the outcome gotStream, the outcome gotFallbackStream, the outcome nothingAsked, the outcome refused",
  );
});

it("answers a background outcome declared in a flow with no row of its own that another state takes under takes, and asks a sample for it", async () => {
  // The heater's warm declares hot bare; the alarm takes it by warm's ref.
  const start = defineSignal("start");
  const heater = defineState<{ n: number }>()
    .name("heater")
    .signals({ start })
    .variant("idle", { initial: true })
    .variant("warming")
    .build();
  const alarm = defineState<{ n: number }>()
    .name("alarm")
    .variant("quiet", { initial: true })
    .variant("ringing")
    .build();
  defineFlow(heater.idle, { signals: { start: (s) => heater.warming(s) } });
  const heaterWarming = defineFlow(heater.warming, {
    handlers: { warm: { on: "background", args: () => ({}), outcomes: { hot: ok() } } },
  });
  defineFlow(alarm.quiet, { takes: [{ from: () => [heaterWarming.warm], rows: { hot: (s) => alarm.ringing(s) } }] });
  const subject: WalkSubject<{ heater: Infer<typeof heater>; alarm: Infer<typeof alarm> }> = {
    build(flow) {
      const target = { heater: { n: 0 }, alarm: { n: 0 } };
      applyFlow(target, [heater, alarm], () => {}, flow);
      return target;
    },
    definitions: [heater, alarm],
    actions: {
      start: {
        call: async (t) => {
          await using send = await lock(t);
          await send(start()).expect(ResultKind.OK);
        },
      },
    },
    samples: { facts: {}, outcomes: { hot: undefined } },
    invariants: { "the alarm stays quiet": (t) => String(stateVar(t.alarm)) === "alarm.quiet" },
    stepTime: 0,
  };
  const { failure } = await walk(subject, bfs(3));
  expect(failure).toEqual({ check: "the alarm stays quiet", path: ["start", "heater.warming.warm:hot at heater"] });
  expect(await walkPath(subject, failure?.path ?? [])).toEqual(failure);
  await expect(walk({ ...subject, samples: { facts: {}, outcomes: {} } }, bfs(3))).rejects.toThrow(
    "walk: the subject gives no sample for the outcome hot",
  );
});

it("answers no background outcome that only another variant of the handler's own state has a row for", async () => {
  // Both variants declare poll; only live's tick has a row. paused's poll stays unanswered, as the engine runs a row of
  // the handler that answered only: pause reaches paused, and nothing more.
  const go = defineSignal("go");
  const pause = defineSignal("pause");
  const meter = defineState<{ n: number }>()
    .name("meter")
    .signals({ go, pause })
    .variant("live", { initial: true })
    .variant("paused")
    .build();
  defineFlow(meter.live, {
    signals: { pause: (m) => meter.paused(m) },
    handlers: {
      poll: { on: "background", args: () => ({}), outcomes: { tick: ok().row((m) => ({ n: m.n + 1 })) } },
    },
  });
  defineFlow(meter.paused, {
    signals: { go: (m) => meter.live(m) },
    handlers: { poll: { on: "background", args: () => ({}), outcomes: { tick: ok() } } },
  });
  const subject: WalkSubject<{ meter: Infer<typeof meter> }> = {
    build(flow) {
      const target = { meter: { n: 0 } };
      applyFlow(target, [meter], () => {}, flow);
      return target;
    },
    definitions: [meter],
    actions: {
      pause: {
        call: async (t) => {
          await using send = await lock(t);
          await send(pause()).expect(ResultKind.OK);
        },
      },
    },
    samples: { facts: {}, outcomes: { tick: undefined } },
    invariants: {},
    stepTime: 0,
  };
  // The first state, live at rest, and paused.
  expect(await walk(subject, bfs(3))).toMatchObject({ failure: null, fixedPoint: true, states: 2 });
});

it("takes an action named as a declared fact as that fact's move: no move of its own, no sample, and a path that fails alike", async () => {
  const subject = lampSubject({ facts: { fitted: lampSamples.facts.fitted }, outcomes: lampSamples.outcomes });
  subject.actions = { ...subject.actions, mains: { fact: () => lampFacts.mains({ volts: 110 }) } };
  // The first state, then plug and mains, one move by that name.
  expect(await walk(subject, bfs(1))).toMatchObject({ failure: null, steps: 3 });
  subject.invariants = { "never 110 volts": (t) => t.lamp.volts !== 110 };
  const { failure } = await walk(subject, bfs(2));
  expect(failure).toEqual({ check: "never 110 volts", path: ["mains"] });
  expect(await walkPath(subject, failure?.path ?? [])).toEqual(failure);
});

// A desk that holds a bulb, a nested state, or none: fit puts in a bulb that warms in the background, unfit takes it
// out. flick is a fact of the bulb's.
const deskSignals = { fit: defineSignal("fit"), unfit: defineSignal("unfit") };
const bulb = defineState<{ flickered: boolean }>()
  .name("bulb")
  .facts({ flick: defineFact("flick") })
  .variant("warming", { initial: true })
  .variant("on")
  .build();
defineFlow(bulb.warming, {
  facts: { flick: (b) => ({ ...b, flickered: true }) },
  handlers: { warm: { on: "background", args: () => ({}), outcomes: { lit: ok().row((b) => bulb.on(b)) } } },
});
const desk = defineState<{ bulb: InstanceOf<typeof bulb> | null }>()
  .name("desk")
  .signals(deskSignals)
  .holds({ bulb })
  .variant("on", { initial: true })
  .build();
defineFlow(desk.on, {
  signals: {
    fit: (d) => (d.bulb === null ? { ...d, bulb: bulb.warming({ flickered: false }) } : StateResult.ignored("a bulb")),
    unfit: (d) => (d.bulb === null ? StateResult.ignored("no bulb") : { ...d, bulb: null }),
  },
});
function deskSubject(withDummies: boolean, samples: WalkSamples): WalkSubject<{ desk: Infer<typeof desk> }> {
  // Awaits done() with the lock released, as the lamp's plug does, so the desk takes facts while the bulb warms.
  const sendAndRelease = (signal: () => Signal) => async (t: { desk: Infer<typeof desk> }) => {
    const send = await lock(t);
    const done = send(signal()).done();
    await send[Symbol.asyncDispose]();
    await done;
  };
  return {
    build(flow) {
      const target = { desk: { bulb: null } };
      applyFlow(target, [desk], () => {}, { ...flow, equalAnswers: "value" });
      if (withDummies) {
        dummies(target);
      }
      return target;
    },
    definitions: [desk],
    actions: { fit: { call: sendAndRelease(deskSignals.fit) }, unfit: { call: sendAndRelease(deskSignals.unfit) } },
    samples,
    invariants: {},
    stepTime: 0,
  };
}

it("moves by no fact and answers no call of a node that is empty or becomes empty", async () => {
  // From the empty desk, fit and unfit alone: no flick, as no bulb is there. From the warming bulb, whose call is open,
  // fit, unfit, flick and lit. unfit drops the call, and the desk it leaves is the empty desk again, with no call open.
  // States: empty, warming, warming flickered, on.
  const samples = { facts: { flick: undefined }, outcomes: { lit: undefined } };
  expect(await walk(deskSubject(false, samples), bfs(2))).toMatchObject({ failure: null, states: 4, steps: 7 });
});

it("asks for its samples while the subject's dummies stand in, though it answers none of their calls", async () => {
  // The walk checks the samples from the definitions, before it builds the object that gets its dummies.
  await expect(walk(deskSubject(true, { facts: {}, outcomes: {} }), bfs(2))).rejects.toThrow(
    "walk: the subject gives no sample for the fact flick, the outcome lit",
  );
});

it("moves by the answer of each state a prop may hold, when they share a background outcome's name, and asks one sample of it", async () => {
  // A player whose driver is a webrtc or an hls driver: each loads in the background and answers loaded, which its own
  // row takes into ready. useWebrtc and useHls put in a driver of that kind.
  const loads = <N extends string>(name: N) => {
    const driver = defineState<{ label: string }>()
      .name(name)
      .variant("loading", { initial: true })
      .variant("ready")
      .build();
    defineFlow(driver.loading, {
      handlers: {
        fetch: {
          on: "background",
          args: () => ({}),
          outcomes: { loaded: ok<{ label: string }>().row((_d, { label }) => driver.ready({ label })) },
        },
      },
    });
    return driver;
  };
  const webrtc = loads("webrtc");
  const hls = loads("hls");
  const useWebrtc = defineSignal("useWebrtc");
  const useHls = defineSignal("useHls");
  const player = defineState<{ driver: InstanceOf<typeof webrtc> | InstanceOf<typeof hls> | null }>()
    .name("player")
    .signals({ useWebrtc, useHls })
    .holds({ driver: [webrtc, hls] })
    .variant("on", { initial: true })
    .build();
  defineFlow(player.on, {
    signals: {
      useWebrtc: () => ({ driver: webrtc.loading({ label: "" }) }),
      useHls: () => ({ driver: hls.loading({ label: "" }) }),
    },
  });
  const sendAndRelease = (signal: () => Signal) => async (t: { player: Infer<typeof player> }) => {
    const send = await lock(t);
    const done = send(signal()).done();
    await send[Symbol.asyncDispose]();
    await done;
  };
  const subject = (readyKind: string): WalkSubject<{ player: Infer<typeof player> }> => ({
    build(flow) {
      const target = { player: { driver: null } };
      applyFlow(target, [player], () => {}, flow);
      return target;
    },
    definitions: [player],
    actions: { useWebrtc: { call: sendAndRelease(useWebrtc) }, useHls: { call: sendAndRelease(useHls) } },
    samples: { facts: {}, outcomes: { loaded: { label: "720p" } } },
    // It fails once that kind of driver is ready: the failure's path shows the walk answered its loaded.
    invariants: {
      [`no ${readyKind} driver is ready`]: (t) => String(t.player.driver) !== `${readyKind}.ready(label=720p)`,
    },
    stepTime: 0,
  });

  for (const kind of ["webrtc", "hls"]) {
    const { failure } = await walk(subject(kind), bfs(3));
    const use = kind === "webrtc" ? "useWebrtc" : "useHls";
    expect(failure).toEqual({
      check: `no ${kind} driver is ready`,
      path: [use, `${kind}.loading.fetch:loaded at player.driver`],
    });
  }
  await expect(walk({ ...subject("hls"), samples: { facts: {}, outcomes: {} } }, bfs(3))).rejects.toThrow(
    /^walk: the subject gives no sample for the outcome loaded$/,
  );
});

it("on dummies, moves by each outcome of an unscripted background handler that a row takes, as with no stand-in", async () => {
  // The same steps as with no stand-in: the walk holds the call the dummy leaves open.
  expect(await walk(lampSubject(lampSamples, true), bfs(2))).toMatchObject({ failure: null, steps: 11 });
  const subject = lampSubject(lampSamples, true);
  subject.invariants = { "never broken": (t) => String(stateVar(t.lamp)) !== "lamp.broken" };
  expect((await walk(subject, bfs(3))).failure).toEqual({
    check: "never broken",
    path: ["plug", "lamp.warming.warm:burnt at lamp"],
  });
});

// A phone whose dial declares a transition into connected. Its call, the transition handler, is the world: answered
// puts in the line, busy ends the transition in its failed state, hungUp. hangUp, sent as an abort, ends the dialing.
const dial = defineSignal("dial");
const hangUp = defineSignal("hangUp");
const phone = defineState<{ line: number }>()
  .name("phone")
  .signals({ dial, hangUp })
  .variant("idle", { initial: true })
  .variant("dialing", { transitional: true })
  .variant("connected", { async: true })
  .variant("hungUp")
  .build();
defineFlow(phone.idle, {
  signals: { dial: (p) => StateResult.transition(phone.connected(p), phone.dialing(p), phone.hungUp(p)) },
});
defineFlow(phone.dialing, { signals: { hangUp: (p) => phone.idle(p) } });
const phoneConnected = defineFlow(phone.connected, {
  handlers: {
    call: {
      on: "transition",
      args: () => ({}),
      outcomes: { answered: ok<{ line: number }>().row((p, { line }) => ({ ...p, line })), busy: rejected() },
    },
  },
});
const phoneSamples = { facts: {}, outcomes: { answered: { line: 7 }, busy: undefined } };
/**
 * A subject of the phone: with no stand-in of its own ("none"), on its dummies ("dummies"), or on dummies that script
 * call to answer line 3 ("scripted").
 */
function phoneSubject(
  world: "none" | "dummies" | "scripted",
  samples: WalkSamples = phoneSamples,
): WalkSubject<{ phone: Infer<typeof phone> }> {
  return {
    build(flow) {
      const target = { phone: { line: 0 } };
      applyFlow(target, [phone], () => {}, flow);
      if (world !== "none") {
        const stub = dummies(target);
        if (world === "scripted") {
          stub.answer(phoneConnected.call, (_args, answer) => answer.answered({ line: 3 }));
        }
      }
      return target;
    },
    definitions: [phone],
    actions: {
      dial: {
        call: async (t) => {
          await using send = await lock(t);
          await send(dial()).done();
        },
      },
    },
    samples,
    invariants: {},
    stepTime: 0,
  };
}
/** An invariant that fails once the phone is in `variant`. */
const never = (variant: string) => ({
  [`never ${variant}`]: (t: { phone: Infer<typeof phone> }) => String(stateVar(t.phone)) !== `phone.${variant}`,
});
/** Checks that a walk of the phone on `world` reaches the pending transition and each of its ends, by these paths. */
async function expectEachEnd(world: "none" | "dummies"): Promise<void> {
  for (const [variant, path] of [
    ["dialing", ["dial"]],
    ["connected", ["dial", "phone.connected.call:answered at phone"]],
    ["hungUp", ["dial", "phone.connected.call:busy at phone"]],
  ] as const) {
    const subject = { ...phoneSubject(world), invariants: never(variant) };
    expect((await walk(subject, bfs(2))).failure, variant).toEqual({ check: `never ${variant}`, path });
  }
}

it("holds a transition handler's call and moves by each outcome it declares: the transition pending, its next state by ok and its failed state by rejected", async () => {
  await expectEachEnd("none");
});

it("on dummies, holds the call of an unscripted transition handler as with no stand-in", async () => {
  await expectEachEnd("dummies");
});

it("reaches a transition's timeout by the clock, as before: a step whose stepTime passes it ends the transition in its failed state", async () => {
  for (const world of ["none", "dummies"] as const) {
    // A transition's timeout is 500 ms unless its row says otherwise.
    const subject = { ...phoneSubject(world), stepTime: 500, invariants: never("hungUp") };
    expect((await walk(subject, bfs(2))).failure, world).toEqual({ check: "never hungUp", path: ["dial"] });
    // idle and hungUp: the timeout aborted the held call, so no answer move is left.
    expect(await walk({ ...subject, invariants: {} }, bfs(3)), world).toMatchObject({
      failure: null,
      fixedPoint: true,
      states: 2,
    });
  }
});

it("moves by the silence that lasts to a held transition's deadline: the clock ends the transition in its failed state", async () => {
  const silent = ["dial", "phone.connected.call:(deadline) at phone"];
  for (const world of ["none", "dummies"] as const) {
    const subject = { ...phoneSubject(world), invariants: never("hungUp") };
    expect(await walkPath(subject, silent), world).toEqual({ check: "never hungUp", path: silent });
  }
});

it("moves a transition handler that declares a timedOut by its deadline: the clock ends the transition with that outcome", async () => {
  const pager = defineState<{ line: number }>()
    .name("pager")
    .signals({ dial })
    .variant("idle", { initial: true })
    .variant("dialing", { transitional: true })
    .variant("connected", { async: true })
    .variant("hungUp")
    .build();
  defineFlow(pager.idle, {
    signals: { dial: (p) => StateResult.transition(pager.connected(p), pager.dialing(p), pager.hungUp(p)) },
  });
  defineFlow(pager.connected, {
    handlers: {
      call: { on: "transition", args: () => ({}), outcomes: { answered: ok(), noAnswer: timedOut(2000) } },
    },
  });
  const failedBy: (string | undefined)[] = [];
  defineFlow(pager.hungUp, {
    failure: (p, { outcome }) => {
      failedBy.push(outcome);
      return p;
    },
  });
  const subject: WalkSubject<{ pager: Infer<typeof pager> }> = {
    build(flow) {
      const target = { pager: { line: 0 } };
      applyFlow(target, [pager], () => {}, flow);
      return target;
    },
    definitions: [pager],
    actions: {
      dial: {
        call: async (t) => {
          await using send = await lock(t);
          await send(dial()).done();
        },
      },
    },
    samples: { facts: {}, outcomes: { answered: undefined } },
    invariants: { "never hungUp": (t) => String(stateVar(t.pager)) !== "pager.hungUp" },
    stepTime: 500,
  };
  const silent = ["dial", "pager.connected.call:(deadline) at pager"];
  expect(await walkPath(subject, silent)).toEqual({ check: "never hungUp", path: silent });
  expect(failedBy).toEqual(["noAnswer"]);
});

it("ends an accepted abort of a held transition within its step: the walk answers an aborted call, as a handler that stops on its AbortSignal", async () => {
  for (const world of ["none", "dummies"] as const) {
    const subject = phoneSubject(world);
    subject.actions["hang up"] = { call: (t) => dispatch(t, hangUp(), { abort: true }).done() };
    expect((await walk(subject, bfs(3))).failure, world).toBeNull();
  }
});

it("answers a transition handler's ok outcome with its sample, which its row folds, and refuses to start without it, naming the outcome", async () => {
  const subject = {
    ...phoneSubject("none"),
    invariants: { "the line is never 7": (t: { phone: { line: number } }) => t.phone.line !== 7 },
  };
  expect((await walk(subject, bfs(2))).failure).toEqual({
    check: "the line is never 7",
    path: ["dial", "phone.connected.call:answered at phone"],
  });
  let builds = 0;
  const unsampled = phoneSubject("none", { facts: {}, outcomes: { busy: undefined } });
  const build = unsampled.build;
  unsampled.build = (flow) => {
    builds += 1;
    return build(flow);
  };
  await expect(walk(unsampled, bfs(2))).rejects.toThrow(/^walk: the subject gives no sample for the outcome answered$/);
  expect(builds).toBe(0);
});

it("answers a bare outcome that shares its name with one that carries data with no data", async () => {
  const go = defineSignal("go");
  const job = defineState<{ n: number }>()
    .name("job")
    .signals({ go })
    .variant("idle", { initial: true })
    .variant("waiting", { transitional: true })
    .variant("done", { async: true })
    .build();
  defineFlow(job.idle, { signals: { go: (s) => StateResult.transition(job.done(s), job.waiting(s), job.idle(s)) } });
  defineFlow(job.done, {
    handlers: {
      work: {
        on: "transition",
        args: () => ({}),
        outcomes: { did: ok<{ v: number }>().row((s, { v }) => ({ ...s, n: v })) },
      },
    },
  });
  const switchOn = defineSignal("switchOn");
  const lamp = defineState<{ n: number }>()
    .name("lamp")
    .signals({ switchOn })
    .variant("off", { initial: true })
    .variant("warming", { transitional: true })
    .variant("lit", { async: true })
    .build();
  defineFlow(lamp.off, {
    signals: { switchOn: (l) => StateResult.transition(lamp.lit(l), lamp.warming(l), lamp.off(l)) },
  });
  defineFlow(lamp.lit, { handlers: { warm: { on: "transition", args: () => ({}), outcomes: { did: ok() } } } });
  const sendAndWait = (signal: Signal) => async (t: object) => {
    await using send = await lock(t);
    await send(signal).done();
  };
  const subject: WalkSubject<{ job: Infer<typeof job>; lamp: Infer<typeof lamp> }> = {
    build(flow) {
      const target = { job: { n: 0 }, lamp: { n: 0 } };
      applyFlow(target, [job, lamp], () => {}, flow);
      return target;
    },
    definitions: [job, lamp],
    actions: { go: { call: sendAndWait(go()) }, "switch on": { call: sendAndWait(switchOn()) } },
    samples: { facts: {}, outcomes: { did: { v: 7 } } },
    invariants: {},
    stepTime: 0,
  };
  expect((await walk(subject, bfs(3))).failure).toBeNull();
  subject.invariants = { "the job never holds 7": (t) => t.job.n !== 7 };
  expect((await walk(subject, bfs(3))).failure).toEqual({
    check: "the job never holds 7",
    path: ["go", "job.done.work:did at job"],
  });
});

it("gives no move for a waiting handler its dummies script: it answers by its script", async () => {
  // idle, then connected on line 3 at once; dial from connected changes nothing.
  expect(await walk(phoneSubject("scripted"), bfs(3))).toMatchObject({
    failure: null,
    fixedPoint: true,
    states: 2,
    steps: 3,
  });
});

it("on dummies, sees an enter handler's scripted data in the state and moves by an unscripted background handler's outcomes in one walk", async () => {
  // An oven: entering baking lights its lamp, which the dummies script, and bakes in the background, which they do not.
  const start = defineSignal("start");
  const oven = defineState<{ watts: number }>()
    .name("oven")
    .signals({ start })
    .variant("off", { initial: true })
    .variant("baking")
    .variant("done")
    .build();
  defineFlow(oven.off, { signals: { start: (o) => oven.baking(o) } });
  const ovenBaking = defineFlow(oven.baking, {
    handlers: {
      light: {
        on: "enter",
        args: () => ({}),
        outcomes: { lit: ok<{ watts: number }>().row((o, { watts }) => ({ ...o, watts })) },
      },
      bake: { on: "background", args: () => ({}), outcomes: { baked: ok().row((o) => oven.done(o)) } },
    },
  });
  const subject: WalkSubject<{ oven: Infer<typeof oven> }> = {
    build(flow) {
      const target = { oven: { watts: 0 } };
      applyFlow(target, [oven], () => {}, flow);
      dummies(target).answer(ovenBaking.light, (_args, answer) => answer.lit({ watts: 900 }));
      return target;
    },
    definitions: [oven],
    actions: {
      // done() waits for the fold of bake: awaited with the lock released.
      start: {
        call: async (t) => {
          const send = await lock(t);
          const done = send(start()).done();
          await send[Symbol.asyncDispose]();
          await done;
        },
      },
    },
    samples: { facts: {}, outcomes: { baked: undefined } },
    invariants: {
      "a baking oven holds the scripted watts": (t) =>
        String(stateVar(t.oven)) !== "oven.baking" || t.oven.watts === 900,
      "never done": (t) => String(stateVar(t.oven)) !== "oven.done",
    },
    stepTime: 0,
  };
  expect((await walk(subject, bfs(3))).failure).toEqual({
    check: "never done",
    path: ["start", "oven.baking.bake:baked at oven"],
  });
});

it("while a transition's call is held, counts the action that sent as running in the state's key, once however often it was sent, and ends it after the answer move, so the check settles does not fail meanwhile", async () => {
  // idle; dialing with dial running, the same state when dial is sent again and waits for the lock; connected and
  // hungUp, each at rest once the call's end ended every dial.
  expect(await walk(phoneSubject("none"), bfs(2))).toMatchObject({ failure: null, states: 4 });
  // Sent again and again behind the held call, dial reaches no new state: the walk ends.
  expect(await walk(phoneSubject("none"), bfs(6))).toMatchObject({ failure: null, fixedPoint: true, states: 4 });
});

it("answers at once a transition handler that declares no outcome, as before: the walk holds no call of it", async () => {
  const go = defineSignal("go");
  const job = defineState<{ n: number }>()
    .name("job")
    .signals({ go })
    .variant("idle", { initial: true })
    .variant("waiting", { transitional: true })
    .variant("done", { async: true })
    .build();
  defineFlow(job.idle, { signals: { go: (s) => StateResult.transition(job.done(s), job.waiting(s), job.idle(s)) } });
  defineFlow(job.done, { handlers: { work: { on: "transition", args: () => ({}), outcomes: {} } } });
  const subject: WalkSubject<{ job: Infer<typeof job> }> = {
    build(flow) {
      const target = { job: { n: 0 } };
      applyFlow(target, [job], () => {}, flow);
      return target;
    },
    definitions: [job],
    actions: {
      go: {
        call: async (t) => {
          await using send = await lock(t);
          await send(go()).done();
        },
      },
    },
    invariants: { "never done": (t) => String(stateVar(t.job)) !== "job.done" },
    stepTime: 0,
  };
  expect((await walk(subject, bfs(2))).failure).toEqual({ check: "never done", path: ["go"] });
});

it("runs a path through a transition's answer move alone, and fails alike", async () => {
  const subject = { ...phoneSubject("none"), invariants: never("hungUp") };
  const { failure } = await walk(subject, bfs(2));
  expect(await walkPath(subject, ["dial", "phone.connected.call:busy at phone"])).toEqual(failure);
});
