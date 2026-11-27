import { describe, expect, it } from "vitest";

import {
  applyFlow,
  Box,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  HandlerResult,
  type Items,
  ignored,
  mockHandlers,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  setHandlersDisabled,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * Declared synchronous handlers: a variant declares an `enter`, `update`, `exit` or `commit` handler by name, with the
 * builder of its arguments and its outcomes, and applyFlow's setup registers its implementation by its ref. It runs
 * where a handler of that kind an adder registered runs, before those. Definitions are made inside each test, because
 * defineFlow binds once per variant.
 */
describe("declared synchronous handlers", () => {
  const switchOn = defineSignal("switchOn");
  const switchOff = defineSignal("switchOff");

  type LampProps = { level: number; label: string };
  type MeterProps = { count: number };

  // Log entries are delivered after the dispatch returns.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const variantOf = (instance: object): string => String(stateVar(instance));
  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;

  /** A lamp: off's exit handler release, on's enter handler light and commit handler announce; switchOn moves it on. */
  function defineLamp() {
    const lamp = defineState<LampProps>()
      .name("lamp")
      .signals({ switchOn, switchOff })
      .variant("off", {
        initial: true,
        handlers: { release: { on: "exit", args: (l) => ({ level: l.level }), outcomes: { released: ok() } } },
      })
      .variant("on", {
        handlers: {
          light: { on: "enter", args: (l) => ({ level: l.level, label: l.label }), outcomes: { lit: ok() } },
          announce: { on: "commit", args: (l) => ({ label: l.label }), outcomes: { announced: ok() } },
        },
      })
      .build();
    defineFlow(lamp.off, { switchOn: (l) => lamp.on({ ...l, level: 1 }) });
    defineFlow(lamp.on, { switchOff: (l) => lamp.off(l) });
    return lamp;
  }

  /** A meter whose update handler show reads the lamp through its ctx; switchOn counts. */
  function defineMeter() {
    const meter = defineState<MeterProps>()
      .name("meter")
      .signals({ switchOn })
      .variant("reading", {
        initial: true,
        handlers: {
          show: {
            on: "update",
            args: (m, ctx) => ({ count: m.count, lamp: variantOf(ctx.read("lamp")) }),
            outcomes: { shown: ok() },
          },
        },
      })
      .build();
    defineFlow(meter.reading, { switchOn: (m) => ({ count: m.count + 1 }) });
    return meter;
  }

  function apply<T extends object>(target: T, states: object[], setup: (sm: StateManager) => void) {
    const entries: StateFlowLogEntry[] = [];
    applyFlow(target as never, states as never, setup, { logHandlers: [(entry) => entries.push(entry)] });
    return entries;
  }

  describe("when each moment runs", () => {
    it("a step runs the exit, then the update, then the enter handlers before its commit, then the commit handlers after it, each with the arguments its builder makes", () => {
      const lamp = defineLamp();
      const meter = defineMeter();
      const target = { lamp: { level: 0, label: "desk" }, meter: { count: 0 } };
      const seen: Array<[string, unknown, string]> = [];
      apply(target, [lamp, meter], (sm) => {
        sm.addHandler(lamp.off.handlers.release, (args, { answer }) => {
          seen.push(["release", args, variantOf(target.lamp)]);
          return answer.released();
        });
        sm.addHandler(meter.reading.handlers.show, (args, { answer }) => {
          seen.push(["show", args, variantOf(target.lamp)]);
          return answer.shown();
        });
        sm.addHandler(lamp.on.handlers.light, (args, { answer }) => {
          seen.push(["light", args, variantOf(target.lamp)]);
          return answer.lit();
        });
        sm.addHandler(lamp.on.handlers.announce, (args, { answer }) => {
          seen.push(["announce", args, variantOf(target.lamp)]);
          return answer.announced();
        });
      });

      expect(dispatch(target, switchOn()).kind).toBe(ResultKind.OK);

      // The exit builder reads the instance left, the others the instance entered or updated; show's ctx reads the
      // snapshot the step prepared, which holds the lamp on before it commits.
      expect(seen).toEqual([
        ["release", { level: 0 }, "lamp.off"],
        ["show", { count: 1, lamp: "lamp.on" }, "lamp.off"],
        ["light", { level: 1, label: "desk" }, "lamp.off"],
        ["announce", { label: "desk" }, "lamp.on"],
      ]);
    });

    it("an update handler runs whenever a step gives its node another instance of its variant, its arguments equal or not", () => {
      const meter = defineState<MeterProps & { note: string }>()
        .name("meter")
        .signals({ switchOn, switchOff })
        .variant("reading", {
          initial: true,
          handlers: { show: { on: "update", args: (m) => ({ count: m.count }), outcomes: { shown: ok() } } },
        })
        .build();
      defineFlow(meter.reading, {
        switchOn: (m) => ({ ...m, count: m.count + 1 }),
        // A prop the builder does not read: the arguments it builds stay equal.
        switchOff: (m) => ({ ...m, note: "off" }),
      });
      const target = { meter: { count: 0, note: "" } };
      const counts: number[] = [];
      apply(target, [meter], (sm) => {
        sm.addHandler(meter.reading.handlers.show, ({ count }, { answer }) => {
          counts.push(count);
          return answer.shown();
        });
      });

      dispatch(target, switchOn());
      dispatch(target, switchOn());
      dispatch(target, switchOff());

      expect(counts).toEqual([1, 2, 2]);
    });

    it("a variant's declared handlers run in the order it declares them, then those the adders registered, in their order", () => {
      const lamp = defineState<LampProps>()
        .name("lamp")
        .signals({ switchOn })
        .variant("off", { initial: true })
        .variant("on", {
          handlers: {
            second: { on: "enter", args: () => ({}), outcomes: { done: ok() } },
            first: { on: "enter", args: () => ({}), outcomes: { fine: ok() } },
          },
        })
        .build();
      defineFlow(lamp.off, { switchOn: (l) => lamp.on(l) });
      defineFlow(lamp.on, {});
      const target = { lamp: { level: 0, label: "" } };
      const order: string[] = [];
      const entries = apply(target, [lamp], (sm) => {
        sm.addEnterHandler(lamp.on, function added() {
          order.push("added");
          return HandlerResult.ok();
        });
        // Registered in the other order than declared: the declaration decides.
        sm.addHandler(lamp.on.handlers.first, (_args, { answer }) => {
          order.push("first");
          return answer.fine();
        });
        sm.addHandler(lamp.on.handlers.second, (_args, { answer }) => {
          order.push("second");
          return answer.done();
        });
      });

      dispatch(target, switchOn());

      expect(order).toEqual(["second", "first", "added"]);
      return tick().then(() => {
        expect(entries[0].handlerResults.map(({ handlerName, result }) => [handlerName, result])).toEqual([
          ["lamp.on.second", "OK(done)"],
          ["lamp.on.first", "OK(fine)"],
          ["added", "OK"],
        ]);
      });
    });

    it("a declared handler with no implementation does not run", () => {
      const lamp = defineLamp();
      const target = { lamp: { level: 0, label: "" } };
      const entries = apply(target, [lamp], () => {});

      expect(dispatch(target, switchOn()).kind).toBe(ResultKind.OK);
      expect(variantOf(target.lamp)).toBe("lamp.on");
      return tick().then(() => expect(entries[0].handlerResults).toEqual([]));
    });
  });

  describe("what an implementation gets", () => {
    it("the builder's ctx reads a nested node's parent, its key and the other states, on the snapshot the step prepared", () => {
      const bulb = defineState<{ watts: number }>()
        .name("bulb")
        .signals({ switchOn })
        .variant("dark", { initial: true })
        .variant("glowing", {
          handlers: {
            glow: {
              on: "enter",
              args: (b, ctx) => ({
                watts: b.watts,
                key: ctx.key,
                parent: variantOf(ctx.parent as object),
                meter: (ctx.read("meter") as unknown as MeterProps).count,
              }),
              outcomes: { glowed: ok() },
            },
          },
        })
        .build();
      defineFlow(bulb.dark, { switchOn: (b) => bulb.glowing(b) });
      defineFlow(bulb.glowing, {});
      const room = defineState<{ bulbs: Items<typeof bulb> }>()
        .name("room")
        .signals({ switchOn })
        .variant("dim", { initial: true })
        .variant("lit")
        .build();
      defineFlow(room.dim, { switchOn: (r) => room.lit(r) });
      defineFlow(room.lit, {});
      const meter = defineState<MeterProps>()
        .name("meter")
        .signals({ switchOn })
        .variant("reading", { initial: true })
        .build();
      defineFlow(meter.reading, { switchOn: (m) => ({ count: m.count + 1 }) });
      const target = { room: { bulbs: bulb.items().with("ceiling", bulb.dark({ watts: 60 })) }, meter: { count: 0 } };
      const got: unknown[] = [];
      apply(target, [room, meter], (sm) => {
        sm.addHandler(bulb.glowing.handlers.glow, (args, { answer }) => {
          got.push(args);
          return answer.glowed();
        });
      });

      dispatch(target, switchOn());

      expect(got).toEqual([{ watts: 60, key: "ceiling", parent: "room.lit", meter: 1 }]);
    });

    it("a builder runs in reducer scope: a Box.deref there throws, which is its handler's Error", async () => {
      const lamp = defineState<{ socket: Box<string> }>()
        .name("lamp")
        .signals({ switchOn })
        .variant("off", { initial: true })
        .variant("on", {
          handlers: {
            light: { on: "enter", args: (l) => ({ socket: l.socket.deref() }), outcomes: { lit: ok() } },
          },
        })
        .variant("broken")
        .build();
      defineFlow(lamp.off, { switchOn: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) });
      defineFlow(lamp.on, {});
      defineFlow(lamp.broken, {});
      const target = { lamp: { socket: Box.of("wall") } };
      let called = false;
      const entries = apply(target, [lamp], (sm) => {
        sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
          called = true;
          return answer.lit();
        });
      });

      const result = dispatch(target, switchOn());

      expect(called).toBe(false);
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error).toMatchObject({ code: "SF001" });
      expect(variantOf(target.lamp)).toBe("lamp.broken");
      await tick();
      expect(entries[0].handlerResults[0]).toMatchObject({ type: "enter", handlerName: "lamp.on.light" });
    });

    it("a commit builder's throw is logged as the commit handler's Error and refuses nothing", async () => {
      const lamp = defineState<{ socket: Box<string> }>()
        .name("lamp")
        .signals({ switchOn })
        .variant("off", { initial: true })
        .variant("on", {
          handlers: {
            announce: { on: "commit", args: (l) => ({ socket: l.socket.deref() }), outcomes: { announced: ok() } },
          },
        })
        .build();
      defineFlow(lamp.off, { switchOn: (l) => lamp.on(l) });
      defineFlow(lamp.on, {});
      const target = { lamp: { socket: Box.of("wall") } };
      const entries = apply(target, [lamp], (sm) => {
        sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => answer.announced());
      });

      expect(dispatch(target, switchOn()).kind).toBe(ResultKind.OK);

      await tick();
      expect(entries[0].handlerResults).toEqual([
        {
          type: "commit",
          handlerName: "lamp.on.announce",
          stateName: "lamp",
          result: expect.stringContaining("Cannot deref a Box inside a reducer"),
        },
      ]);
    });

    it("an enter or update implementation gets the step's AbortSignal, which aborts when the step does not commit; an exit or commit implementation gets none", () => {
      const lamp = defineState<LampProps>()
        .name("lamp")
        .signals({ switchOn })
        .variant("off", {
          initial: true,
          handlers: { release: { on: "exit", args: () => ({}), outcomes: { released: ok() } } },
        })
        .variant("on", {
          handlers: {
            light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } },
            check: { on: "enter", args: () => ({}), outcomes: { fine: ok(), blown: rejected() } },
            announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } },
          },
        })
        .build();
      defineFlow(lamp.off, { switchOn: (l) => lamp.on(l) });
      defineFlow(lamp.on, {});
      const target = { lamp: { level: 0, label: "" } };
      const tools: Record<string, object> = {};
      let blow = true;
      apply(target, [lamp], (sm) => {
        sm.addHandler(lamp.off.handlers.release, (_args, given) => {
          tools.release = given;
          return given.answer.released();
        });
        sm.addHandler(lamp.on.handlers.light, (_args, given) => {
          tools.light = given;
          return given.answer.lit();
        });
        sm.addHandler(lamp.on.handlers.check, (_args, { answer }) => (blow ? answer.blown() : answer.fine()));
        sm.addHandler(lamp.on.handlers.announce, (_args, given) => {
          tools.announce = given;
          return given.answer.announced();
        });
      });

      expect(dispatch(target, switchOn()).kind).toBe(ResultKind.Rejected);
      const refused = (tools.light as { signal: AbortSignal }).signal;
      blow = false;
      expect(dispatch(target, switchOn()).kind).toBe(ResultKind.OK);
      const committed = (tools.light as { signal: AbortSignal }).signal;

      expect(refused.aborted).toBe(true);
      expect(committed.aborted).toBe(false);
      expect(Object.keys(tools.release)).toEqual(["answer"]);
      expect(Object.keys(tools.announce)).toEqual(["answer"]);
    });
  });

  describe("what an implementation may answer", () => {
    /** A lamp whose off declares the exit handler release and on the enter handler light; switchOn moves it on and
     * names broken its failed. */
    function defineLitLamp() {
      const lamp = defineState<LampProps>()
        .name("lamp")
        .signals({ switchOn })
        .variant("off", {
          initial: true,
          handlers: { release: { on: "exit", args: () => ({}), outcomes: { released: ok() } } },
        })
        .variant("on", { handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } } })
        .variant("broken")
        .build();
      defineFlow(lamp.off, { switchOn: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) });
      defineFlow(lamp.on, {});
      defineFlow(lamp.broken, {});
      return lamp;
    }
    type LitLamp = ReturnType<typeof defineLitLamp>;

    function applyLamp(lamp: LitLamp, setup: (sm: StateManager) => void) {
      const target = { lamp: { level: 0, label: "" } };
      const entries = apply(target, [lamp], setup);
      return { target, entries };
    }

    it("a promise from an enter, update or exit implementation is an Error that refuses the step (SF050)", () => {
      const lamp = defineLitLamp();
      const { target } = applyLamp(lamp, (sm) => {
        // A promise breaks the implementation's type, hence the cast.
        sm.addHandler(lamp.on.handlers.light, (async () => undefined) as never);
      });

      const result = dispatch(target, switchOn());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        `Handler 'lamp.on.light' returned a promise; enter, exit and update handlers are synchronous${suffix("SF050")}`,
      );
      expect(variantOf(target.lamp)).toBe("lamp.broken");
    });

    it("an exit implementation's ok outcome that carries data is an Error that refuses the step (SF051)", () => {
      const lamp = defineLitLamp();
      const { target } = applyLamp(lamp, (sm) => {
        // released carries no data, so data breaks its factory's type, hence the cast.
        sm.addHandler(lamp.off.handlers.release, (_args, { answer }) => answer.released({ level: 1 } as never));
      });

      const result = dispatch(target, switchOn());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.code).toBe("SF051");
      expect(variantOf(target.lamp)).toBe("lamp.broken");
    });
  });

  describe("the handlers-off switch and mocks", () => {
    it("while the handlers-off switch is on, no declared handler runs", () => {
      const lamp = defineLamp();
      const target = { lamp: { level: 0, label: "" } };
      const ran: string[] = [];
      apply(target, [lamp], (sm) => {
        sm.addHandler(lamp.off.handlers.release, (_args, { answer }) => {
          ran.push("release");
          return answer.released();
        });
        sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
          ran.push("light");
          return answer.lit();
        });
        sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => {
          ran.push("announce");
          return answer.announced();
        });
      });

      setHandlersDisabled(true);
      try {
        expect(dispatch(target, switchOn()).kind).toBe(ResultKind.OK);
      } finally {
        setHandlersDisabled(false);
      }

      expect(ran).toEqual([]);
      expect(variantOf(target.lamp)).toBe("lamp.on");
    });

    it("a mock of a kind replaces the variant's declared handlers of that moment, and only those", () => {
      const lamp = defineLamp();
      const target = { lamp: { level: 0, label: "" } };
      const ran: string[] = [];
      apply(target, [lamp], (sm) => {
        sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
          ran.push("light");
          return answer.lit();
        });
        sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => {
          ran.push("announce");
          return answer.announced();
        });
      });

      {
        using _mocks = mockHandlers(lamp.on, {
          enter: () => {
            ran.push("mock");
            return HandlerResult.ok();
          },
        });
        dispatch(target, switchOn());
      }

      expect(ran).toEqual(["mock", "announce"]);
    });
  });

  describe("declaration and registration", () => {
    it("a variant's refs name its declared handlers by id, one per name, and one name on two variants is two handlers", () => {
      const lamp = defineState<LampProps>()
        .name("lamp")
        .variant("off", { initial: true, handlers: { light: { on: "exit", args: () => ({}), outcomes: { a: ok() } } } })
        .variant("on", { handlers: { light: { on: "enter", args: () => ({}), outcomes: { b: ok() } } } })
        .build();

      expect(lamp.off.handlers.light.id).toBe("lamp.off.light");
      expect(lamp.on.handlers.light.id).toBe("lamp.on.light");
      expect(lamp.off.handlers.light).not.toBe(lamp.on.handlers.light);
    });

    it("a second addHandler for one declared handler on one target throws, naming it (SF094)", () => {
      const lamp = defineLamp();
      const target = { lamp: { level: 0, label: "" } };

      expect(() =>
        apply(target, [lamp], (sm) => {
          sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.lit());
          sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.lit());
        }),
      ).toThrow(
        `lamp.on.light has an implementation already; a declared handler takes one per target${suffix("SF094")}`,
      );
    });

    it("two handlers of one variant that declare one outcome name throw at build, since the variant's row of a name takes it (SF097)", () => {
      expect(() =>
        defineState<LampProps>()
          .name("lamp")
          .variant("on", {
            initial: true,
            handlers: {
              light: { on: "enter", args: () => ({}), outcomes: { done: ok() } },
              dim: { on: "update", args: () => ({}), outcomes: { done: ignored() } },
            },
          }),
      ).toThrow(`on: done is declared twice among its named results and its handlers' outcomes${suffix("SF097")}`);
    });
  });
});
