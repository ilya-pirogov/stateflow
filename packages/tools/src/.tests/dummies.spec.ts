import {
  applyFlow,
  type DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  ignored,
  isIn,
  ok,
  ResultKind,
  rejected,
  StateResult,
} from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { dummies, standInBox, TestClock } from "..";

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
    .variant("hot", {
      async: true,
      handlers: {
        // part of the transition into hot: heats the water
        boil: {
          on: "transition",
          args: (k) => ({ from: k.temp }),
          outcomes: { boiled: ok<{ temp: number }>("the water boiled"), dry: rejected("the kettle is empty") },
        },
        // on entering hot, inside the end step: tells the kitchen
        beep: { on: "enter", args: () => ({}), outcomes: { beeped: ok("it beeped"), muted: ignored("it is muted") } },
        // while hot, with the lock free: waits for the water to cool down
        cool: { on: "background", args: (k) => ({ temp: k.temp }), outcomes: { cooled: ok<{ temp: number }>() } },
      },
    })
    .build();
  defineFlow(kettle.cold, {
    signals: {
      boil: (k) => StateResult.transition(kettle.hot(k), kettle.heating(k), kettle.cold(k)),
      dropLid: (k) => ({ ...k, lid: null }),
    },
  });
  // heating's row for unplug is an abort row: unplugging stops a boil
  defineFlow(kettle.heating, { signals: { unplug: (k) => kettle.cold(k) } });
  defineFlow(kettle.hot, {
    outcomes: { boiled: (k, { temp }) => ({ ...k, temp }), cooled: (k, { temp }) => kettle.cold({ ...k, temp }) },
  });
  const { boil, beep, cool } = kettle.hot.handlers;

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

  it("its dispose takes the dummies out, and the target's next send checks again that every handler is set", () => {
    const k = kettleOn();
    {
      using _world = dummies(k);
      expect(dispatch(k, signals.dropLid()).kind).toBe(ResultKind.OK);
    }

    expect(() => dispatch(k, signals.dropLid())).toThrow("[SF103]");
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
