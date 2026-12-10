import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type InstanceOf,
  type Items,
  ok,
  type ReducerContext,
  StateResult,
} from "..";

/**
 * What a declared handler receives: the arguments its builder makes from the instance it is about (for an exit
 * handler, the instance it leaves) and from a reducer's ctx on the step's snapshot, which reads the other states and a
 * nested state's key in its parent's Items (undefined at the top level and for a single nested state), or for a
 * background handler from an object that holds only that key; and, beside them, its tools: the factories of its
 * outcomes, and for an enter or update handler its step's AbortSignal, for a transition handler its transition's.
 * Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("handler arguments", () => {
  const toggle = defineSignal("toggle");
  const bump = defineSignal("bump");

  const other = defineState<{ v: number }>()
    .name("other")
    .signals({ toggle, bump })
    .variant("idle", { initial: true })
    .build();

  it("an exit handler's builder receives the instance it leaves", () => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    const lightOff = defineFlow(light.off, {
      signals: { toggle: (s) => light.on({ n: s.n + 1 }) },
      handlers: { release: { on: "exit", args: (s) => ({ left: s }), outcomes: { released: ok() } } },
    });
    const seen: unknown[] = [];
    const target = { light: { n: 0 } };
    applyFlow(target, [light], (sm) => {
      sm.implement(lightOff.release, ({ left }, { answer }) => {
        seen.push(left);
        return answer.released();
      });
    });
    const left = target.light;

    dispatch(target, toggle());

    expect(seen).toHaveLength(1);
    expect(String(seen[0])).toBe("light.off(n=0)");
    expect(seen[0]).toBe(left);
  });

  it("an exit implementation's tools hold its answers only; an enter or update one's also its step's AbortSignal; a transition one's its transition's AbortSignal", async () => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle, bump })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    const lightOff = defineFlow(light.off, {
      signals: { toggle: (s) => light.on({ n: s.n + 1 }) },
      handlers: { release: { on: "exit", args: () => ({}), outcomes: { released: ok() } } },
    });
    const lightOn = defineFlow(light.on, {
      signals: { bump: (s) => ({ n: s.n + 1 }) },
      handlers: {
        light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } },
        adjust: { on: "update", args: (s) => ({ n: s.n }), outcomes: { adjusted: ok() } },
      },
    });
    const tools: Array<[string, string[]]> = [];
    const stepSignals: unknown[] = [];
    const target = { light: { n: 0 } };
    applyFlow(target, [light], (sm) => {
      sm.implement(lightOff.release, (_args, given) => {
        tools.push(["exit", Object.keys(given)]);
        return given.answer.released();
      });
      sm.implement(lightOn.light, (_args, given) => {
        tools.push(["enter", Object.keys(given)]);
        stepSignals.push(given.signal);
        return given.answer.lit();
      });
      sm.implement(lightOn.adjust, (_args, given) => {
        tools.push(["update", Object.keys(given)]);
        stepSignals.push(given.signal);
        return given.answer.adjusted();
      });
    });
    dispatch(target, toggle());
    dispatch(target, bump());

    const go = defineSignal("go");
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ go })
      .variant("idle", { initial: true })
      .variant("done", { async: true })
      .variant("failed")
      .build();
    defineFlow(job.idle, {
      signals: { go: (s, _signal, ctx) => StateResult.transition(job.done(s), job(ctx), job.failed(s)) },
    });
    const jobDone = defineFlow(job.done, {
      handlers: { load: { on: "transition", args: () => ({}), outcomes: { loaded: ok() } } },
    });
    let signal: unknown;
    const t = { job: { n: 0 } };
    applyFlow(t, [job], (sm) =>
      sm.implement(jobDone.load, async (_args, given) => {
        tools.push(["transition", Object.keys(given)]);
        signal = given.signal;
        return given.answer.loaded();
      }),
    );
    await dispatch(t, go()).done();

    expect(tools).toEqual([
      ["exit", ["answer"]],
      ["enter", ["answer", "signal"]],
      ["update", ["answer", "signal"]],
      ["transition", ["answer", "signal"]],
    ]);
    // One signal per step, and neither aborted: both steps committed.
    expect(stepSignals.map((s) => s instanceof AbortSignal && !s.aborted)).toEqual([true, true]);
    expect(stepSignals[0]).not.toBe(stepSignals[1]);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("a builder's ctx reads the other states on the snapshot of the handler's step", () => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const lightOn = defineFlow(light.on, {
      handlers: {
        light: {
          on: "enter",
          args: (_s, ctx) => ({ light: ctx.read("light"), other: ctx.read("other") }),
          outcomes: { lit: ok() },
        },
      },
    });
    const seen: unknown[] = [];
    const target = { light: { n: 0 }, other: { v: 0 } };
    applyFlow(target, [light, other], (sm) => {
      sm.implement(lightOn.light, (args, { answer }) => {
        seen.push(args.light, args.other);
        return answer.lit();
      });
    });
    const idle = target.other;

    dispatch(target, toggle());

    expect(String(seen[0])).toBe("light.on(n=1)");
    expect(seen[0]).toBe(target.light);
    expect(seen[1]).toBe(idle);
  });

  it("the ctx a builder receives is frozen", () => {
    let given: ReducerContext | undefined;
    let written: boolean | undefined;
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const lightOn = defineFlow(light.on, {
      handlers: {
        light: {
          on: "enter",
          args: (_s, ctx) => {
            given = ctx;
            // Reflect.set reports a refused write with false instead of throwing.
            written = Reflect.set(ctx, "read", () => undefined);
            return {};
          },
          outcomes: { lit: ok() },
        },
      },
    });
    const target = { light: { n: 0 }, other: { v: 0 } };
    applyFlow(target, [light, other], (sm) => {
      sm.implement(lightOn.light, (_args, { answer }) => answer.lit());
    });

    dispatch(target, toggle());

    expect(Object.isFrozen(given)).toBe(true);
    expect(written).toBe(false);
  });

  it("a nested state's builders get its key in the parent's Items from their second argument, undefined for a single nested state, and its enter and update implementations the step's AbortSignal", () => {
    const set = defineSignal<{ n: number }>("set");
    const part = defineState<{ n: number }>().name("part").variant("a", { initial: true }).variant("b").build();
    const partA = defineFlow(part.a, {
      handlers: { detach: { on: "exit", args: (_p, ctx) => ({ key: ctx.key }), outcomes: { detached: ok() } } },
    });
    const partB = defineFlow(part.b, {
      handlers: {
        attach: { on: "enter", args: (_p, ctx) => ({ key: ctx.key }), outcomes: { attached: ok() } },
        adjust: { on: "update", args: (p, { key }) => ({ n: p.n, key }), outcomes: { adjusted: ok() } },
      },
    });
    const machine = defineState<{ main: InstanceOf<typeof part>; spares: Items<typeof part> }>()
      .name("machine")
      .holds({ main: part, spares: part })
      .signals({ set })
      .variant("x", { initial: true })
      .build();
    // Every part moves to b with n, so each one exits a and enters b.
    defineFlow(machine.x, {
      signals: {
        set: (m, { n }) => ({
          main: part.b({ n }),
          spares: [...m.spares.keys()].reduce((spares, key) => spares.with(key, part.b({ n })), m.spares),
        }),
      },
    });
    const calls: unknown[][] = [];
    const target = { machine: { main: part.a({ n: 0 }), spares: part.items().with("s1", part.a({ n: 0 })) } };
    applyFlow(target, [machine], (sm) => {
      sm.implement(partA.detach, ({ key }, given) => {
        calls.push(["exit", key, Object.keys(given)]);
        return given.answer.detached();
      });
      sm.implement(partB.attach, ({ key }, { answer, signal }) => {
        calls.push(["enter", key, signal instanceof AbortSignal]);
        return answer.attached();
      });
      sm.implement(partB.adjust, ({ key }, { answer, signal }) => {
        calls.push(["update", key, signal instanceof AbortSignal]);
        return answer.adjusted();
      });
    });

    dispatch(target, set({ n: 1 }));
    dispatch(target, set({ n: 2 }));

    expect(calls).toEqual([
      ["exit", "s1", ["answer"]],
      ["exit", undefined, ["answer"]],
      ["enter", undefined, true],
      ["enter", "s1", true],
      ["update", undefined, true],
      ["update", "s1", true],
    ]);
  });

  it("an update handler's builder gets, beside the instance, a row's ctx; a background handler's an object that holds only the node's key", () => {
    const open = defineSignal("open");
    const set = defineSignal<{ n: number }>("set");
    const dial = defineState<{ n: number }>()
      .name("dial")
      .signals({ open, set })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(dial.off, { signals: { open: (d) => dial.on(d) } });
    const dialOn = defineFlow(dial.on, {
      signals: { set: (_d, { n }) => ({ n }) },
      handlers: {
        adjust: {
          on: "update",
          args: (d, ctx) => ({ n: d.n, given: Object.keys(ctx) }),
          outcomes: { adjusted: ok() },
        },
        watch: {
          on: "background",
          args: (d, ctx) => ({ n: d.n, given: Object.keys(ctx) }),
          outcomes: { seen: ok() },
        },
      },
    });
    const calls: unknown[] = [];
    const target = { dial: { n: 0 } };
    applyFlow(target, [dial], (sm) => {
      sm.implement(dialOn.adjust, (args, { answer }) => {
        calls.push(["update", args]);
        return answer.adjusted();
      });
      // It never answers, so the change of n starts it again.
      sm.implement(dialOn.watch, (args) => {
        calls.push(["background", args]);
        return new Promise<never>(() => {});
      });
    });

    dispatch(target, open());
    dispatch(target, set({ n: 1 }));

    expect(calls).toEqual([
      ["background", { n: 0, given: ["key"] }],
      ["update", { n: 1, given: ["parent", "key", "read"] }],
      ["background", { n: 1, given: ["key"] }],
    ]);
  });

  it("handlers are declared per variant object: two definitions that share a name keep their own, and one definition's run wherever its instances are, in every target", () => {
    const set = defineSignal<{ n: number }>("set");
    const left = defineState<{ n: number }>().name("member").variant("x", { initial: true }).build();
    const leftX = defineFlow(left.x, {
      handlers: { note: { on: "update", args: (m) => ({ n: m.n }), outcomes: { noted: ok() } } },
    });
    const right = defineState<{ n: number }>().name("member").variant("x", { initial: true }).build();
    const pair = defineState<{ a: InstanceOf<typeof left>; b: InstanceOf<typeof right>; c: InstanceOf<typeof left> }>()
      .name("pair")
      .holds({ a: left, b: right, c: left })
      .signals({ set })
      .variant("x", { initial: true })
      .build();
    defineFlow(pair.x, {
      signals: { set: (_p, { n }) => ({ a: left.x({ n }), b: right.x({ n }), c: left.x({ n }) }) },
    });
    const calls: string[] = [];
    const make = (label: string) => {
      const target = { pair: { a: left.x({ n: 0 }), b: right.x({ n: 0 }), c: left.x({ n: 0 }) } };
      applyFlow(target, [pair], (sm) => {
        sm.implement(leftX.note, ({ n }, { answer }) => {
          calls.push(`${label}: left ${n}`);
          return answer.noted();
        });
      });
      return target;
    };
    const first = make("first");
    const second = make("second");

    dispatch(first, set({ n: 1 }));
    dispatch(second, set({ n: 2 }));

    expect(calls).toEqual(["first: left 1", "first: left 1", "second: left 2", "second: left 2"]);
  });
});
