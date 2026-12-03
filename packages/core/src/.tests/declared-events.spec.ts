import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  addFlowTap,
  applyFlow,
  consoleLogHandler,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  type FlowTapStep,
  type Items,
  isIn,
  listen,
  lock,
  ok,
  ResultCollector,
  rejected,
  type StateFlowLogEntry,
  type StateInstance,
  StateResult,
  setConsoleLogSilenced,
  settled,
  stateVar,
} from "..";
import type { EventRef } from "../state";

/**
 * Declared events: a state declares its events, `.events({ <name>: (before, after, ctx) => payload | undefined })`,
 * and `listen(target, state.events.<name>, listener)` hears them. The engine decides them at its delivery points: a
 * commit made while no lock is held or being taken, at once after it; a declared transition's temp step, as its wait
 * starts, and the step that ends it; and a lock's release, for every other commit made while the lock was held or
 * being taken. Each point compares the states of the last delivery point with the committed ones, and each payload
 * reaches each listener on a later turn of the flow's timers.
 */
describe("declared events", () => {
  const rename = defineSignal<{ id: string; name: string }>("rename");
  const renameAll = defineSignal("renameAll");
  const join = defineSignal<{ id: string }>("join");
  const leave = defineSignal<{ id: string }>("leave");
  const warm = defineSignal("warm");
  const cut = defineSignal("cut");
  const open = defineSignal("open");

  /** The variant `after` holds when it is another than `before`'s: what a state's `variant` event tells. */
  const entered = <I extends StateInstance<any, any, any, any>>(before: I | undefined, after: I | undefined) =>
    after !== undefined && stateVar(after) !== (before && stateVar(before)) ? String(stateVar(after)) : undefined;

  /** A member of a room, by key: rename and renameAll change its name. */
  const member = defineState<{ name: string }>()
    .name("member")
    .signals({ rename, renameAll })
    .variant("in", { initial: true })
    .events({
      renamed: (before, after) =>
        before !== undefined && after !== undefined && before.name !== after.name
          ? { from: before.name, to: after.name }
          : undefined,
      joined: (before, after) => (before === undefined && after !== undefined ? after.name : undefined),
      left: (before, after) => (before !== undefined && after === undefined ? before.name : undefined),
    })
    .build();
  defineFlow(member.in, {
    signals: {
      rename: (m, { id, name }, ctx) => (ctx.key === id ? { name } : m),
      renameAll: (m) => ({ name: `${m.name}!` }),
    },
  });

  /** A room holding members by key; renameAll counts in `renames` too. */
  const room = defineState<{ renames: number; members: Items<typeof member> }>()
    .name("room")
    .signals({ join, leave, renameAll })
    .holds({ members: member })
    .variant("open", { initial: true })
    .events({
      renamedAll: (before, after) =>
        before !== undefined && after !== undefined && before.renames !== after.renames ? after.renames : undefined,
    })
    .build();
  defineFlow(room.open, {
    signals: {
      join: (r, { id }) => ({ ...r, members: r.members.with(id, member.in({ name: id })) }),
      leave: (r, { id }) => ({ ...r, members: r.members.without(id) }),
      renameAll: (r) => ({ ...r, renames: r.renames + 1 }),
    },
  });

  /** A lamp whose warm is a declared transition, through the temp warming; its work is the test's. cut, sent as an
   * abort, takes the warming lamp back to off. */
  const lamp = defineState<{ n: number }>()
    .name("lamp")
    .signals({ warm, cut })
    .variant("off", { initial: true })
    .variant("warming", { transitional: true })
    .variant("on", { async: true })
    .events({ variant: entered })
    .build();
  defineFlow(lamp.off, {
    signals: {
      warm: (l) => StateResult.transition(lamp.on(l), lamp.warming(l), lamp.off(l), { timeoutMs: 60_000 }),
    },
  });
  defineFlow(lamp.warming, { signals: { cut: (l) => lamp.off(l) } });
  const lampOn = defineFlow(lamp.on, {
    handlers: { heat: { on: "transition", args: () => ({}), outcomes: { warmedUp: ok(), burnt: rejected() } } },
  });

  /** A microphone: open enters live, whose background handler, the test's, answers opened, which takes it to
   * streaming. */
  const mic = defineState<{ n: number }>()
    .name("mic")
    .signals({ open })
    .variant("off", { initial: true })
    .variant("live")
    .variant("streaming")
    .events({ variant: entered })
    .build();
  defineFlow(mic.off, { signals: { open: (m) => mic.live(m) } });
  const micLive = defineFlow(mic.live, {
    handlers: {
      openTrack: { on: "background", args: () => ({}), outcomes: { opened: ok().row((m) => mic.streaming(m)) } },
    },
  });
  defineFlow(mic.streaming, {});

  /** A clock that nothing changes: its event reads the room at the two points. */
  const clock = defineState<{ hour: number }, { room: typeof room }>()
    .name("clock")
    .variant("still", { initial: true })
    .events({
      roomRenamed: (_before, _after, ctx) => {
        const { before, after } = ctx.read("room");
        return before.renames !== after.renames ? `${before.renames}->${after.renames}` : undefined;
      },
    })
    .build();

  /** A target of every state above, the room holding members a and b; its lamp's transition handler and its mic's
   * background handler answer when told. */
  function applyAll() {
    const entries: StateFlowLogEntry[] = [];
    const warmUps: Array<() => void> = [];
    const burnOuts: Array<() => void> = [];
    const answers: Array<() => void> = [];
    const target = {
      room: {
        renames: 0,
        members: member
          .items()
          .with("a", member.in({ name: "a" }))
          .with("b", member.in({ name: "b" })),
      },
      lamp: { n: 0 },
      mic: { n: 0 },
      clock: { hour: 0 },
    };
    applyFlow(
      target,
      [room, lamp, mic, clock],
      (sm) => {
        sm.implement(
          lampOn.heat,
          (_args, { answer }) =>
            new Promise((resolve) => {
              warmUps.push(() => resolve(answer.warmedUp()));
              burnOuts.push(() => resolve(answer.burnt()));
            }),
        );
        sm.implement(
          micLive.openTrack,
          (_args, { answer }) => new Promise((resolve) => answers.push(() => resolve(answer.opened()))),
        );
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );
    return { target, entries, warmUps, burnOuts, answers };
  }

  /** Every payload `event` delivers on `target`, with where it was decided, as `<path>: <payload>`. */
  function heard(target: object, event: EventRef): string[] {
    const lines: string[] = [];
    listen(target, event, (payload, { path }) => lines.push(`${path}: ${JSON.stringify(payload)}`));
    return lines;
  }

  // Log entries arrive on later microtasks and payloads on later timer turns; a timer turn is after all of them.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("the delivery points", () => {
    it("a commit made while no lock is held is told at once: its entry lists the events, and each payload reaches each listener on a later turn, in order", async () => {
      const { target, entries } = applyAll();
      const first = heard(target, member.events.renamed);
      const second = heard(target, member.events.renamed);

      dispatch(target, renameAll());
      expect(first).toEqual([]);
      await tick();

      const renamed = ['room.members[a]: {"from":"a","to":"a!"}', 'room.members[b]: {"from":"b","to":"b!"}'];
      expect(first).toEqual(renamed);
      expect(second).toEqual(renamed);
      expect(entries[0].events).toEqual([
        { event: "room.renamedAll", stateName: "room" },
        { event: "member.renamed", stateName: "room.members[a]" },
        { event: "member.renamed", stateName: "room.members[b]" },
        { event: "clock.roomRenamed", stateName: "clock" },
      ]);
    });

    it("commits made while a lock is held are told at its release, compared with the states of the last delivery point: a node changed twice tells once, and the release writes an entry of its own, of kind release", async () => {
      const { target, entries } = applyAll();
      const renamed = heard(target, member.events.renamed);
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }));
        send(rename({ id: "a", name: "y" }));
        await tick();
        expect(renamed).toEqual([]);
      }
      await tick();

      expect(renamed).toEqual(['room.members[a]: {"from":"a","to":"y"}']);
      expect(entries.map((entry) => [entry.signal, entry.messageKind, entry.events.length])).toEqual([
        [String(rename({ id: "a", name: "x" })), "signal", 0],
        [String(rename({ id: "a", name: "y" })), "signal", 0],
        ["release", "release", 1],
      ]);
      expect(entries[2]).toMatchObject({
        finalResult: "OK",
        events: [{ event: "member.renamed", stateName: "room.members[a]" }],
      });
    });

    it("a declared transition's end that commits while a lock is being taken is told at once, and that lock's release tells nothing more", async () => {
      const { target, entries, warmUps } = applyAll();
      const lit = heard(target, lamp.events.variant);
      dispatch(target, warm());
      await tick();
      expect(lit).toEqual(['lamp: "lamp.warming"']);

      const taking = lock(target);
      warmUps[0]();
      const send = await taking;
      await tick();
      expect(String(stateVar(target.lamp))).toBe("lamp.on");
      expect(lit).toEqual(['lamp: "lamp.warming"', 'lamp: "lamp.on"']);

      await send[Symbol.asyncDispose]();
      await tick();
      expect(entries.map((entry) => [entry.transition, entry.events.length])).toEqual([
        ["temp", 1],
        ["final", 1],
      ]);
    });

    it("under a held lock, a declared transition's temp step is told as its wait starts and its end as it commits, each in its own entry; the release tells nothing", async () => {
      const { target, entries, warmUps } = applyAll();
      const lit = heard(target, lamp.events.variant);
      const send = await lock(target);
      const warming = send(warm());
      await tick();
      expect(lit).toEqual(['lamp: "lamp.warming"']);
      expect(entries[0]).toMatchObject({ transition: "temp", events: [{ event: "lamp.variant", stateName: "lamp" }] });

      warmUps[0]();
      await warming.done();
      await tick();
      expect(lit).toEqual(['lamp: "lamp.warming"', 'lamp: "lamp.on"']);

      await send[Symbol.asyncDispose]();
      await tick();
      expect(entries.map((entry) => [entry.signal, entry.transition, entry.events.length])).toEqual([
        [String(warm()), "temp", 1],
        [String(warm()), "final", 1],
      ]);
    });

    it("a declared transition's failed end under a held lock is told as it commits too", async () => {
      const { target, burnOuts } = applyAll();
      const lit = heard(target, lamp.events.variant);
      const send = await lock(target);
      const warming = send(warm());
      await tick();
      burnOuts[0]();
      await warming.done();
      await tick();
      expect(lit).toEqual(['lamp: "lamp.warming"', 'lamp: "lamp.off"']);
      await send[Symbol.asyncDispose]();
    });

    it("a declared transition whose temp step a handler refuses commits its failed state, which is told as it commits too", async () => {
      // A kiln whose fire declares a transition through the temp firing, whose enter handler the test makes refuse.
      const fire = defineSignal("fire");
      const kiln = defineState<{ n: number }>()
        .name("kiln")
        .signals({ fire })
        .variant("cold", { initial: true })
        .variant("firing", { transitional: true })
        .variant("hot", { async: true })
        .variant("cracked")
        .events({ variant: entered })
        .build();
      defineFlow(kiln.cold, {
        signals: { fire: (k) => StateResult.transition(kiln.hot(k), kiln.firing(k), kiln.cracked(k)) },
      });
      const kilnFiring = defineFlow(kiln.firing, {
        handlers: { ignite: { on: "enter", args: () => ({}), outcomes: { wet: rejected() } } },
      });
      const target = { kiln: { n: 0 } };
      const entries: StateFlowLogEntry[] = [];
      applyFlow(target, [kiln], (sm) => sm.implement(kilnFiring.ignite, (_args, { answer }) => answer.wet()), {
        logHandlers: [(entry) => entries.push(entry)],
      });
      const state = heard(target, kiln.events.variant);
      const send = await lock(target);
      send(fire());
      await tick();
      expect(state).toEqual(['kiln: "kiln.cracked"']);
      expect(entries.map((entry) => [entry.transition, entry.events.length])).toEqual([["failed", 1]]);
      await send[Symbol.asyncDispose]();
    });

    it("an accepted abort's step under a held lock is told as it commits: it is where the aborted transition ended", async () => {
      const { target, warmUps } = applyAll();
      const lit = heard(target, lamp.events.variant);
      const send = await lock(target);
      void send(warm());
      await tick();
      const cutting = send(cut(), { abort: true });
      // The abort waits for the aborted work, which settles here.
      warmUps[0]();
      await cutting.done();
      await tick();
      expect(lit).toEqual(['lamp: "lamp.warming"', 'lamp: "lamp.off"']);
      await send[Symbol.asyncDispose]();
    });

    it("decides a transition's end before the work's commit delegate runs, so what the delegate starts is heard after the end", async () => {
      const order: string[] = [];
      const target = { lamp: { n: 0 } };
      let warmUp = () => {};
      applyFlow(
        target,
        [lamp],
        (sm) => {
          sm.implement(
            lampOn.heat,
            (_args, { answer }) =>
              new Promise((resolve) => {
                const started = () => setTimeout(() => order.push("what the delegate started"), 0);
                warmUp = () => resolve(answer.warmedUp().onCommit(started));
              }),
          );
        },
        { logHandlers: [() => {}] },
      );
      listen(target, lamp.events.variant, (payload) => order.push(`event ${String(payload)}`));
      const send = await lock(target);
      const warming = send(warm());
      await tick();
      warmUp();
      await warming.done();
      await tick();
      expect(order).toEqual(["event lamp.warming", "event lamp.on", "what the delegate started"]);
      await send[Symbol.asyncDispose]();
    });

    it("a commit made while a lock is being taken that is no step of a transition is told at that lock's release", async () => {
      const { target, warmUps, answers } = applyAll();
      const variants = heard(target, mic.events.variant);
      dispatch(target, open());
      dispatch(target, warm());
      // The answer waits behind the pending transition.
      answers[0]();
      await tick();
      expect(variants).toEqual(['mic: "mic.live"']);

      const taking = lock(target);
      // The lamp's end, then the answer's step, both while the lock is being taken.
      warmUps[0]();
      const send = await taking;
      await tick();
      expect(String(stateVar(target.mic))).toBe("mic.streaming");
      expect(variants).toEqual(['mic: "mic.live"']);

      await send[Symbol.asyncDispose]();
      await tick();
      expect(variants).toEqual(['mic: "mic.live"', 'mic: "mic.streaming"']);
    });

    it("a delivery point that finds nothing changed decides nothing: no top-level event runs, and a release writes no entry", async () => {
      const { target, entries } = applyAll();
      const read = heard(target, clock.events.roomRenamed);
      {
        await using send = await lock(target);
        send(rename({ id: "nobody", name: "x" }));
      }
      await tick();

      expect(read).toEqual([]);
      expect(entries.map((entry) => [entry.signal, entry.events])).toEqual([
        [String(rename({ id: "nobody", name: "x" })), []],
      ]);
    });

    it("a lock released after disposeFlow decides nothing", async () => {
      const { target, entries } = applyAll();
      const send = await lock(target);
      send(renameAll());
      disposeFlow(target);
      await send[Symbol.asyncDispose]();
      await tick();

      expect(entries.map((entry) => entry.signal)).toEqual([String(renameAll())]);
    });
  });

  /** A release writes its entry only when a step whose own entry is written committed under the lock since the last
   * delivery point; the listeners hear what it decided either way. */
  describe("the release's entry and muted sends", () => {
    /** Each entry as its signal, its kind and the nodes of its events. */
    const written = (entries: StateFlowLogEntry[]) =>
      entries.map((entry) => [entry.signal, entry.messageKind, entry.events.map(({ stateName }) => stateName)]);

    it("a lock whose only send is muted writes no entry, and its listener hears the event", async () => {
      const { target, entries } = applyAll();
      const renamed = heard(target, member.events.renamed);
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }), { mute: true });
      }
      await tick();

      expect(renamed).toEqual(['room.members[a]: {"from":"a","to":"x"}']);
      expect(entries).toEqual([]);
    });

    it("a lock whose send is not muted writes the release's entry", async () => {
      const { target, entries } = applyAll();
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }));
      }
      await tick();

      expect(written(entries)).toEqual([
        [String(rename({ id: "a", name: "x" })), "signal", []],
        ["release", "release", ["room.members[a]"]],
      ]);
    });

    it("a lock with a muted and an unmuted committing send writes one release entry with the events of both", async () => {
      const { target, entries } = applyAll();
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }), { mute: true });
        send(rename({ id: "b", name: "y" }));
      }
      await tick();

      expect(written(entries)).toEqual([
        [String(rename({ id: "b", name: "y" })), "signal", []],
        ["release", "release", ["room.members[a]", "room.members[b]"]],
      ]);
    });

    it('a send muted with "ignored" that commits writes its entry, and the release writes its own', async () => {
      const { target, entries } = applyAll();
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }), { mute: "ignored" });
      }
      await tick();

      expect(written(entries)).toEqual([
        [String(rename({ id: "a", name: "x" })), "signal", []],
        ["release", "release", ["room.members[a]"]],
      ]);
    });

    it("an Ignored send beside a muted committing one commits nothing, so the release writes no entry", async () => {
      const { target, entries } = applyAll();
      // cut has a row only in lamp.warming: on an off lamp it is Ignored.
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }), { mute: true });
        send(cut());
      }
      await tick();
      expect(written(entries)).toEqual([[String(cut()), "signal", []]]);
    });

    it("a lock whose only send commits nothing, then a lock whose only send is muted: the second writes no entry", async () => {
      const { target, entries } = applyAll();
      // No member has the key zz: the row returns its own instance, so the send commits and changes nothing.
      {
        await using send = await lock(target);
        send(rename({ id: "zz", name: "q" }));
      }
      await tick();
      {
        await using send = await lock(target);
        send(rename({ id: "b", name: "y" }), { mute: true });
      }
      await tick();

      expect(written(entries)).toEqual([[String(rename({ id: "zz", name: "q" })), "signal", []]]);
    });

    it("an unmuted commit told at a transition's delivery point, then only muted commits under the same lock: no release entry", async () => {
      const { target, entries, warmUps } = applyAll();
      {
        await using send = await lock(target);
        send(rename({ id: "a", name: "x" }));
        const warming = send(warm());
        warmUps[0]();
        await warming.done();
        send(rename({ id: "b", name: "y" }), { mute: true });
      }
      await tick();

      expect(written(entries)).toEqual([
        [String(rename({ id: "a", name: "x" })), "signal", []],
        [String(warm()), "signal", ["room.members[a]", "lamp"]],
        [String(warm()), "signal", ["lamp"]],
      ]);
    });

    it("a muted send that declares a transition, then a muted plain send, write nothing", async () => {
      const { target, entries, warmUps } = applyAll();
      const lit = heard(target, lamp.events.variant);
      const renamed = heard(target, member.events.renamed);
      {
        await using send = await lock(target);
        const warming = send(warm(), { mute: true });
        warmUps[0]();
        await warming.done();
        send(rename({ id: "a", name: "x" }), { mute: true });
      }
      await tick();

      expect(lit).toEqual(['lamp: "lamp.warming"', 'lamp: "lamp.on"']);
      expect(renamed).toEqual(['room.members[a]: {"from":"a","to":"x"}']);
      expect(entries).toEqual([]);
    });
  });

  describe("a background handler's answer, by where it folds", () => {
    it("folded while no lock is held, it is told at once", async () => {
      const { target, entries, answers } = applyAll();
      const variants = heard(target, mic.events.variant);
      dispatch(target, open());
      answers[0]();
      await settled(target);

      expect(variants).toEqual(['mic: "mic.live"', 'mic: "mic.streaming"']);
      expect(entries[1]).toMatchObject({
        signal: "mic.live.openTrack:opened",
        events: [{ event: "mic.variant", stateName: "mic" }],
      });
    });

    it("folded behind a transition a bare dispatch started, at its end, with no lock taken, it is told at once in the fold's own entry", async () => {
      const { target, entries, warmUps, answers } = applyAll();
      const variants = heard(target, mic.events.variant);
      dispatch(target, open());
      dispatch(target, warm());
      answers[0]();
      await tick();
      warmUps[0]();
      await tick();
      await tick();

      expect(variants).toEqual(['mic: "mic.live"', 'mic: "mic.streaming"']);
      expect(entries.map((entry) => entry.signal)).toEqual([
        String(open()),
        String(warm()),
        String(warm()),
        "mic.live.openTrack:opened",
      ]);
      expect(entries[3].events).toEqual([{ event: "mic.variant", stateName: "mic" }]);
    });

    it("folded under the lock that started it, while it is held, it is told at that lock's release with the send's commit", async () => {
      const { target, answers } = applyAll();
      const variants = heard(target, mic.events.variant);
      {
        await using send = await lock(target);
        const opening = send(open());
        answers[0]();
        await opening.done();
        await tick();
        expect(variants).toEqual([]);
      }
      await tick();

      expect(variants).toEqual(['mic: "mic.streaming"']);
    });

    it("folded while the lock that started it is being released, waiting for its pending transition, it is told by that release", async () => {
      const { target, entries, warmUps, answers } = applyAll();
      const variants = heard(target, mic.events.variant);
      const send = await lock(target);
      send(open());
      send(warm());
      const releasing = send[Symbol.asyncDispose]();
      answers[0]();
      await tick();
      warmUps[0]();
      await releasing;
      await tick();

      expect(variants).toEqual(['mic: "mic.live"', 'mic: "mic.streaming"']);
      expect(entries.map((entry) => entry.signal)).toEqual([
        String(open()),
        String(warm()),
        String(warm()),
        "mic.live.openTrack:opened",
        "release",
      ]);
      // The lamp's end told its own event as it committed; the answer folded after it, so the release tells the rest.
      expect(entries[2].events).toEqual([{ event: "lamp.variant", stateName: "lamp" }]);
      expect(entries[4].events).toEqual([{ event: "mic.variant", stateName: "mic" }]);
    });

    it("folded while another holder holds the lock, it is told at the release of the lock the engine takes for it, after the holder's release", async () => {
      const { target, entries, answers } = applyAll();
      const variants = heard(target, mic.events.variant);
      dispatch(target, open());
      const holder = await lock(target);
      answers[0]();
      await tick();
      holder(renameAll());
      await holder[Symbol.asyncDispose]();
      await settled(target);

      expect(variants).toEqual(['mic: "mic.live"', 'mic: "mic.streaming"']);
      expect(entries.map((entry) => [entry.signal, entry.events.map(({ event }) => event)])).toEqual([
        [String(open()), ["mic.variant"]],
        [String(renameAll()), []],
        ["release", ["room.renamedAll", "member.renamed", "member.renamed", "clock.roomRenamed"]],
        ["mic.live.openTrack:opened", []],
        ["release", ["mic.variant"]],
      ]);
    });
  });

  describe("the nodes", () => {
    it("a nested state's events run once per node that changed, in pre-order: the parent's before its items', items in their order, each with the node's path and key", async () => {
      const { target } = applyAll();
      const order: string[] = [];
      listen(target, room.events.renamedAll, (count, at) => order.push(`${at.path} ${String(at.key)} ${count}`));
      listen(target, member.events.renamed, ({ to }, at) => order.push(`${at.path} ${String(at.key)} ${to}`));

      dispatch(target, renameAll());
      await tick();

      expect(order).toEqual(["room undefined 1", "room.members[a] a a!", "room.members[b] b b!"]);
    });

    it("a node that appears or empties has no instance on that side: its builder gets undefined there", async () => {
      const { target } = applyAll();
      const joined = heard(target, member.events.joined);
      const left = heard(target, member.events.left);

      dispatch(target, join({ id: "c" }));
      dispatch(target, leave({ id: "a" }));
      await tick();

      expect(joined).toEqual(['room.members[c]: "c"']);
      expect(left).toEqual(['room.members[a]: "a"']);
    });

    it("a top-level state's events run at every point that changed anything, its own instance unchanged, and read other states through ctx.read, as the last point and this one find them", async () => {
      const { target } = applyAll();
      const read = heard(target, clock.events.roomRenamed);

      dispatch(target, renameAll());
      dispatch(target, warm());
      await tick();

      expect(read).toEqual(['clock: "0->1"']);
    });
  });

  describe("builders and listeners", () => {
    it("a builder's throw decides nothing: the entry lists the event with the throw, console.error reports it, and the point's other events are decided and delivered", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const poke = defineSignal("poke");
      const faulty = defineState<{ n: number }>()
        .name("faulty")
        .signals({ poke })
        .variant("only", { initial: true })
        .events({
          broken: () => {
            throw new Error("no payload");
          },
          poked: (before, after) => (before !== after ? after?.n : undefined),
        })
        .build();
      defineFlow(faulty.only, { signals: { poke: (f) => ({ n: f.n + 1 }) } });
      const entries: StateFlowLogEntry[] = [];
      const target = { faulty: { n: 0 } };
      applyFlow(target, [faulty], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
      const broken = heard(target, faulty.events.broken);
      const poked = heard(target, faulty.events.poked);

      dispatch(target, poke());
      await tick();

      expect(broken).toEqual([]);
      expect(poked).toEqual(["faulty: 1"]);
      expect(entries[0].events).toEqual([
        { event: "faulty.broken", stateName: "faulty", error: "Error: no payload" },
        { event: "faulty.poked", stateName: "faulty" },
      ]);
      expect(error).toHaveBeenCalledWith(
        "[SF/Object] the builder of faulty.broken on faulty threw:",
        expect.any(Error),
      );
    });

    it("the console log prints a line per decided event under its node, and the throw of one whose builder threw", () => {
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
      vi.spyOn(console, "groupCollapsed").mockImplementation(() => {});
      vi.spyOn(console, "groupEnd").mockImplementation(() => {});
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const entry = new ResultCollector("lamp", warm()).entry;
      entry.events.push(
        { event: "lamp.variant", stateName: "lamp" },
        { event: "lamp.broken", stateName: "lamp", error: "Error: no payload" },
      );
      setConsoleLogSilenced(false);
      try {
        consoleLogHandler(entry);
      } finally {
        setConsoleLogSilenced(null);
      }

      expect(lines).toContain("\tevent lamp.variant");
      expect(lines).toContain("\tevent lamp.broken threw Error: no payload");
    });

    it("a listener disposed after its payload was decided gets nothing; a listener's throw goes to console.error and the next listener still gets the payload", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { target } = applyAll();
      const kept: string[] = [];
      const disposed: string[] = [];
      listen(target, room.events.renamedAll, () => {
        throw new Error("listener");
      });
      listen(target, room.events.renamedAll, (count) => kept.push(`kept ${count}`));
      const listener = listen(target, room.events.renamedAll, (count) => disposed.push(`disposed ${count}`));

      dispatch(target, renameAll());
      listener[Symbol.dispose]();
      await tick();
      expect(kept).toEqual(["kept 1"]);
      expect(disposed).toEqual([]);
      expect(error).toHaveBeenCalledWith("[SF/Object] a listener of room.renamedAll threw:", expect.any(Error));
    });

    it("each listen() registers on its own: a function listened to twice hears each payload twice, and disposing one registration keeps the other", async () => {
      const { target } = applyAll();
      const got: number[] = [];
      const hear = (count: number) => got.push(count);
      listen(target, room.events.renamedAll, hear);
      const second = listen(target, room.events.renamedAll, hear);

      dispatch(target, renameAll());
      await tick();
      expect(got).toEqual([1, 1]);

      second[Symbol.dispose]();
      dispatch(target, renameAll());
      await tick();
      expect(got).toEqual([1, 1, 2]);
    });

    it("settled waits for the deliveries: once it resolves, every payload decided before reached its listeners", async () => {
      const { target } = applyAll();
      const renamed = heard(target, member.events.renamed);
      dispatch(target, renameAll());

      await settled(target);

      expect(renamed).toHaveLength(2);
    });

    it("a step's tap is told the events its delivery point decided; a step committed under a lock is told none", async () => {
      const { target } = applyAll();
      const steps: FlowTapStep[] = [];
      const remove = addFlowTap({
        dispatched: () => {},
        handled: () => {},
        ended: (_target, step) => steps.push(step),
      });
      try {
        dispatch(target, join({ id: "c" }));
        await using send = await lock(target);
        send(join({ id: "d" }));
      } finally {
        remove();
      }

      expect(steps.map((step) => step.events)).toEqual([
        [{ event: "member.joined", stateName: "room.members[c]" }],
        [],
      ]);
    });
  });

  describe("the declaration", () => {
    it("state.events.<name> is typed by the payload its builder returns, and the builder by the state's instances", () => {
      expectTypeOf(member.events.renamed).toEqualTypeOf<EventRef<{ from: string; to: string }>>();
      expectTypeOf(member.events.joined).toEqualTypeOf<EventRef<string>>();
      expectTypeOf(room.events.renamedAll).toEqualTypeOf<EventRef<number>>();
      expect(member.events.renamed.id).toBe("member.renamed");
    });
  });

  /** One state's events, with no lock held: decided at once after a commit, heard on a later turn. */
  describe("on one state", () => {
    const signals = { bump: defineSignal("bump"), go: defineSignal("go"), back: defineSignal("back") };

    it("an event reaches its listener on a later turn after a commit its builder gives a payload for; before is the last delivery point's instance, the initial one first; the entry lists the event it decided, and nothing for one that gave none", async () => {
      const counter = defineState<{ n: number }>()
        .name("counter")
        .signals(signals)
        .variant("idle", { initial: true })
        .variant("active")
        .events({
          grew: (before, after) =>
            before !== undefined && after !== undefined && after.n > before.n ? after.n : undefined,
        })
        .build();
      defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }), go: (s) => counter.active(s) } });
      const entries: StateFlowLogEntry[] = [];
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
      const heard: number[] = [];
      listen(target, counter.events.grew, (n) => heard.push(n));

      dispatch(target, signals.bump());
      expect(heard).toEqual([]);
      await settled(target);
      expect(heard).toEqual([1]);
      expect(entries[0]?.events).toEqual([{ event: "counter.grew", stateName: "counter" }]);

      dispatch(target, signals.go());
      await settled(target);
      expect(heard).toEqual([1]);
      expect(entries[1]?.events).toEqual([]);
    });

    it("an event on a variant's entry needs no data of the state: its builder gives a constant, which the listener hears once per entry", async () => {
      const counter = defineState<{ n: number }>()
        .name("counter")
        .signals(signals)
        .variant("idle", { initial: true })
        .variant("active")
        .events({ activated: (before, after) => (isIn(after, "active") && !isIn(before, "active") ? true : undefined) })
        .build();
      defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }), go: (s) => counter.active(s) } });
      defineFlow(counter.active, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {});
      const heard: boolean[] = [];
      listen(target, counter.events.activated, (payload) => heard.push(payload));

      dispatch(target, signals.bump());
      dispatch(target, signals.go());
      dispatch(target, signals.bump());
      await settled(target);
      expect(heard).toEqual([true]);
    });

    it("a state's events are decided and delivered in declaration order after one commit", async () => {
      const counter = defineState<{ n: number }>()
        .name("counter")
        .signals(signals)
        .variant("idle", { initial: true })
        .events({
          first: (before, after) => (before?.n !== after?.n ? "first" : undefined),
          second: (before, after) => (before?.n !== after?.n ? "second" : undefined),
        })
        .build();
      defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {});
      const heard: string[] = [];
      listen(target, counter.events.second, (name) => heard.push(name));
      listen(target, counter.events.first, (name) => heard.push(name));

      dispatch(target, signals.bump());
      await settled(target);
      expect(heard).toEqual(["first", "second"]);
    });

    it("a throwing builder is listed with its throw in the entry, reported on console.error, and delivers nothing; the commit stands", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const counter = defineState<{ n: number }>()
          .name("counter")
          .signals(signals)
          .variant("idle", { initial: true })
          .events({
            broken: () => {
              throw new Error("no");
            },
          })
          .build();
        defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
        const entries: StateFlowLogEntry[] = [];
        const target = { counter: { n: 0 } };
        applyFlow(target, [counter], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
        const heard: unknown[] = [];
        listen(target, counter.events.broken, (payload) => heard.push(payload));

        dispatch(target, signals.bump());
        await settled(target);
        expect(target.counter.n).toBe(1);
        expect(heard).toEqual([]);
        expect(entries[0]?.events).toEqual([
          { event: "counter.broken", stateName: "counter", error: expect.stringContaining("no") },
        ]);
        expect(error).toHaveBeenCalledWith(
          "[SF/Object] the builder of counter.broken on counter threw:",
          expect.any(Error),
        );
      } finally {
        error.mockRestore();
      }
    });
  });
});
