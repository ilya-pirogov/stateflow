import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addFlowTap,
  applyFlow,
  Box,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowConfig,
  type Implementation,
  type InstanceOf,
  type Items,
  listen,
  lock,
  ok,
  ResultKind,
  rejected,
  StateResult,
  stateVar,
  threw,
  timedOut,
} from "@state-flow/core";
import { describe, expect, it } from "vitest";
import {
  driverState,
  media,
  Player,
  recordingWorld,
  runPlayerExample,
  runSessionExample,
  Session,
} from "../../../core/examples/examples";
import { dummies, parsePrint, printStates, printValue, recordSessions, replay, standInBox, TestClock } from "..";

/** A transition handler for a world that never answers: it rejects once its signal aborts, as a handler stops. */
function neverAnswering(_args: object, { signal }: { readonly signal: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

// A level that rises by `by` per add and is high from `threshold` on; the enter handler of high is the world.
const add = defineSignal("add");
const reset = defineSignal("reset");
let threshold = 2;
let by = 1;
const level = defineState<{ n: number }>()
  .name("level")
  .signals({ add, reset })
  .variant("low", { initial: true })
  .variant("high")
  .build();
defineFlow(level.low, {
  signals: {
    add: (s) => (s.n + by >= threshold ? level.high({ n: s.n + by }) : { n: s.n + by }),
    reset: () => ({ n: 0 }),
  },
});
const levelHigh = defineFlow(level.high, {
  signals: { add: (s) => ({ n: s.n + by }), reset: () => level.low({ n: 0 }) },
  handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } },
});
/** A target of `level` on the flow config `flow`. */
function meter(flow: FlowConfig): { level: { n: number } } {
  const target = { level: { n: 0 } };
  applyFlow(target, [level], (sm) => sm.implement(levelHigh.light, (_args, { answer }) => answer.lit()), flow);
  return target;
}
// A shelf of books by key, which is used once a book was put on it, and stays used when they are taken off.
const put = defineSignal<{ key: string }>("put");
const take = defineSignal<{ key: string }>("take");
const book = defineState<{ key: string }>().name("book").variant("in", { initial: true }).build();
const shelf = defineState<{ books: Items<typeof book> }>()
  .name("shelf")
  .holds({ books: book })
  .signals({ put, take })
  .variant("empty", { initial: true })
  .variant("used")
  .build();
defineFlow(shelf.empty, {
  signals: { put: (s, { key }) => shelf.used({ books: s.books.with(key, book.in({ key })) }) },
});
defineFlow(shelf.used, {
  signals: {
    put: (s, { key }) => ({ books: s.books.with(key, book.in({ key })) }),
    take: (s, { key }) => ({ books: s.books.without(key) }),
  },
});
/** A target of `shelf` on the flow config `flow`. */
function shelfOf(flow: FlowConfig): object {
  const target = { shelf: { books: book.items() } };
  applyFlow(target, [shelf], () => {}, flow);
  return target;
}
// A rack of tracks in a keyed set, each filed under its id; and a store of bins in a keyed set by name, each bin holding
// tracks as a rack does, whose put adds a track to its first bin.
const track = defineState<{ id: string }>().name("track").variant("on", { initial: true }).build();
const rack = defineState<{ tracks: Items<typeof track> }>()
  .name("rack")
  .holds({ tracks: track })
  .signals({ put })
  .variant("on", { initial: true })
  .build();
defineFlow(rack.on, { signals: { put: (s, { key: id }) => ({ tracks: s.tracks.with(track.on({ id })) }) } });
const bin = defineState<{ name: string; tracks: Items<typeof track> }>()
  .name("bin")
  .holds({ tracks: track })
  .variant("on", { initial: true })
  .build();
const store = defineState<{ bins: Items<typeof bin> }>()
  .name("store")
  .holds({ bins: bin })
  .signals({ put })
  .variant("on", { initial: true })
  .build();
defineFlow(store.on, {
  signals: {
    put: (s, { key: id }) => {
      const [first] = s.bins.values();
      return { bins: s.bins.with(bin.on({ ...first, tracks: first.tracks.with(track.on({ id })) })) };
    },
  },
});
/** A target of `rack` on the flow config `flow`, whose tracks are a keyed set, or `tracks` when given. */
function rackOf(flow: FlowConfig, tracks = track.items({ key: (t) => t.id })): object {
  const target = { rack: { tracks } };
  applyFlow(target, [rack], () => {}, flow);
  return target;
}
/** A target of `store` on the flow config `flow`, which starts with one bin, holding no track. */
function storeOf(flow: FlowConfig): object {
  const bins = bin.items({ key: (b) => b.name }).with(bin.on({ name: "b", tracks: track.items({ key: (t) => t.id }) }));
  const target = { store: { bins } };
  applyFlow(target, [store], () => {}, flow);
  return target;
}
/** The record of `put b` on the target `make` builds, sent once `put a` was sent before the recording. */
async function recordPutB(make: (flow: FlowConfig) => object): Promise<string> {
  const target = make({});
  await sendAll(target, put({ key: "a" }));
  const recording = recordSessions();
  await sendAll(target, put({ key: "b" }));
  const record = recording.record(target);
  recording[Symbol.dispose]();
  return record;
}
// A toggle whose first add, made by its constructor, is answered by a listener of its first change with a flip a timer
// turn later; each of its two variants has an enter handler that counts its calls.
const flip = defineSignal("flip");
const counted = { count: { on: "enter", args: () => ({}), outcomes: { counted: ok() } } } as const;
const toggle = defineState<{ n: number }>()
  .name("toggle")
  .signals({ add, flip })
  .variant("off", { initial: true })
  .variant("on")
  .events({ first: (before, after) => (before?.n === 0 && after?.n === 1 ? true : undefined) })
  .build();
const toggleOff = defineFlow(toggle.off, {
  signals: { add: (s) => ({ n: s.n + 1 }), flip: (s) => toggle.on(s) },
  handlers: counted,
});
const toggleOn = defineFlow(toggle.on, {
  signals: { add: (s) => ({ n: s.n + 1 }), flip: (s) => toggle.off(s) },
  handlers: counted,
});
let enterCalls = 0;
/** A target of `toggle` on the flow config `flow`, and dispatches an add while it is built. */
function switchOf(flow: FlowConfig): object {
  const target = { toggle: { n: 0 } };
  applyFlow(
    target,
    [toggle],
    (sm) => {
      for (const handlers of [toggleOn, toggleOff]) {
        sm.implement(handlers.count, (_args, { answer }) => {
          enterCalls++;
          return answer.counted();
        });
      }
    },
    flow,
  );
  listen(target, toggle.events.first, () => {
    dispatch(target, flip());
  });
  dispatch(target, add());
  return target;
}
// A deck of tracks whose constructor flips it on, a variant whose enter handler counts its calls.
const deck = defineState<{ tracks: Items<typeof track> }>()
  .name("deck")
  .holds({ tracks: track })
  .signals({ flip })
  .variant("off", { initial: true })
  .variant("on")
  .build();
defineFlow(deck.off, { signals: { flip: (s) => deck.on(s) } });
const deckOn = defineFlow(deck.on, { handlers: counted });
/** A target of `deck` holding `tracks` on the flow config `flow`, which dispatches a flip while it is built. */
function deckOf(flow: FlowConfig, tracks: Items<typeof track>): object {
  const target = { deck: { tracks } };
  applyFlow(
    target,
    [deck],
    (sm) =>
      sm.implement(deckOn.count, (_args, { answer }) => {
        enterCalls++;
        return answer.counted();
      }),
    flow,
  );
  dispatch(target, flip());
  return target;
}
// A job whose go is a transition with wait as its temp and idle as its failed; slow is one that times out after an hour
// into failed with n + 10. Only done takes poke, so an abort with poke is refused; back aborts to idle; re aborts to a
// new transition like go's whose failed has n + 100.
const go = defineSignal("go");
const slow = defineSignal("slow");
const poke = defineSignal("poke");
const back = defineSignal("back");
const re = defineSignal("re");
const hour = 3_600_000;
const job = defineState<{ n: number }>()
  .name("job")
  .signals({ go, slow, poke, back, re })
  .variant("idle", { initial: true })
  .variant("wait")
  .variant("done", { async: true })
  .build();
defineFlow(job.idle, {
  signals: {
    go: (s) => StateResult.transition(job.done(s), job.wait(s), job.idle(s)),
    slow: (s) => StateResult.transition(job.done(s), job.wait(s), job.idle({ n: s.n + 10 }), { timeoutMs: hour }),
  },
});
defineFlow(job.wait, {
  signals: {
    back: (s) => job.idle(s),
    re: (s) => StateResult.transition(job.done(s), job.wait(s), job.idle({ n: s.n + 100 })),
  },
});
const jobDone = defineFlow(job.done, {
  signals: { poke: (s) => ({ n: s.n + 1 }) },
  handlers: { work: { on: "transition", args: () => ({}), outcomes: { did: ok() } } },
});
/** An implementation of the job's work, which, as a transition handler, answers by a promise. */
type Work = (
  args: object,
  tools: Parameters<Implementation<typeof jobDone.work>>[1],
) => Promise<Awaited<ReturnType<Implementation<typeof jobDone.work>>>>;
/** A target of `job` on the flow config `flow`, whose work is `work`. */
function jobOf(flow: FlowConfig, work: Work): object {
  const target = { job: { n: 0 } };
  applyFlow(target, [job], (sm) => sm.implement(jobDone.work, work), flow);
  return target;
}
// A pair whose go is a transition of the pair and of its part, each with a work: the pair's answers at once and the
// part's never, so back aborts the go with the pair's work settled and the part's not.
const part = defineState<{ k: number }>()
  .name("part")
  .variant("rest", { initial: true })
  .variant("busy", { async: true })
  .build();
const partBusy = defineFlow(part.busy, {
  handlers: { work: { on: "transition", args: () => ({}), outcomes: { settled: ok() } } },
});
const pair = defineState<{ n: number; part: InstanceOf<typeof part> }>()
  .name("pair")
  .holds({ part })
  .signals({ go, back })
  .variant("idle", { initial: true })
  .variant("wait")
  .variant("done", { async: true })
  .build();
defineFlow(pair.idle, {
  signals: {
    go: (s) => StateResult.transition(pair.done({ ...s, part: part.busy({ k: 1 }) }), pair.wait(s), pair.idle(s)),
  },
});
defineFlow(pair.wait, { signals: { back: (s) => pair.idle({ ...s, n: s.n + 1 }) } });
const pairDone = defineFlow(pair.done, {
  handlers: { work: { on: "transition", args: () => ({}), outcomes: { done: ok() } } },
});
/** A target of `pair` on the flow config `flow`. */
function pairOf(flow: FlowConfig): object {
  const target = { pair: { n: 0, part: part.rest({ k: 0 }) } };
  applyFlow(
    target,
    [pair],
    (sm) => {
      sm.implement(pairDone.work, async (_args, { answer }) => answer.done());
      sm.implement(partBusy.work, neverAnswering);
    },
    flow,
  );
  return target;
}
// A load whose work refuses with data, which its failed end's reducer keeps.
const start = defineSignal("start");
const load = defineState<{ code: number }>()
  .name("load")
  .signals({ start })
  .variant("idle", { initial: true })
  .variant("wait")
  .variant("on", { async: true })
  .variant("off")
  .build();
defineFlow(load.idle, { signals: { start: (s) => StateResult.transition(load.on(s), load.wait(s), load.off(s)) } });
const loadOn = defineFlow(load.on, {
  handlers: { fetch: { on: "transition", args: () => ({}), outcomes: { gone: rejected<{ code: number }>() } } },
});
defineFlow(load.off, { failure: (s, { data }) => ({ code: (data?.code as number | undefined) ?? s.code }) });
/** A target of `load` on the flow config `flow`. */
function loadOf(flow: FlowConfig): { load: { code: number } } {
  const target = { load: { code: 0 } };
  applyFlow(
    target,
    [load],
    (sm) => sm.implement(loadOn.fetch, async (_args, { answer }) => answer.gone({ code: 410 })),
    flow,
  );
  return target;
}
// A pot that, once hot, cools down in the background, with the lock free: each answer is a step of its own.
const heat = defineSignal("heat");
const pot = defineState<{ n: number }>()
  .name("pot")
  .signals({ heat })
  .variant("cold", { initial: true })
  .variant("hot")
  .build();
defineFlow(pot.cold, { signals: { heat: (s) => pot.hot(s) } });
const potHot = defineFlow(pot.hot, {
  handlers: {
    cool: {
      on: "background",
      args: () => ({}),
      outcomes: { cooled: ok<{ n: number }>().row((_s, { n }) => pot.cold({ n })) },
    },
  },
});
/** A target of `pot` on the flow config `flow`, whose cooling answers its count of calls. */
function potOf(flow: FlowConfig): { pot: { n: number } } {
  const target = { pot: { n: 0 } };
  let calls = 0;
  applyFlow(
    target,
    [pot],
    (sm) => sm.implement(potHot.cool, async (_args, { answer }) => answer.cooled({ n: ++calls })),
    flow,
  );
  return target;
}
// A tray of cups by key: each cup put on it is hot and cools down in the background, its answer a step of its own.
const cup = defineState<{ key: string; n: number }>()
  .name("cup")
  .variant("hot", { initial: true })
  .variant("cold")
  .build();
const cupHot = defineFlow(cup.hot, {
  handlers: {
    cool: {
      on: "background",
      args: (c) => ({ key: c.key }),
      outcomes: { cupCooled: ok<{ n: number }>().row((c, { n }) => cup.cold({ ...c, n })) },
    },
  },
});
const tray = defineState<{ cups: Items<typeof cup> }>()
  .name("tray")
  .signals({ put })
  .holds({ cups: cup })
  .variant("on", { initial: true })
  .build();
defineFlow(tray.on, { signals: { put: (s, { key }) => ({ cups: s.cups.with(key, cup.hot({ key, n: 0 })) }) } });
// A kiln that, once lit, waits in the background for a reading that never comes, until its timedOut after a minute; or
// whose reading fails, and the engine answers its threw, whose row keeps what was thrown as the crack.
const light = defineSignal("light");
const minute = 60_000;
const kiln = defineState<{ n: number; crack: unknown }>()
  .name("kiln")
  .signals({ light })
  .variant("off", { initial: true })
  .variant("lit")
  .variant("cold")
  .build();
defineFlow(kiln.off, { signals: { light: (s) => kiln.lit(s) } });
const kilnLit = defineFlow(kiln.lit, {
  handlers: {
    read: {
      on: "background",
      args: () => ({}),
      outcomes: {
        reading: ok(),
        late: timedOut(minute).row((s) => kiln.cold({ ...s, n: s.n + 1 })),
        cracked: threw().row((s, { error }) => kiln.cold({ n: s.n + 10, crack: error })),
      },
    },
  },
});
/** A target of `kiln` on the flow config `flow`, whose reading never comes. */
function kilnOf(flow: FlowConfig): { kiln: { n: number; crack: unknown } } {
  const target = { kiln: { n: 0, crack: null } };
  applyFlow(target, [kiln], (sm) => sm.implement(kilnLit.read, neverAnswering), flow);
  return target;
}
/** A build of a target of `kiln` whose reading fails with `thrown`. */
const crackingKilnOf =
  (thrown: unknown) =>
  (flow: FlowConfig): { kiln: { n: number; crack: unknown } } => {
    const target = { kiln: { n: 0, crack: null } };
    applyFlow(
      target,
      [kiln],
      (sm) =>
        sm.implement(kilnLit.read, async () => {
          throw thrown;
        }),
      flow,
    );
    return target;
  };
// An oven that, once lit, heats as a transition whose one handler never answers, until its timedOut after a minute.
const oven = defineState<{ n: number }>()
  .name("oven")
  .signals({ light })
  .variant("off", { initial: true })
  .variant("heating", { transitional: true })
  .variant("hot", { async: true })
  .variant("cold")
  .build();
defineFlow(oven.off, { signals: { light: (s) => StateResult.transition(oven.hot(s), oven.heating(s), oven.cold(s)) } });
const ovenHot = defineFlow(oven.hot, {
  handlers: { heat: { on: "transition", args: () => ({}), outcomes: { heated: ok(), late: timedOut(minute) } } },
});
defineFlow(oven.cold, { failure: (s) => ({ n: s.n + 1 }) });
/** A target of `oven` on the flow config `flow`, whose heat never answers. */
function ovenOf(flow: FlowConfig): { oven: { n: number } } {
  const target = { oven: { n: 0 } };
  applyFlow(target, [oven], (sm) => sm.implement(ovenHot.heat, neverAnswering), flow);
  return target;
}
/** Runs `scenario` and returns the first target the engine was told a dispatch of meanwhile. */
async function firstTarget(scenario: () => Promise<unknown>): Promise<object> {
  const targets: object[] = [];
  const leave = addFlowTap({ dispatched: (target) => targets.push(target), handled() {}, ended() {} });
  await scenario();
  leave();
  return targets[0] as object;
}
// Player and Session take no FlowConfig, so they run on the global timers and ignore the replay's clock: a replay of
// theirs waits out a recorded timeout or abort's wait in real time.
const offPlayer = () => new Player(recordingWorld().world);
/** One timer turn. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Sends `signals` to `target` in order under one lock. */
async function sendAll(target: object, ...signals: Array<ReturnType<typeof add>>): Promise<void> {
  await using send = await lock(target);
  for (const signal of signals) {
    await send(signal).done();
  }
}
// A card whose parser requires its handle in a DisposableBox and its `from` to be a variant, and whose reducer reads the
// key order of the data it is given.
const handOver = defineSignal<{ handle: DisposableBox<Disposable>; fields: Record<string, number> }>("handOver");
type CardProps = { handle: DisposableBox<Disposable> | null; from: unknown; order: string };
const card = defineState<CardProps>()
  .name("card")
  .signals({ handOver })
  .parser((props) => {
    const { handle, from, order } = props as CardProps;
    if (handle !== null && !(handle instanceof DisposableBox)) {
      throw new TypeError("a card's handle is a DisposableBox");
    }
    if (typeof from !== "function") {
      throw new TypeError("a card's from is a variant");
    }
    return { handle, from, order };
  })
  .variant("empty", { initial: true })
  .variant("held")
  .build();
defineFlow(card.empty, {
  signals: {
    handOver: (_s, { handle, fields }) => card.held({ handle, from: card.empty, order: Object.keys(fields).join() }),
  },
});
/** A target of `card` on the flow config `flow`. */
function cardOf(flow: FlowConfig): object {
  const target = { card: { handle: null, from: card.empty, order: "" } };
  applyFlow(target, [card], () => {}, flow);
  return target;
}
// A tally whose owner answers its first change by sending echo under the lock, as an application's listener does.
const bump = defineSignal("bump");
const echo = defineSignal("echo");
const tally = defineState<{ n: number }>()
  .name("tally")
  .signals({ bump, echo })
  .variant("on", { initial: true })
  .events({ changed: (before, after) => (before?.n === 0 && after !== undefined && after.n > 0 ? true : undefined) })
  .build();
defineFlow(tally.on, { signals: { bump: (s) => ({ n: s.n + 1 }), echo: (s) => ({ n: s.n + 10 }) } });
describe("recordSessions and replay", () => {
  it("replays a DisposableBox as one, a variant held as data, and an object of data in its own key order", async () => {
    using recording = recordSessions();
    const target = cardOf({});
    {
      await using send = await lock(target);
      await send(handOver({ handle: standInBox<Disposable>("handle"), fields: { $b: 1, a: 2 } })).done();
    }
    const record = recording.record(target);
    // a key of data that starts with "$" is written with one more, and read back with one less
    expect(record).toContain('"fields":{"$$b":1,"a":2}');
    const { differences, replayed } = await replay(record, [card], cardOf);
    expect(differences).toEqual([]);
    // The replay's own record says what the object reached this time, once the object is disposed.
    expect(JSON.parse(replayed).stop.card.props).toEqual({
      from: { $variant: "card.empty" },
      handle: { $disposableBox: 0 },
      order: "$b,a",
    });
  });
  it("replays an object whose own code reads a boxed value, once its build gives the stand-in what that code reads", async () => {
    // A desk whose owner writes with the pen it keeps boxed whenever a note is taken, as an application's listener
    // reads an option outside a reducer.
    type Pen = { write(text: string): void };
    const note = defineSignal("note");
    const desk = defineState<{ pen: Box<Pen>; notes: number }>()
      .name("desk")
      .signals({ note })
      .variant("open", { initial: true })
      .events({ noted: (before, after) => (after !== undefined && after.notes !== before?.notes ? after : undefined) })
      .build();
    defineFlow(desk.open, { signals: { note: (s) => ({ ...s, notes: s.notes + 1 }) } });
    const written: string[] = [];
    const pen: Pen = { write: (text) => written.push(text) };
    const deskOf = (flow: FlowConfig) => {
      const target = { desk: { pen: Box.of(pen), notes: 0 } };
      applyFlow(target, [desk], () => {}, flow);
      listen(target, desk.events.noted, ({ pen, notes }) => pen.deref().write(`note ${notes}`));
      return target;
    };
    using recording = recordSessions();
    const target = deskOf({});
    {
      await using send = await lock(target);
      await send(note()).done();
    }
    await turn(); // the listener
    const record = recording.record(target);
    expect(written).toEqual(["note 1"]);
    written.length = 0;
    const { differences } = await replay(record, [desk], (flow) => {
      // The record's start holds the pen as a stand-in; the build gives it the pen's members before the desk is built.
      Object.assign(flow.start?.desk?.pen.deref(), pen);
      return deskOf(flow);
    });
    expect(differences).toEqual([]);
    expect(written).toEqual(["note 1"]);
  });
  it("lets a send of the object's own that waited for the replay's lock run before the object is disposed", async () => {
    const refused: unknown[] = [];
    const tallyOf = (flow: FlowConfig) => {
      const target = { tally: { n: 0 } };
      applyFlow(target, [tally], () => {}, flow);
      listen(target, tally.events.changed, () => {
        const reaction = async () => {
          await using send = await lock(target);
          await send(echo()).expect(ResultKind.OK).done();
        };
        void reaction().catch((error: unknown) => refused.push(error));
      });
      return target;
    };
    using recording = recordSessions();
    const target = tallyOf({});
    {
      await using send = await lock(target);
      await send(bump()).done();
    }
    await turn(); // the reaction's echo
    const record = recording.record(target);
    expect(JSON.parse(record).steps).toHaveLength(2);
    refused.length = 0;
    // The replay sends both steps itself; the echo the replayed object sends on its own waits for the replay's lock.
    expect(await replay(record, [tally], tallyOf)).toMatchObject({ differences: [] });
    await turn();
    expect(refused).toEqual([]);
  });
  it("lets a transition such a send declares end before the dispose, on an object changed since the recording", async () => {
    // stir waited for the world in the session and commits at once since; follow always waits, 50 ms at most.
    let stirWaits = true;
    const stir = defineSignal("stir");
    const follow = defineSignal("follow");
    const pond = defineState<{ n: number }>()
      .name("pond")
      .signals({ stir, follow })
      .variant("still", { initial: true })
      .variant("moving")
      .variant("calm", { async: true })
      .events({ stirred: (before, after) => (!stirWaits && before?.n === 0 && after?.n === 10 ? true : undefined) })
      .build();
    const wait = (s: { n: number }, by: number) =>
      StateResult.transition(pond.calm(s), pond.moving(s), pond.still({ n: s.n + by }), { timeoutMs: 50 });
    defineFlow(pond.still, {
      signals: { stir: (s) => (stirWaits ? wait(s, 10) : { n: s.n + 10 }), follow: (s) => wait(s, 1) },
    });
    const pondCalm = defineFlow(pond.calm, {
      handlers: { settle: { on: "transition", args: () => ({}), outcomes: { settled: ok() } } },
    });
    const ends: Array<string | null> = [];
    const pondOf = (flow: FlowConfig) => {
      const target = { pond: { n: 0 } };
      applyFlow(target, [pond], (sm) => sm.implement(pondCalm.settle, neverAnswering), flow);
      // the object's own reaction to a stir that committed at once
      listen(target, pond.events.stirred, () => {
        const reaction = async () => {
          await using send = await lock(target);
          ends.push((await send(follow()).done()).code);
        };
        void reaction();
      });
      return target;
    };
    using recording = recordSessions();
    const clock = new TestClock();
    const target = pondOf({ timers: clock });
    {
      await using send = await lock(target);
      const stirred = send(stir()).done();
      await clock.advance(50);
      await stirred;
    }
    const record = recording.record(target);
    stirWaits = false;
    // The replayed stir takes no work, so the session's unsettled answer is left for the reaction's follow, which
    // pends until its timeout: the replay's last wait moves the clock to it, and only then disposes the object.
    await replay(record, [pond], pondOf);
    expect(ends).toEqual(["SF035"]);
  });
  it("replays the player example, a timeout with its late answer and an abort its work answered, from a file", async () => {
    const recording = recordSessions();
    const player = await firstTarget(() => runPlayerExample(recordingWorld().world));
    const record = recording.record(player);
    recording[Symbol.dispose]();
    expect(record).toContain('{"data":{"$undefined":true},"outcome":"noManifest"}');
    expect(record).toContain('{"abort":true,'); // stop during play
    expect(record).toContain('"outcome":{"unsettled":true}'); // the timeout's work, whose late answer came after
    const file = join(mkdtempSync(join(tmpdir(), "record-")), "player.json");
    writeFileSync(file, record);
    const { world, calls } = recordingWorld();
    expect(await replay(readFileSync(file, "utf8"), [driverState], () => new Player(world))).toMatchObject({
      differences: [],
    });
    expect(calls).toEqual([]);
  });
  it("replays the session example, nested states, boxes and an abort its work answered, given media alone: media's .holds() names the transport and the producers", async () => {
    const recording = recordSessions();
    const session = await firstTarget(() => runSessionExample(recordingWorld().world));
    const record = recording.record(session);
    recording[Symbol.dispose]();
    expect(record).toContain('"$state":"transport.open"');
    expect(record).toContain('"$state":"producer.active"');
    expect(record).toContain('{"$box":');
    expect(record).toContain('{"abort":true,');
    const { world, calls } = recordingWorld();
    expect(await replay(record, [media], () => new Session(world))).toMatchObject({
      differences: [],
    });
    expect(calls).toEqual([]);
  });
  it("parsePrint reads a print of the session's states given media alone: media's .holds() names the transport and the producers", async () => {
    const session = new Session(recordingWorld().world);
    await session.open();
    await session.addProducer("cam", { id: "cam" });
    const print = printStates(session);
    expect(print).toContain('"$state":"transport.open"');
    expect(print).toContain('"$state":"producer.active"');
    expect(printValue(parsePrint(print, [media]))).toBe(print);
  });
  it("replays an accepted abort whose work never settles: the abort waits out the timeout", async () => {
    const recording = recordSessions();
    const player = new Player({ ...recordingWorld().world, fetchManifest: () => new Promise<never>(() => {}) });
    const playing = player.play("https://example.com/x", 50).catch(() => {});
    await turn(); // play holds the lock and its transition is pending
    await player.stop();
    await playing;
    const record = recording.record(player);
    recording[Symbol.dispose]();
    const [, stop] = JSON.parse(record).steps;
    expect(stop.abort).toBe(true);
    expect(stop.calls[0].outcome).toEqual({ unsettled: true });
    expect(await replay(record, [driverState], offPlayer)).toMatchObject({ differences: [] });
  });
  it("replays a refused abort, after which the transition times out", async () => {
    const recording = recordSessions();
    const player = new Player(recordingWorld().world);
    const playing = player.play("https://example.com/slow", 50).catch(() => {});
    await turn();
    // activating takes no play: the abort is refused and the transition goes on to its timeout
    dispatch(player, defineSignal<{ url: string }>("play")({ url: "https://example.com/ok" }), { abort: true });
    await playing;
    const record = recording.record(player);
    recording[Symbol.dispose]();
    expect(JSON.parse(record).steps.map((step: { abort: boolean }) => step.abort)).toEqual([false, true]);
    expect(await replay(record, [driverState], offPlayer)).toMatchObject({ differences: [] });
  });
  it("tells two targets of one flow name apart: each replays with no difference", async () => {
    const recording = recordSessions();
    const [late, quick] = [new Player(recordingWorld().world), new Player(recordingWorld().world)];
    await Promise.all([
      late.play("https://example.com/slow", 50).catch(() => {}),
      quick.play("https://example.com/ok"),
    ]);
    const records = [recording.record(late), recording.record(quick)];
    recording[Symbol.dispose]();
    expect(records[1]).not.toContain("unsettled");
    for (const record of records) {
      expect(await replay(record, [driverState], offPlayer)).toMatchObject({ differences: [] });
    }
  });
  it("records a muted dispatch that times out on a TestClock, and the replay moves its own clock to the timeout at once", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const target = jobOf({ timers: clock }, neverAnswering);
    dispatch(target, slow(), { mute: true });
    await clock.advance(hour);
    const record = recording.record(target);
    recording[Symbol.dispose]();
    expect(record).toContain('"stop":{"job":{"$state":"job.idle","props":{"n":10}}}');
    const began = performance.now();
    expect(await replay(record, [job], (flow) => jobOf(flow, neverAnswering))).toMatchObject({ differences: [] });
    expect(performance.now() - began).toBeLessThan(1000);
  });
  it("replays on a TestClock an accepted abort whose work never settles, waiting out the hour at once", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const target = jobOf({ timers: clock }, () => new Promise<never>(() => {}));
    dispatch(target, slow());
    dispatch(target, back(), { abort: true });
    await clock.advance(hour);
    const record = recording.record(target);
    recording[Symbol.dispose]();
    expect(record).toContain('"outcome":{"unsettled":true}');
    expect(record).toContain('"stop":{"job":{"$state":"job.idle","props":{"n":0}}}');
    const began = performance.now();
    expect(await replay(record, [job], (flow) => jobOf(flow, neverAnswering))).toMatchObject({ differences: [] });
    expect(performance.now() - began).toBeLessThan(1000);
  });
  it("replays an abort that declares a new transition, an abort of that one, and a second abort sent during its wait", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const target = jobOf({ timers: clock }, neverAnswering);
    dispatch(target, go());
    dispatch(target, re(), { abort: true }); // go's work answers this abort
    await clock.idle(); // re's transition is pending
    dispatch(target, back(), { abort: true }); // re's work answers this abort, after the next one
    dispatch(target, back(), { abort: true }); // refused: back's abort is in progress
    await clock.idle();
    const record = recording.record(target);
    recording[Symbol.dispose]();
    const calls = JSON.parse(record).steps.map((step: { calls: unknown[] }) => step.calls.length);
    expect(calls).toEqual([0, 1, 0, 1]);
    expect(record).toContain('"stop":{"job":{"$state":"job.idle","props":{"n":0}}}');
    expect(await replay(record, [job], (flow) => jobOf(flow, neverAnswering))).toMatchObject({ differences: [] });
  });
  it("puts the answer of a work that settles after a refused abort in the abort's step, and replays it", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const answersLater: Work = (_args, { answer }) =>
      new Promise((resolve) => clock.setTimeout(() => resolve(answer.did()), 10));
    const target = jobOf({ timers: clock }, answersLater);
    dispatch(target, go());
    dispatch(target, poke(), { abort: true }); // refused: the go goes on
    await clock.advance(20);
    const record = recording.record(target);
    recording[Symbol.dispose]();
    const steps = JSON.parse(record).steps.map((step: { abort: boolean; calls: unknown[] }) => [
      step.abort,
      step.calls.length,
    ]);
    expect(steps).toEqual([
      [false, 0],
      [true, 1],
    ]);
    expect(await replay(record, [job], (flow) => jobOf(flow, neverAnswering))).toMatchObject({ differences: [] });
  });
  it("replays an accepted abort of a transition one of whose works settled before it and one did not", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const target = pairOf({ timers: clock });
    dispatch(target, go());
    await clock.idle(); // the pair's work settled
    dispatch(target, back(), { abort: true });
    await clock.idle();
    const record = recording.record(target);
    recording[Symbol.dispose]();
    expect(JSON.parse(record).steps.map((step: { calls: Array<{ node: string }> }) => step.calls[0]?.node)).toEqual([
      "pair",
      "pair.part",
    ]);
    expect(await replay(record, [pair, part], pairOf)).toMatchObject({ differences: [] });
  });
  it("replays a transition the build itself starts, which ends at its timeout", async () => {
    // The build sends slow and the work never answers, so the replay moves its clock before it has the lock.
    const starting = (flow: FlowConfig) => {
      const target = jobOf(flow, neverAnswering);
      dispatch(target, slow());
      return target;
    };
    using recording = recordSessions();
    const clock = new TestClock();
    const target = starting({ timers: clock });
    await clock.advance(hour);
    expect(await replay(recording.record(target), [job], starting)).toMatchObject({ differences: [] });
  });
  it("keeps the outcome a declared handler refused with, by its name, and its data, which the failed end reads", async () => {
    using recording = recordSessions();
    const target = loadOf({});
    await sendAll(target, start());
    expect(target.load.code).toBe(410);
    const record = recording.record(target);
    expect(record).toContain('"outcome":{"data":{"code":410},"outcome":"gone"}');
    expect(await replay(record, [load], loadOf)).toMatchObject({ differences: [] });
  });
  it("replays a product that has no implementation of its declared handlers yet, recorded on its dummies", async () => {
    const bare = (flow: FlowConfig) => {
      const target = { level: { n: 0 } };
      applyFlow(target, [level], () => {}, flow);
      return target;
    };
    using recording = recordSessions();
    const target = bare({});
    using _world = dummies(target);
    await sendAll(target, add(), add());
    expect(target.level.n).toBe(2);
    expect(await replay(recording.record(target), [level], bare)).toMatchObject({ differences: [] });
  });
  it("replays a background handler's answers, each a step of its own, with their data", async () => {
    using recording = recordSessions();
    const target = potOf({});
    await sendAll(target, heat(), heat());
    expect(target.pot.n).toBe(2);
    const record = recording.record(target);
    expect(record).toContain('"signal":"pot.hot.cool:cooled"');
    expect(await replay(record, [pot], potOf)).toMatchObject({ differences: [] });
  });
  it("replays a background handler's answer on the node the record names, though the nodes answered in the reverse of the order they started in", async () => {
    const answers = new Map<string, () => void>();
    let answered = 0;
    const trayOf = (flow: FlowConfig) => {
      const target = { tray: { cups: cup.items() } };
      applyFlow(
        target,
        [tray],
        (sm) =>
          sm.implement(
            cupHot.cool,
            ({ key }, { answer }) =>
              new Promise((resolve) => answers.set(key, () => resolve(answer.cupCooled({ n: ++answered })))),
          ),
        flow,
      );
      return target;
    };
    using recording = recordSessions();
    const target = trayOf({});
    dispatch(target, put({ key: "a" }));
    dispatch(target, put({ key: "b" }));
    answers.get("b")?.();
    await turn(); // b's answer folded
    answers.get("a")?.();
    await turn();
    const record = recording.record(target);
    expect(JSON.parse(record).steps.map((step: { payload: { path?: string } }) => step.payload.path)).toEqual([
      undefined,
      undefined,
      "tray.cups[b]",
      "tray.cups[a]",
    ]);
    expect(await replay(record, [tray, cup], trayOf)).toMatchObject({ differences: [] });
  });
  it("replays a background handler's timedOut by moving its clock until the engine answers it", async () => {
    const clock = new TestClock();
    using recording = recordSessions();
    const target = kilnOf({ timers: clock });
    dispatch(target, light());
    await clock.advance(minute);
    expect(target.kiln.n).toBe(1);
    const record = recording.record(target);
    expect(record).toContain('"signal":"kiln.lit.read:late"');
    let replayClock: TestClock | undefined;
    const { differences } = await replay(record, [kiln], (flow) => {
      replayClock = flow.timers;
      return kilnOf(flow);
    });
    expect(differences).toEqual([]);
    expect(replayClock?.now).toBe(minute);
  });
  // A plain object is data, which a record keeps whole; an Error comes back with its name and message.
  it.each([
    [{ side: "left" }, '"crack":{"side":"left"}'],
    [new RangeError("too hot"), '"crack":{"$error":{"message":"too hot","name":"RangeError"}}'],
  ])("replays a background handler's threw by failing its call with the recorded error, and the engine answers it with that error: %o", async (thrown, crack) => {
    using recording = recordSessions();
    const build = crackingKilnOf(thrown);
    const target = build({});
    await dispatch(target, light()).done();
    expect(target.kiln.crack).toEqual(thrown);
    const record = recording.record(target);
    expect(record).toContain('"signal":"kiln.lit.read:cracked"');
    const { differences, replayed } = await replay(record, [kiln], build);
    expect(differences).toEqual([]);
    expect(replayed).toContain(crack);
  });
  it("replays a transition handler's timedOut by moving its clock until the engine answers it", async () => {
    const clock = new TestClock();
    using recording = recordSessions();
    const target = ovenOf({ timers: clock });
    dispatch(target, light());
    await clock.advance(minute);
    expect(String(stateVar(target.oven))).toBe("oven.cold");
    const record = recording.record(target);
    expect(record).toContain('"outcome":"late"');
    let replayClock: TestClock | undefined;
    const { differences } = await replay(record, [oven], (flow) => {
      replayClock = flow.timers;
      return ovenOf(flow);
    });
    expect(differences).toEqual([]);
    expect(replayClock?.now).toBe(minute);
  });
  it("refuses, before anything runs, a record that names an outcome its handler does not declare", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const kilnTarget = kilnOf({ timers: clock });
    dispatch(kilnTarget, light());
    await clock.advance(minute);
    const loadTarget = loadOf({});
    await sendAll(loadTarget, start());
    // A background handler's answer, named by its step, and a transition handler's refusal, named by its call.
    const kilnRecord = recording
      .record(kilnTarget)
      .replace('"signal":"kiln.lit.read:late"', '"signal":"kiln.lit.read:boiled"')
      .replace('"outcome":"late"', '"outcome":"boiled"');
    const loadRecord = recording.record(loadTarget).replace('"outcome":"gone"', '"outcome":"lost"');
    recording[Symbol.dispose]();
    let builds = 0;
    const counted =
      <T>(build: (flow: FlowConfig) => T) =>
      (flow: FlowConfig) => {
        builds += 1;
        return build(flow);
      };
    await expect(replay(kilnRecord, [kiln], counted(kilnOf))).rejects.toThrow(
      "replay: cannot replay this record: the definitions given declare no outcome kiln.lit.read:boiled",
    );
    await expect(replay(loadRecord, [load], counted(loadOf))).rejects.toThrow(
      "replay: cannot replay this record: the definitions given declare no outcome transition load.on:lost",
    );
    expect(builds).toBe(0);
  });
  it("leaves a background handler's answer that no open call on its node takes to the differences, with its clock still", async () => {
    // The record starts with the kiln lit, so the replay starts it lit, and no background handler runs for a start.
    let answerReading: (() => void) | undefined;
    const readingKilnOf = (flow: FlowConfig) => {
      const target = { kiln: { n: 0, crack: null } };
      applyFlow(
        target,
        [kiln],
        (sm) =>
          sm.implement(
            kilnLit.read,
            (_args, { answer }) => new Promise((resolve) => (answerReading = () => resolve(answer.reading()))),
          ),
        flow,
      );
      return target;
    };
    const target = readingKilnOf({});
    dispatch(target, light());
    using recording = recordSessions();
    answerReading?.();
    await turn();
    const record = recording.record(target);
    expect(record).toContain('"signal":"kiln.lit.read:reading"');
    // A heartbeat the object keeps on its timers: a replay that moved its clock looking for the step would run it.
    let beats = 0;
    const { differences } = await replay(record, [kiln], (flow) => {
      const beat = () => {
        beats += 1;
        if (beats < 100) {
          flow.timers.setTimeout(beat, 1000);
        }
      };
      flow.timers.setTimeout(beat, 1000);
      return readingKilnOf(flow);
    });
    expect(beats).toBe(0);
    expect(differences).toHaveLength(1);
    expect(differences[0]).toMatch(/^step 0:/);
  });
  it("refuses a record written while a transition is pending, a refused abort after it included, and one that starts while a transition is pending", async () => {
    const clock = new TestClock();
    const recording = recordSessions();
    const target = jobOf({ timers: clock }, neverAnswering);
    dispatch(target, slow());
    dispatch(target, poke(), { abort: true }); // refused: the slow goes on
    const atEnd = recording.record(target);
    recording[Symbol.dispose]();
    const later = recordSessions();
    dispatch(target, back(), { abort: true }); // the abort of the slow sent before this recording
    await clock.idle();
    const atStart = later.record(target);
    later[Symbol.dispose]();
    for (const record of [atEnd, atStart]) {
      await expect(replay(record, [job], (flow) => jobOf(flow, neverAnswering))).rejects.toThrow(
        "cannot replay this record: a transition was pending where the record starts or ends",
      );
    }
  });
  it("marks a record unreplayable while one of the transitions a dispatch declared is pending, though the other ended", async () => {
    const run = defineSignal("run");
    const workerOf = <N extends string>(name: N) => {
      const worker = defineState<{ n: number }>()
        .name(name)
        .signals({ run })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(worker.idle, {
        signals: { run: (s) => StateResult.transition(worker.done(s), worker.running(s), worker.failed(s)) },
      });
      const workerDone = defineFlow(worker.done, {
        handlers: { work: { on: "transition", args: () => ({}), outcomes: { done: ok() } } },
      });
      return { worker, workerDone };
    };
    const { worker: fast, workerDone: fastDone } = workerOf("fast");
    const { worker: stuck, workerDone: stuckDone } = workerOf("stuck");
    const clock = new TestClock();
    using recording = recordSessions();
    const target = { fast: { n: 0 }, stuck: { n: 0 } };
    applyFlow(
      target,
      [fast, stuck],
      (sm) => {
        sm.implement(fastDone.work, async (_args, { answer }) => answer.done());
        sm.implement(stuckDone.work, neverAnswering);
      },
      { timers: clock },
    );
    dispatch(target, run());
    await clock.idle(); // fast's work answered, and its end committed
    expect([String(target.fast), String(target.stuck)]).toEqual(["fast.done(n=0)", "stuck.running(n=0)"]);
    expect(JSON.parse(recording.record(target)).cannotReplay).toBe(
      "a transition was pending where the record starts or ends",
    );
  });
  it("replays from the middle of a session and reports the first difference once the reducer changed", async () => {
    threshold = 2;
    const target = meter({});
    await sendAll(target, add()); // before the recording: low at 1
    const recording = recordSessions();
    await sendAll(target, add(), add()); // high at 2, its enter handler runs, then 3
    const record = recording.record(target);
    recording[Symbol.dispose]();
    expect(await replay(record, [level], meter)).toMatchObject({ differences: [] });
    threshold = 3; // the first add now stays low, and the second enters high
    const { differences: found } = await replay(record, [level], meter);
    threshold = 2;
    expect(found[0]).toMatch(/^step 0:/);
    expect(found).toHaveLength(2); // steps 0 and 1 make their enter call apart; both runs end high at 3
  });
  it("reports a changed commit when the states at the end agree", async () => {
    threshold = 10;
    const recording = recordSessions();
    const target = meter({});
    await sendAll(target, add(), reset());
    const record = recording.record(target);
    recording[Symbol.dispose]();
    by = 2; // add now commits 2, and reset still ends at 0
    const { differences: found } = await replay(record, [level], meter);
    [threshold, by] = [2, 1];
    // The commit of step 0 shows in the states step 1 found.
    expect(found.map((difference) => difference.split(":")[0])).toEqual(["step 1"]);
    expect(found[0]).toMatch(/"n":1.*\n.*"n":2/);
  });
  it("starts a replay in the middle of a session from states that hold an empty Items, the shelf's book listed too", async () => {
    const target = shelfOf({});
    await sendAll(target, put({ key: "a" }), take({ key: "a" })); // used, with no book
    const recording = recordSessions();
    await sendAll(target, put({ key: "b" }));
    const record = recording.record(target);
    recording[Symbol.dispose]();
    expect(record).toContain('"start":{"shelf":{"$state":"shelf.used","props":{"books":{"$items":[],"of":"book"}}}}');
    expect(await replay(record, [shelf, book], shelfOf)).toMatchObject({ differences: [] });
  });
  it("replays a row that adds to a keyed set the start holds: the set is rebuilt with the key function of the built object's own", async () => {
    const record = await recordPutB(rackOf);
    expect(record).toContain(
      '"tracks":{"$items":[["a",{"$state":"track.on","props":{"id":"a"}}]],"of":"track","keyed":true}',
    );
    expect(await replay(record, [rack], rackOf)).toMatchObject({ differences: [] });
  });
  it("replays a row that adds to a keyed set nested in an item of another keyed set, both held by the initial states", async () => {
    const record = await recordPutB(storeOf);
    expect(record).toContain(
      '"stop":{"store":{"$state":"store.on","props":{"bins":{"$items":[["b",{"$state":"bin.on","props":{"name":"b","tracks":{"$items":[["a",{"$state":"track.on","props":{"id":"a"}}],["b",{"$state":"track.on","props":{"id":"b"}}]],"of":"track","keyed":true}',
    );
    expect(await replay(record, [store], storeOf)).toMatchObject({ differences: [] });
  });
  it("refuses a record that holds a keyed set of a definition the object build returns holds no keyed set of, saying what it must hold", async () => {
    const record = await recordPutB(rackOf);
    // The object's initial states hold the rack's tracks as a map.
    await expect(replay(record, [rack], (flow) => rackOf(flow, track.items()))).rejects.toThrow(
      "track: a keyed set of it is rebuilt, and no keyed set of it is found to take its key function from; the object build returns must hold a keyed set of that definition in its initial states, all of them built with one key function",
    );
  });
  it("refuses a record whose keyed set was built with another key function than the object build returns holds, naming the definition", async () => {
    const record = await recordPutB((flow) => rackOf(flow, track.items({ key: (t) => `k:${t.id}` })));
    await expect(replay(record, [rack], rackOf)).rejects.toThrow(
      "track: a keyed set of it is rebuilt, and the key function found does not file the item printed under k:a there: the printed set was built with another",
    );
  });
  it("reads the key functions from a first object built with its handlers off and disposed, and builds once for a record with no keyed set", async () => {
    for (const [tracks, builds] of [
      [track.items({ key: (t) => t.id }), 2],
      [track.items(), 1],
    ] as const) {
      const recording = recordSessions();
      const record = recording.record(deckOf({}, tracks));
      recording[Symbol.dispose]();
      expect(record).toContain('"signal":"flip"');
      enterCalls = 0;
      const built: object[] = [];
      const replayed = await replay(record, [deck], (flow) => {
        built.push(deckOf(flow, tracks));
        return built[built.length - 1];
      });
      expect(replayed).toMatchObject({ differences: [] });
      expect([enterCalls, built.length]).toEqual([0, builds]);
      expect(() => dispatch(built[0], flip())).toThrow("is disposed");
    }
  });
  it("refuses a record that names a definition no given definition is or holds at any depth", async () => {
    const recording = recordSessions();
    const target = shelfOf({});
    await sendAll(target, put({ key: "a" }));
    const record = recording.record(target);
    recording[Symbol.dispose]();
    // The record names the shelf's Items as of novel: a definition renamed since the recording.
    await expect(replay(record.replaceAll('"of":"book"', '"of":"novel"'), [shelf], shelfOf)).rejects.toThrow(
      "novel is named, which the definitions given do not hold",
    );
  });
  it("runs no handler of the object it built once it returns", async () => {
    const recording = recordSessions();
    const target = switchOf({});
    await turn();
    const record = recording.record(target);
    recording[Symbol.dispose]();
    expect(record).toContain('"signal":"flip"');
    enterCalls = 0;
    expect(await replay(record, [toggle], switchOf)).toMatchObject({ differences: [] });
    await turn();
    await turn();
    expect(enterCalls).toBe(0);
  });
});
describe("parsePrint", () => {
  const byId = (t: { id: string }) => t.id;
  const print = printValue(rack.on({ tracks: track.items({ key: byId }).with(track.on({ id: "a" })) }));
  it("reads a keyed set back as a keyed set with the key function of the set given of its definition, and prints it as it was", () => {
    const parsed = parsePrint(print, [rack], [track.items({ key: byId })]);
    expect(printValue(parsed)).toBe(print);
    expect([...parsed.tracks.with(track.on({ id: "b" })).keys()]).toEqual(["a", "b"]);
  });
  it("throws for a keyed set whose definition no set given has, naming it and what to pass", () => {
    expect(() => parsePrint(print, [rack])).toThrow(
      "track: a keyed set of it is rebuilt, and no keyed set of it is found to take its key function from; pass parsePrint a keyed set of that definition as its third argument, or several built with one key function",
    );
  });
  it("throws for two sets given of one definition whose key functions are not the same function", () => {
    const sets = [track.items({ key: byId }), track.items({ key: (t) => t.id })];
    expect(() => parsePrint(print, [rack], sets)).toThrow(
      "track: a keyed set of it is rebuilt, and the keyed sets of it found have different key functions; pass parsePrint a keyed set of that definition as its third argument, or several built with one key function",
    );
  });
  it("reads an Items with no keyed mark as a map, and needs no set", () => {
    const unmarked = printValue(rack.on({ tracks: track.items().with("a", track.on({ id: "a" })) }));
    const parsed = parsePrint(unmarked, [rack]);
    expect(printValue(parsed)).toBe(unmarked);
    expect([...parsed.tracks.with("b", track.on({ id: "b" })).keys()]).toEqual(["a", "b"]);
  });
});
