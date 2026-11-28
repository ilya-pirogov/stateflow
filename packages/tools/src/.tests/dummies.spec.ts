import {
  applyFlow,
  type DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowConfig,
  ignored,
  isIn,
  ok,
  ResultKind,
  rejected,
  StateResult,
  settled,
} from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { dummies, standInBox, TestClock } from "..";

/**
 * The dummies of a target: one for every handler its flow declares, so a product written before its handlers runs on
 * them. Each case builds a kettle that registers no handler, as such a product does.
 */
describe("dummies", () => {
  type Lid = { close(): void };
  const signals = { boil: defineSignal("boil"), dropLid: defineSignal("dropLid") };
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
    .events({
      boiled: (before, after) => (isIn(after, "hot") && !isIn(before, "hot") ? { temp: after.temp } : undefined),
    })
    .build();
  defineFlow(kettle.cold, {
    signals: {
      boil: (k) => StateResult.transition(kettle.hot(k), kettle.heating(k), kettle.cold(k)),
      dropLid: (k) => ({ ...k, lid: null }),
    },
  });
  defineFlow(kettle.hot, {
    outcomes: { boiled: (k, { temp }) => ({ ...k, temp }), cooled: (k, { temp }) => kettle.cold({ ...k, temp }) },
  });
  const { boil, beep, cool } = kettle.hot.handlers;

  /** A kettle at 20 degrees whose flow registers no handler, on `timers`. */
  function kettleOn(timers?: FlowConfig["timers"], lid: DisposableBox<Lid> | null = null) {
    const target = { kettle: kettle.cold({ temp: 20, lid }) };
    // a log handler that writes nothing keeps the console's default out
    applyFlow(target, [kettle], () => {}, { timers, logHandlers: [() => {}] });
    return target;
  }

  it("unscripted, a handler inside its step answers its first outcome, and a transition's call stays open until resolved", async () => {
    const k = kettleOn();
    using world = dummies(k);

    const boiling = dispatch(k, signals.boil());
    expect(boiling.kind).toBe(ResultKind.InTransition);
    expect(world.pending(boil).map(({ args }) => args)).toEqual([{ from: 20 }]);
    world.pending(boil)[0]?.resolve((answer) => answer.boiled({ temp: 100 }));
    const ended = await boiling.done();

    expect([isIn(k.kettle, "hot"), k.kettle.temp]).toEqual([true, 100]);
    expect(ended.outcomesOf(beep).map(({ name }) => name)).toEqual(["beeped"]);
    expect(world.calls(beep)).toEqual([{}]);
    expect(world.pending(boil)).toEqual([]);
    expect(world.pending(cool).map(({ args }) => args)).toEqual([{ temp: 100 }]);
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
    const boiled = await dispatch(k, signals.boil()).done();
    expect([isIn(k.kettle, "hot"), k.kettle.temp]).toEqual([true, 100]);
    expect(boiled.outcomesOf(beep).map(({ name }) => name)).toEqual(["muted"]);
    expect(world.calls(boil)).toEqual([{ from: 20 }, { from: 20 }]);
  });

  it("an answer afterMs later comes on the flow's timers, and advance resolves once the flow took it", async () => {
    const clock = new TestClock();
    const k = kettleOn(clock);
    using world = dummies(k);
    world.answer(boil, (_args, answer) => answer.boiled({ temp: 100 }), { afterMs: 40 });

    dispatch(k, signals.boil());
    await clock.advance(39);
    expect(isIn(k.kettle, "heating")).toBe(true);
    await clock.advance(1);
    expect([isIn(k.kettle, "hot"), k.kettle.temp]).toEqual([true, 100]);
  });

  it("a script that answers never leaves the call open, and resolving it answers then", async () => {
    const clock = new TestClock();
    const k = kettleOn(clock);
    using world = dummies(k);
    world.answer(boil, (_args, answer) => answer.boiled({ temp: 100 }));
    world.answer(cool, ({ temp }, answer) => (temp > 50 ? world.never : answer.cooled({ temp })));
    await dispatch(k, signals.boil()).done();

    const [cooling] = world.pending(cool);
    expect(cooling?.args).toEqual({ temp: 100 });
    cooling?.resolve((answer) => answer.cooled({ temp: 30 }));
    await clock.idle();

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

  it("hear lists each payload of a declared event delivered on the target from the call on", async () => {
    const k = kettleOn();
    using world = dummies(k);
    world.answer(boil, (_args, answer) => answer.boiled({ temp: 100 }));
    const boiled = world.hear(kettle.events.boiled);

    await dispatch(k, signals.boil()).done();
    await settled(k);

    expect(boiled).toEqual([{ temp: 100 }]);
  });

  it("stands in on its own target only: another of the same flow still needs its handlers set", () => {
    const k = kettleOn();
    const other = kettleOn();
    using _world = dummies(k);

    expect(dispatch(k, signals.boil()).kind).toBe(ResultKind.InTransition);
    expect(() => dispatch(other, signals.boil())).toThrow("[SF103]");
  });

  it("its dispose takes the dummies out, and the target's next send checks again that every handler is set", () => {
    const k = kettleOn();
    {
      using _world = dummies(k);
      expect(dispatch(k, signals.dropLid()).kind).toBe(ResultKind.OK);
    }

    expect(() => dispatch(k, signals.dropLid())).toThrow("[SF103]");
  });

  it("log holds the entries written after the dummies were made, of every flow of the page", async () => {
    const clock = new TestClock();
    const earlier = kettleOn(clock);
    using _earlier = dummies(earlier);
    dispatch(earlier, signals.dropLid());
    await clock.idle();
    const k = kettleOn(clock);
    using world = dummies(k);

    dispatch(k, signals.dropLid());
    dispatch(earlier, signals.boil());
    await clock.idle();

    expect(world.log.map(({ signal }) => signal)).toEqual(["dropLid{}", "boil{}"]);
  });

  it("standInBox stands for a world object a state holds and counts how often the engine disposed it", () => {
    const lid = standInBox<Lid>("lid");
    const k = kettleOn(undefined, lid);
    using _world = dummies(k);

    dispatch(k, signals.dropLid());

    expect(lid.deref().disposals).toBe(1);
    expect(String(lid)).toMatch(/^Box\(lid#\d+\)$/);
  });
});
