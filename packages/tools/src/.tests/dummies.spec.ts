import {
  applyFlow,
  type DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type HandlerRef,
  type InstanceOf,
  ignored,
  isIn,
  lock,
  ok,
  ResultKind,
  rejected,
  StateResult,
  threw,
} from "@state-flow/core";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  microphoneLive,
  microphoneSignals,
  microphoneState,
  type OpenStream,
} from "../../../core/examples/microphone/microphone.state";
import { type Dummies, dummies, standInBox, TestClock, type WalkSubject, walk } from "..";

/**
 * The dummies of a target: one for every handler its flow declares, so a product written before its handlers runs on
 * them. Each case builds a kettle that registers no handler, as such a product does.
 */
describe("dummies", () => {
  type Lid = { close(): void };
  const signals = { boil: defineSignal("boil"), dropLid: defineSignal("dropLid"), unplug: defineSignal("unplug") };
  const kettle = defineState<{ temp: number; lid: DisposableBox<Lid> | null }>()
    .name("kettle")
    .signals(signals)
    .variant("cold", { initial: true })
    .variant("heating", { transitional: true })
    .variant("hot", { async: true })
    .build();
  defineFlow(kettle.cold, {
    signals: {
      boil: (k) => StateResult.transition(kettle.hot(k), kettle.heating(k), kettle.cold(k)),
      dropLid: (k) => ({ ...k, lid: null }),
    },
  });
  // heating's row for unplug is an abort row: unplugging stops a boil
  defineFlow(kettle.heating, { signals: { unplug: (k) => kettle.cold(k) } });
  const { boil, beep, cool } = defineFlow(kettle.hot, {
    handlers: {
      // part of the transition into hot: heats the water
      boil: {
        on: "transition",
        args: (k) => ({ from: k.temp }),
        outcomes: {
          boiled: ok<{ temp: number }>().row((k, { temp }) => ({ ...k, temp })),
          dry: rejected(),
        },
      },
      // on entering hot, inside the end step: tells the kitchen
      beep: { on: "enter", args: () => ({}), outcomes: { beeped: ok(), muted: ignored() } },
      // while hot, with the lock free: waits for the water to cool down; a broken thermometer empties the kettle
      cool: {
        on: "background",
        args: (k) => ({ temp: k.temp }),
        outcomes: {
          cooled: ok<{ temp: number }>().row((k, { temp }) => kettle.cold({ ...k, temp })),
          broken: threw().row((k) => kettle.cold({ ...k, temp: 0 })),
        },
      },
    },
  });

  /** A kettle at 20 degrees, holding `lid`, whose flow registers no handler. */
  function kettleOn(lid: DisposableBox<Lid> | null = null) {
    const target = { kettle: kettle.cold({ temp: 20, lid }) };
    // a log handler that writes nothing keeps the console's default out
    applyFlow(target, [kettle], () => {}, { logHandlers: [() => {}] });
    return target;
  }

  it("unscripted, a handler inside its step does nothing: the step goes on and records no outcome of it; a transition's or a background handler's call stays open until resolved", async () => {
    const k = kettleOn();
    using world = dummies(k);

    const boiling = dispatch(k, signals.boil());
    expect(boiling.kind).toBe(ResultKind.InTransition);
    expect(world.pending(boil).map(({ args }) => args)).toEqual([{ from: 20 }]);
    world.pending(boil)[0]?.resolve((answer) => answer.boiled({ temp: 100 }));
    // done() would wait for cool too, which the end starts: wait for the end itself.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect([isIn(k.kettle, "hot"), k.kettle.temp]).toEqual([true, 100]);
    expect(world.calls(beep)).toEqual([{}]);
    expect(world.pending(boil)).toEqual([]);
    expect(world.pending(cool).map(({ args }) => args)).toEqual([{ temp: 100 }]);

    world.pending(cool)[0]?.resolve((answer) => answer.cooled({ temp: 30 }));
    const ended = await boiling.done();
    expect(ended.outcomesOf(beep)).toEqual([]);
    expect([isIn(k.kettle, "cold"), k.kettle.temp]).toEqual([true, 30]);
    expect(world.pending(cool)).toEqual([]);
  });

  it("a script answers any outcome its handler declares, from the next call on", async () => {
    const k = kettleOn();
    using world = dummies(k);
    world.answer(boil, (_args, answer) => answer.dry());

    const refused = await dispatch(k, signals.boil()).done();
    expect(refused.outcomesOf(boil).map(({ name }) => name)).toEqual(["dry"]);
    expect(isIn(k.kettle, "cold")).toBe(true);

    world.answer(boil, ({ from }, answer) => answer.boiled({ temp: from + 80 }));
    world.answer(beep, (_args, answer) => answer.muted());
    const boiling = dispatch(k, signals.boil());
    // done() would wait for cool too, which the end starts: wait for the end itself.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([isIn(k.kettle, "hot"), k.kettle.temp]).toEqual([true, 100]);
    world.pending(cool)[0]?.resolve((answer) => answer.cooled({ temp: 30 }));
    const boiled = await boiling.done();
    expect(boiled.outcomesOf(beep).map(({ name }) => name)).toEqual(["muted"]);
    expect(world.calls(boil)).toEqual([{ from: 20 }, { from: 20 }]);
  });

  it("a script of a background handler answers at once: its answer is a step of its own", async () => {
    const k = kettleOn();
    using world = dummies(k);
    world.answer(boil, (_args, answer) => answer.boiled({ temp: 100 }));
    world.answer(cool, ({ temp }, answer) => answer.cooled({ temp: temp - 70 }));

    await dispatch(k, signals.boil()).done();

    expect([isIn(k.kettle, "cold"), k.kettle.temp]).toEqual([true, 30]);
    expect(world.pending(cool)).toEqual([]);
  });

  it("an async script of a transition handler answers once what it awaits has ended: a second kettle's boil", async () => {
    const first = kettleOn();
    const second = kettleOn();
    using world = dummies(first);
    using other = dummies(second);
    world.answer(boil, async (_args, answer) => {
      await dispatch(second, signals.boil()).done();
      return answer.boiled({ temp: second.kettle.temp });
    });
    world.answer(cool, ({ temp }, answer) => answer.cooled({ temp }));
    other.answer(cool, ({ temp }, answer) => answer.cooled({ temp }));

    const boiling = dispatch(first, signals.boil());
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The first kettle's boil waits for the second's, whose call is open.
    expect([isIn(first.kettle, "heating"), isIn(second.kettle, "heating")]).toEqual([true, true]);

    other.pending(boil)[0]?.resolve((answer) => answer.boiled({ temp: 90 }));
    await boiling.done();

    expect([second.kettle.temp, first.kettle.temp]).toEqual([90, 90]);
  });

  it("a script may return a promise where an implementation may: at a transition or a background handler, not at an enter handler", () => {
    using world = dummies(kettleOn());
    type Returned<R extends HandlerRef> = ReturnType<Parameters<typeof world.answer<R>>[1]>;

    expectTypeOf<Promise<never>>().toMatchTypeOf<Returned<typeof boil>>();
    expectTypeOf<Promise<never>>().toMatchTypeOf<Returned<typeof cool>>();
    expectTypeOf<Promise<never>>().not.toMatchTypeOf<Returned<typeof beep>>();
  });

  it("resolving a call a second time changes nothing, and the calls still open stay listed", async () => {
    const k = kettleOn();
    using world = dummies(k);
    const first = dispatch(k, signals.boil());
    const [answered] = world.pending(boil);
    answered?.resolve((answer) => answer.dry());
    await first.done();

    dispatch(k, signals.boil());
    answered?.resolve((answer) => answer.dry());

    expect(world.pending(boil)).toHaveLength(1);
  });

  it("calls hands out a copy: an array taken earlier does not grow when a later call opens", async () => {
    const k = kettleOn();
    using world = dummies(k);
    const first = dispatch(k, signals.boil());
    const taken = world.calls(boil);
    expect(world.calls(boil)).not.toBe(taken);

    // The first call ends, so the next send opens a call of its own.
    world.pending(boil)[0]?.resolve((answer) => answer.dry());
    await first.done();
    dispatch(k, signals.boil());

    expect(taken).toEqual([{ from: 20 }]);
    expect(world.calls(boil)).toEqual([{ from: 20 }, { from: 20 }]);
  });

  it("an accepted abort waits for the aborted work: resolving its open call runs the abort's step with no move of the clock, and the answer folds nowhere", async () => {
    // kettleOn's kettle on a TestClock, which shows that no time passes before the abort's step
    const clock = new TestClock();
    const k = { kettle: kettle.cold({ temp: 20, lid: null }) };
    applyFlow(k, [kettle], () => {}, { logHandlers: [() => {}], timers: clock });
    using world = dummies(k);

    const boiling = dispatch(k, signals.boil());
    const unplugging = dispatch(k, signals.unplug(), { abort: true });
    await clock.idle();
    expect(isIn(k.kettle, "heating")).toBe(true);

    world.pending(boil)[0]?.resolve((answer) => answer.boiled({ temp: 100 }));
    expect((await unplugging.done()).kind).toBe(ResultKind.OK);
    expect((await boiling.done()).message).toBe("aborted by unplug");
    expect([isIn(k.kettle, "cold"), clock.now]).toEqual([true, 0]);
    expect(k.kettle.temp).toBe(20); // the dropped boiled answer folded nowhere
  });

  it("a script that throws is a handler that threw: the transition ends in its failed", async () => {
    const k = kettleOn();
    using world = dummies(k);
    const thrown = new Error("no power");
    world.answer(boil, () => {
      throw thrown;
    });

    const ended = await dispatch(k, signals.boil()).done();

    expect(isIn(k.kettle, "cold")).toBe(true);
    expect(ended.outcomesOf(boil)).toMatchObject([{ name: "error", data: thrown }]);
  });

  it("a script of a background handler that throws is a handler that threw: the engine answers its threw", async () => {
    const k = kettleOn();
    using world = dummies(k);
    const thrown = new Error("no thermometer");
    world.answer(boil, (_args, answer) => answer.boiled({ temp: 100 }));
    world.answer(cool, () => {
      throw thrown;
    });

    const ended = await dispatch(k, signals.boil()).done();

    expect([isIn(k.kettle, "cold"), k.kettle.temp]).toEqual([true, 0]);
    expect(ended.outcomesOf(cool)).toMatchObject([{ kind: "rejected", name: "broken", data: { error: thrown } }]);
  });

  it("its dispose takes the dummies out, and the target's next send checks again that every handler is set", () => {
    const k = kettleOn();
    {
      using _world = dummies(k);
      expect(dispatch(k, signals.dropLid()).kind).toBe(ResultKind.OK);
    }

    expect(() => dispatch(k, signals.dropLid())).toThrow("[SF103]");
  });

  /**
   * A walk of the kettle on its dummies, whose actions are "switch on", which sends boil under the lock, and those
   * `actions` adds, each given the kettle's dummies.
   */
  function kettleWalk(
    actions: Record<string, (world: Dummies) => unknown>,
    invariant: (k: { kettle: InstanceOf<typeof kettle> }, world: Dummies) => boolean,
  ): WalkSubject<{ kettle: InstanceOf<typeof kettle> }> {
    const worlds = new WeakMap<object, Dummies>();
    const worldOf = (k: object) => worlds.get(k) as Dummies;
    return {
      build(flow) {
        const target = { kettle: kettle.cold({ temp: 20, lid: null }) };
        applyFlow(target, [kettle], () => {}, { ...flow, logHandlers: [() => {}] });
        worlds.set(target, dummies(target));
        return target;
      },
      definitions: [kettle],
      actions: {
        "switch on": {
          call: async (k) => {
            await using send = await lock(k);
            await send(signals.boil()).done();
          },
        },
        ...Object.fromEntries(Object.entries(actions).map(([name, act]) => [name, { call: (k) => act(worldOf(k)) }])),
      },
      samples: { facts: {}, outcomes: { boiled: { temp: 100 }, dry: undefined, cooled: { temp: 30 } } },
      invariants: { invariant: (k) => invariant(k, worldOf(k)) },
      stepTime: 0,
    };
  }
  const walkTo = (depth: number) => ({ depth, runs: 0, runLength: 0, seed: 1 });

  it("a call a walk holds stays listed under pending until the walk answers it", async () => {
    // boil's call is open while heating, cool's while hot: one each, and none elsewhere.
    const listed = (k: { kettle: InstanceOf<typeof kettle> }, world: Dummies) => {
      const openBoils = isIn(k.kettle, "heating") ? 1 : 0;
      const openCools = isIn(k.kettle, "hot") ? 1 : 0;
      return world.pending(boil).length === openBoils && world.pending(cool).length === openCools;
    };
    expect(await walk(kettleWalk({}, listed), walkTo(3))).toMatchObject({ failure: null });
  });

  it("a call the subject resolves through pending gives the walk no move afterwards", async () => {
    // The 16 steps:
    // - the first;
    // - from cold: "switch on" and "boil to 90";
    // - from heating with "switch on" running: "switch on", "boil to 90", boiled, dry and the silence to the deadline;
    // - from hot at 100 and at 90, with cool open: "switch on", "boil to 90", cooled and broken.
    // Were boil's call still held at 90, its answers would add moves.
    const boilTo90 = (world: Dummies) => world.pending(boil)[0]?.resolve((answer) => answer.boiled({ temp: 90 }));
    expect(
      await walk(
        kettleWalk({ "boil to 90": boilTo90 }, () => true),
        walkTo(3),
      ),
    ).toMatchObject({
      failure: null,
      steps: 16,
    });
  });

  it("stands in for every handler a flow declares, by the refs defineFlow returned: a background handler's call stays open until resolved, an update handler is called with its arguments, and a call answers what its script picks", async () => {
    const mic = {
      microphone: microphoneState.off({
        constraints: false,
        stream: null,
        fallback: false,
        enabled: true,
        error: null,
      }),
    };
    applyFlow(mic, [microphoneState], () => {}, { logHandlers: [() => {}] });
    using world = dummies(mic);
    world.answer(microphoneLive.resetCanceller, (_args, answer) => answer.noCanceller());
    const stream = standInBox<OpenStream>("a stream");

    // done() waits for openStream's outcome to fold.
    const opening = dispatch(mic, microphoneSignals.open({ constraints: true }));
    // openStream's call starts once the step that entered live committed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(world.pending(microphoneLive.openStream).map(({ args }) => args)).toEqual([{ constraints: true }]);
    world.pending(microphoneLive.openStream)[0]?.resolve((answer) => answer.gotStream({ stream }));
    await opening.done();
    const reset = dispatch(mic, microphoneSignals.resetEcho());

    expect([isIn(mic.microphone, "live"), mic.microphone.stream]).toEqual([true, stream]);
    expect(world.calls(microphoneLive.applyEnabled)).toEqual([{ stream, enabled: true }]);
    expect([reset.kind, reset.message]).toEqual([ResultKind.Rejected, "noCanceller"]);
  });

  it("standInBox stands for a world object a state holds and counts how often the engine disposed it", () => {
    const lid = standInBox<Lid>("lid");
    const k = kettleOn(lid);
    using _world = dummies(k);

    dispatch(k, signals.dropLid());

    expect(lid.deref().disposals).toBe(1);
    expect(String(lid)).toMatch(/^Box\(lid#\d+\)$/);
  });
});
