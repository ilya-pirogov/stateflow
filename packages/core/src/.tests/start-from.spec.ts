import { describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  type InstanceOf,
  isIn,
  listen,
  ok,
  ResultKind,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  watch,
} from "..";

/**
 * FlowConfig.start: a flow starts from given instances in place of each state's initial variant. A given instance
 * counts as committed where it was taken, so nothing runs for it.
 */
describe("a flow that starts from a given state", () => {
  const signals = { bump: defineSignal("bump"), stop: defineSignal("stop"), light: defineSignal("light") };
  /**
   * Off lights through starting, the temp of a declared transition that is not marked transitional, into on, whose
   * entry runs the transition handler `power`, then the enter handler `glow` and the commit handler `show`.
   */
  const lamp = defineState<{ watts: number }>()
    .name("lamp")
    .signals(signals)
    .variant("off", { initial: true })
    .variant("warming", { transitional: true })
    .variant("starting")
    .variant("on", {
      async: true,
      handlers: {
        power: { on: "transition", args: () => ({}), outcomes: { powered: ok() } },
        glow: { on: "enter", args: () => ({}), outcomes: { glowing: ok() } },
        show: { on: "commit", args: () => ({}), outcomes: { shown: ok() } },
      },
    })
    // The lamp entered on.
    .events({ lit: (before, after) => (isIn(after, "on") && !isIn(before, "on") ? after.watts : undefined) })
    .build();
  defineFlow(lamp.off, {
    signals: { light: (s) => StateResult.transition(lamp.on(s), lamp.starting(s), lamp.off(s)) },
  });
  defineFlow(lamp.warming, {});
  defineFlow(lamp.starting, { signals: { stop: (s) => lamp.off(s) } });
  defineFlow(lamp.on, { signals: { bump: (s) => ({ watts: s.watts + 1 }), stop: (s) => lamp.off(s) } });

  /** Registers lamp's handlers, each answering its ok outcome after it called `ran`: a flow refuses its first send while
   * a declared handler is unset. */
  const lampHandlers =
    (ran: () => void = () => {}) =>
    (sm: StateManager): void => {
      sm.addHandler(lamp.on.handlers.power, async (_args, { answer }) => {
        ran();
        return answer.powered();
      });
      sm.addHandler(lamp.on.handlers.glow, (_args, { answer }) => {
        ran();
        return answer.glowing();
      });
      sm.addHandler(lamp.on.handlers.show, (_args, { answer }) => {
        ran();
        return answer.shown();
      });
    };

  const rack = defineState<{ lamps: ReturnType<typeof lamp.items> }>()
    .name("rack")
    .holds({ lamps: lamp })
    .variant("up", { initial: true })
    .build();

  type Lamp = InstanceOf<typeof lamp>;

  /** A target whose props would start the lamp off. */
  class Target {
    lamp = { watts: 0 } as Lamp;
  }
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("starts in the given instance, an asynchronous variant included, and runs no enter, transition or commit handler for it; signals reduce from it", () => {
    const target = new Target();
    const given = lamp.on({ watts: 5 });
    const ran = vi.fn();

    applyFlow(target, [lamp], lampHandlers(ran), { start: { lamp: given } });

    expect(target.lamp).toBe(given);
    expect(ran).not.toHaveBeenCalled();

    expect(dispatch(target, signals.bump()).kind).toBe(ResultKind.OK);
    expect(String(target.lamp)).toBe("lamp.on(watts=6)");
  });

  it("refuses a given instance in a transitional variant, as it refuses an initial one: no transition is pending", () => {
    expect(() => applyFlow(new Target(), [lamp], () => {}, { start: { lamp: lamp.warming({ watts: 5 }) } })).toThrow(
      "lamp starts in a transitional variant, which commits only as the temp of a declared transition",
    );
  });

  it("an event and a watch compare their first commit with the given state: an event on entering its variant stays silent, and a watch's prev is the given state", async () => {
    const target = new Target();
    const watched = vi.fn();
    applyFlow(target, [lamp], lampHandlers(), { start: { lamp: lamp.on({ watts: 5 }) } });
    const heard: number[] = [];
    listen(target, lamp.events.lit, (watts) => heard.push(watts));
    watch(target, (cur, prev) => cur.lamp.watts !== prev.lamp.watts, watched);

    dispatch(target, signals.bump());
    await tick();

    expect(heard).toEqual([]);
    expect(watched).toHaveBeenCalledTimes(1);
    expect(watched.mock.calls[0].map((s: { lamp: Lamp }) => s.lamp.watts)).toEqual([6, 5]);
  });

  it("a given tree keeps its nested states, which take signals from the first dispatch", () => {
    const target = { rack: { lamps: lamp.items() } };
    const given = rack.up({
      lamps: lamp
        .items()
        .with("a", lamp.on({ watts: 5 }))
        .with("b", lamp.off({ watts: 1 })),
    });

    applyFlow(target, [rack], lampHandlers(), { start: { rack: given } });
    expect(target.rack).toBe(given);

    expect(dispatch(target, signals.stop()).kind).toBe(ResultKind.OK);
    expect(String(target.rack.lamps.get("a"))).toBe("lamp.off(watts=5)");
    expect(target.rack.lamps.get("b")).toBe(given.lamps.get("b"));
  });
  it("starts in a temp not marked transitional with nothing pending: a dispatch reduces at once, and no transition handler runs", () => {
    const target = new Target();
    const ran = vi.fn();
    applyFlow(target, [lamp], lampHandlers(ran), { start: { lamp: lamp.starting({ watts: 5 }) } });

    expect(dispatch(target, signals.stop()).kind).toBe(ResultKind.OK);
    expect(String(target.lamp)).toBe("lamp.off(watts=5)");
    expect(ran).not.toHaveBeenCalled();
  });

  it("checks nothing else: a name that matches no state of the flow is ignored, and an instance of another definition is taken", () => {
    const ignored = new Target();
    applyFlow(ignored, [lamp], () => {}, { start: { lmap: lamp.on({ watts: 5 }) } });
    expect(String(ignored.lamp)).toBe("lamp.off(watts=0)");

    const foreign = new Target();
    const given = rack.up({ lamps: lamp.items() });
    applyFlow(foreign, [lamp], () => {}, { start: { lamp: given } });
    expect(foreign.lamp).toBe(given);
  });

  it("runs the check that two definitions do not declare an outcome of one name on a given instance too", () => {
    const sw = defineState<{ watts: number }>()
      .name("switch")
      .variant("up", {
        initial: true,
        handlers: { flip: { on: "enter", args: () => ({}), outcomes: { switched: ok<{ on: boolean }>() } } },
      })
      .build();
    const meter = defineState<{ n: number }>()
      .name("meter")
      .variant("read", {
        initial: true,
        handlers: { count: { on: "enter", args: () => ({}), outcomes: { switched: ok<{ n: number }>() } } },
      })
      .build();
    const target = { lamp: { watts: 0 } as Lamp, meter: { n: 0 } };

    // The engine's message calls a declared outcome a result.
    expect(() => applyFlow(target, [lamp, meter], () => {}, { start: { lamp: sw.up({ watts: 5 }) } })).toThrow(
      "switch and meter both declare a result named switched",
    );
  });

  it("starts no work for a given instance, nested ones included, as no step entered its variant; a step that enters the variant later starts it", () => {
    const pump = defineState<{ rate: number }>()
      .name("pump")
      .signals(signals)
      .variant("idle", { initial: true })
      .variant("running", {
        handlers: { prime: { on: "background", args: (p) => ({ rate: p.rate }), outcomes: { primed: ok() } } },
      })
      .build();
    defineFlow(pump.idle, { signals: { light: (p) => pump.running(p) } });
    defineFlow(pump.running, { signals: { stop: (p) => pump.idle(p) } });
    const station = defineState<{ pumps: ReturnType<typeof pump.items> }>()
      .name("station")
      .holds({ pumps: pump })
      .variant("up", { initial: true })
      .build();
    const primed: unknown[] = [];
    const target = { pump: { rate: 0 }, station: { pumps: pump.items() } };

    applyFlow(
      target,
      [pump, station],
      (sm) =>
        sm.addHandler(pump.running.handlers.prime, (args) => {
          primed.push(args);
          return new Promise(() => {});
        }),
      {
        start: {
          pump: pump.running({ rate: 5 }),
          station: station.up({ pumps: pump.items().with("a", pump.running({ rate: 7 })) }),
        },
      },
    );
    expect(primed).toEqual([]);

    dispatch(target, signals.stop());
    dispatch(target, signals.light());
    expect(primed).toEqual([{ rate: 5 }, { rate: 7 }]);
  });

  it("writes no log entry for the start; the first dispatch writes the first", async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = new Target();
    applyFlow(target, [lamp], lampHandlers(), {
      start: { lamp: lamp.on({ watts: 5 }) },
      logHandlers: [(entry) => entries.push(entry)],
    });
    await tick();
    expect(entries).toEqual([]);

    dispatch(target, signals.bump());
    await tick();
    expect(entries.map((entry) => entry.signal)).toEqual(["bump{}"]);
  });

  describe("disposable boxes", () => {
    const plug = { unplug: defineSignal("unplug"), touch: defineSignal("touch") };

    /** A resource that counts its disposals. */
    class Conn {
      disposed = 0;
      [Symbol.dispose](): void {
        this.disposed += 1;
      }
    }

    /** A socket holding conn: unplug drops it, touch counts up and keeps it. */
    const socket = defineState<{ conn: DisposableBox<Conn> | null; n: number }>()
      .name("socket")
      .signals(plug)
      .variant("live", { initial: true })
      .build();
    defineFlow(socket.live, {
      signals: { unplug: (s) => ({ ...s, conn: null }), touch: (s) => ({ ...s, n: s.n + 1 }) },
    });

    function makeSocket(given: InstanceOf<typeof socket>): { socket: InstanceOf<typeof socket> } {
      const target = { socket: { conn: null, n: 0 } as unknown as InstanceOf<typeof socket> };
      applyFlow(target, [socket], () => {}, { start: { socket: given }, logHandlers: [() => {}] });
      return target;
    }

    it("disposeFlow disposes the box a given state still holds", () => {
      const conn = new Conn();
      const target = makeSocket(socket.live({ conn: DisposableBox.of(conn), n: 0 }));

      disposeFlow(target);

      expect(conn.disposed).toBe(1);
    });

    it("one box given to two flows: the first to drop it disposes it, the other then refuses a dispatch that keeps it and disposes nothing at disposeFlow", () => {
      const conn = new Conn();
      const given = socket.live({ conn: DisposableBox.of(conn), n: 0 });
      const first = makeSocket(given);
      const second = makeSocket(given);

      dispatch(first, plug.unplug());
      expect(conn.disposed).toBe(1);

      expect(dispatch(second, plug.touch()).error?.message).toMatch(
        /^socket\.conn holds Box\(Conn#\d+\) in next, which the engine disposed already \[SF028\] Make a new box for the resource instead of reusing the disposed one\.$/,
      );
      expect(second.socket).toBe(given);

      disposeFlow(second);
      expect(conn.disposed).toBe(1);
    });
  });
});
