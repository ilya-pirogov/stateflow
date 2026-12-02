import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  type AudioTrack,
  microphoneLive,
  microphoneSignals,
  microphoneState,
  OpenStream,
} from "../../examples/microphone/microphone.state";
import {
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FailureData,
  ignored,
  listHandlers,
  listStates,
  noOutcome,
  ok,
  passedByCaller,
  ResultKind,
  rejected,
  replaceHandlers,
  type StateManager,
  StateResult,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * A variant's handlers declared in its defineFlow: each handler with its moment, its arguments and its outcomes, each
 * outcome with its row, and defineFlow returns the handlers' refs. Other states take an outcome under `takes`, from the
 * refs of the handlers that declare it, and a failed step's row is `failure`. Definitions are made inside each test,
 * because defineFlow binds once per variant.
 */
describe("handlers declared in defineFlow", () => {
  const switchOn = defineSignal("switchOn");
  const switchOff = defineSignal("switchOff");
  const dim = defineSignal<{ level: number }>("dim");
  const blink = defineSignal("blink");

  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;
  const variantOf = (instance: object): string => String(stateVar(instance));

  function apply<T extends object>(target: T, states: object[], setup: (sm: StateManager) => void = () => {}): T {
    applyFlow(target as never, states as never, setup);
    return target;
  }

  /**
   * A lamp whose on is asynchronous and declares a handler of every moment in its defineFlow: switchOn heats it under
   * a declared transition, dim changes its level, blink asks for a call by name, switchOff leaves on.
   */
  function defineLamp() {
    const lamp = defineState<{ level: number; temp: number; watts: number }>()
      .name("lamp")
      .signals({ switchOn, switchOff, dim, blink })
      .variant("off", { initial: true })
      .variant("heating", { transitional: true })
      .variant("on", { async: true })
      .build();
    defineFlow(lamp.off, {
      signals: { switchOn: (l) => StateResult.transition(lamp.on(l), lamp.heating(l), lamp.off(l)) },
    });
    const lampOn = defineFlow(lamp.on, {
      signals: {
        dim: (l, { level }) => ({ ...l, level }),
        blink: (l) => StateResult.call("flash", { times: l.level }),
        switchOff: (l) => lamp.off(l),
      },
      handlers: {
        heat: {
          on: "transition",
          args: (l) => ({ level: l.level }),
          outcomes: { heated: ok<{ temp: number }>("warm").row((l, { temp }) => ({ ...l, temp })) },
        },
        shine: {
          on: "enter",
          args: (l) => ({ level: l.level }),
          outcomes: { lit: ok<{ watts: number }>("lit").row((l, { watts }) => ({ ...l, watts })) },
        },
        adjust: {
          on: "update",
          args: (l) => ({ level: l.level }),
          outcomes: { adjusted: ok<{ watts: number }>("adjusted").row((l, { watts }) => ({ ...l, watts })) },
        },
        cool: { on: "exit", args: (l) => ({ temp: l.temp }), outcomes: { cooled: ok() } },
        announce: { on: "commit", args: (l) => ({ watts: l.watts }), outcomes: { announced: ok() } },
        hum: { on: "background", args: (l) => ({ level: l.level }), outcomes: { hummed: ok() } },
        flash: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { flashed: ok() } },
      },
    });
    return { lamp, lampOn };
  }

  /** Registers every handler of the lamp, each recording its name and arguments in `seen`. */
  function lampHandlers(lampOn: ReturnType<typeof defineLamp>["lampOn"], seen: Array<[string, object]>) {
    return (sm: StateManager) => {
      sm.implement(lampOn.heat, async (args, { answer }) => {
        seen.push(["heat", args]);
        return answer.heated({ temp: 80 });
      });
      sm.implement(lampOn.shine, (args, { answer }) => {
        seen.push(["shine", args]);
        return answer.lit({ watts: args.level * 10 });
      });
      sm.implement(lampOn.adjust, (args, { answer }) => {
        seen.push(["adjust", args]);
        return answer.adjusted({ watts: args.level * 10 });
      });
      sm.implement(lampOn.cool, (args, { answer }) => {
        seen.push(["cool", args]);
        return answer.cooled();
      });
      sm.implement(lampOn.announce, (args, { answer }) => {
        seen.push(["announce", args]);
        return answer.announced();
      });
      sm.implement(lampOn.hum, (args, { answer }) => {
        seen.push(["hum", args]);
        return answer.hummed();
      });
      sm.implement(lampOn.flash, (args, { answer }) => {
        seen.push(["flash", args]);
        return answer.flashed();
      });
    };
  }

  describe("a variant's own handlers", () => {
    it("a handler of every moment declared in defineFlow runs at its moment with its arguments, registered by the ref defineFlow returned, whose id is <state>.<variant>.<name>; a second defineFlow of the variant is SF093", async () => {
      const { lamp, lampOn } = defineLamp();
      const seen: Array<[string, object]> = [];
      const target = apply({ lamp: { level: 2, temp: 0, watts: 0 } }, [lamp], lampHandlers(lampOn, seen));

      await dispatch(target, switchOn()).done();
      dispatch(target, dim({ level: 5 }));
      dispatch(target, blink());
      dispatch(target, switchOff());

      expect(seen).toEqual([
        ["heat", { level: 2 }],
        ["shine", { level: 2 }],
        ["announce", { watts: 20 }],
        ["hum", { level: 2 }],
        ["adjust", { level: 5 }],
        ["flash", { times: 5 }],
        ["cool", { temp: 80 }],
      ]);
      expect(Object.entries(lampOn).map(([name, ref]) => [name, ref.id])).toEqual([
        ["heat", "lamp.on.heat"],
        ["shine", "lamp.on.shine"],
        ["adjust", "lamp.on.adjust"],
        ["cool", "lamp.on.cool"],
        ["announce", "lamp.on.announce"],
        ["hum", "lamp.on.hum"],
        ["flash", "lamp.on.flash"],
      ]);
      expect(Object.isFrozen(lampOn)).toBe(true);
      expect(() => defineFlow(lamp.on, {})).toThrow(`Flow is already defined: lamp.on${suffix("SF093")}`);
    });

    it("an ok outcome with data of a transition, an enter and an update handler folds into its node through the row its declaration carries", async () => {
      const { lamp, lampOn } = defineLamp();
      const target = apply({ lamp: { level: 2, temp: 0, watts: 0 } }, [lamp], lampHandlers(lampOn, []));

      await dispatch(target, switchOn()).done();
      expect([variantOf(target.lamp), { ...target.lamp }]).toEqual(["lamp.on", { level: 2, temp: 80, watts: 20 }]);

      dispatch(target, dim({ level: 5 }));
      expect({ ...target.lamp }).toEqual({ level: 5, temp: 80, watts: 50 });
    });

    /**
     * A kettle whose boiling declares a background handler, watch, whose outcomes each decide a step by their rows: a
     * move, a declared transition and a call by name; idle has no row.
     */
    function defineKettle() {
      const kettle = defineState<{ temp: number }>()
        .name("kettle")
        .signals({ switchOn })
        .variant("off", { initial: true })
        .variant("boiling")
        .variant("pouring", { transitional: true })
        .variant("poured", { async: true })
        .build();
      defineFlow(kettle.off, { signals: { switchOn: (k) => kettle.boiling(k) } });
      const kettleBoiling = defineFlow(kettle.boiling, {
        handlers: {
          watch: {
            on: "background",
            args: () => ({}),
            outcomes: {
              boiled: ok<{ temp: number }>("boiled").row((k, { temp }) => kettle.off({ ...k, temp })),
              pour: ok("pour").row((k) => StateResult.transition(kettle.poured(k), kettle.pouring(k), kettle.off(k))),
              beep: ok("beep").row(() => StateResult.call("whistle", { loud: true })),
              idle: ok("idle"),
            },
          },
          whistle: { on: "call", args: passedByCaller<{ loud: boolean }>(), outcomes: { whistled: ok() } },
        },
      });
      const kettlePoured = defineFlow(kettle.poured, {
        handlers: { tip: { on: "transition", args: () => ({}), outcomes: { tipped: ok() } } },
      });
      return { kettle, kettleBoiling, kettlePoured };
    }

    it.each([
      ["boiled", "kettle.off", 100, []],
      ["pour", "kettle.poured", 0, []],
      ["beep", "kettle.boiling", 0, [{ loud: true }]],
      ["idle", "kettle.boiling", 0, []],
    ] as const)("a background handler's outcome %s is a step its row decides: a move, a declared transition, a call by name; without a row it changes nothing", async (outcome, variant, temp, whistles) => {
      const { kettle, kettleBoiling, kettlePoured } = defineKettle();
      const whistled: object[] = [];
      const target = apply({ kettle: { temp: 0 } }, [kettle], (sm) => {
        sm.implement(kettleBoiling.watch, async (_args, { answer }) =>
          outcome === "boiled" ? answer.boiled({ temp: 100 }) : answer[outcome](),
        );
        sm.implement(kettleBoiling.whistle, (args, { answer }) => {
          whistled.push(args);
          return answer.whistled();
        });
        sm.implement(kettlePoured.tip, async (_args, { answer }) => answer.tipped());
      });

      const done = await dispatch(target, switchOn()).done();

      expect(done.outcomesOf(kettleBoiling.watch).map(({ name }) => name)).toEqual([outcome]);
      expect([variantOf(target.kettle), target.kettle.temp]).toEqual([variant, temp]);
      expect(whistled).toEqual(whistles);
    });
  });

  describe("other states' outcomes", () => {
    const start = defineSignal("start");

    /** A source `name` whose on declares an enter handler, shine, and a background handler, hum. */
    function defineSource<N extends string>(name: N) {
      const source = defineState<{ watts: number }>()
        .name(name)
        .signals({ start })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(source.off, { signals: { start: (s) => source.on(s) } });
      const sourceOn = defineFlow(source.on, {
        handlers: {
          shine: {
            on: "enter",
            args: () => ({}),
            outcomes: { lit: ok<{ watts: number }>("lit").row((s, { watts }) => ({ ...s, watts })) },
          },
          hum: {
            on: "background",
            args: () => ({}),
            outcomes: {
              quiet: ignored("quiet"),
              stalled: rejected<{ code: number }>("stalled").row((s) => s),
            },
          },
        },
      });
      return { source, sourceOn };
    }

    /** A meter that keeps in `seen` what each row by which it takes an outcome got. */
    function defineMeter() {
      return defineState<{ seen: readonly string[] }>().name("meter").variant("idle", { initial: true }).build();
    }

    const sourceHandlers =
      (sourceOn: ReturnType<typeof defineSource>["sourceOn"], watts: number, hum: "quiet" | "stalled") =>
      (sm: StateManager) => {
        sm.implement(sourceOn.shine, (_args, { answer }) => answer.lit({ watts }));
        sm.implement(sourceOn.hum, async (_args, { answer }) =>
          hum === "quiet" ? answer.quiet() : answer.stalled({ code: watts }),
        );
      };

    it("another state takes an outcome through takes: any outcome of a background handler, and an enter handler's ok with data, each with its declared data", async () => {
      const { source, sourceOn } = defineSource("lamp");
      const meter = defineMeter();
      defineFlow(meter.idle, {
        takes: [
          {
            from: () => [sourceOn.shine],
            rows: { lit: (m, { watts }) => ({ seen: [...m.seen, `lit ${watts}`] }) },
          },
          {
            from: () => [sourceOn.hum],
            rows: {
              quiet: (m) => ({ seen: [...m.seen, "quiet"] }),
              stalled: (m, { code }) => ({ seen: [...m.seen, `stalled ${code}`] }),
            },
          },
        ],
      });
      const quiet = apply(
        { lamp: { watts: 0 }, meter: { seen: [] } },
        [source, meter],
        sourceHandlers(sourceOn, 3, "quiet"),
      );
      const stalled = apply(
        { lamp: { watts: 0 }, meter: { seen: [] } },
        [source, meter],
        sourceHandlers(sourceOn, 4, "stalled"),
      );

      await dispatch(quiet, start()).done();
      await dispatch(stalled, start()).done();

      expect([quiet.meter.seen, stalled.meter.seen]).toEqual([
        ["lit 3", "quiet"],
        ["lit 4", "stalled 4"],
      ]);
      expect(quiet.lamp.watts).toBe(3);
    });

    it("one row takes the outcome of each handler its entry lists, and no other handler's outcome of that name", async () => {
      const { source: kitchen, sourceOn: kitchenOn } = defineSource("kitchen");
      const { source: hall, sourceOn: hallOn } = defineSource("hall");
      const { source: porch, sourceOn: porchOn } = defineSource("porch");
      const meter = defineMeter();
      defineFlow(meter.idle, {
        takes: [
          // Background answers, so each reaches the meter in a step of its own.
          {
            from: () => [kitchenOn.hum, hallOn.hum],
            rows: { stalled: (m, { code }) => ({ seen: [...m.seen, `${code}`] }) },
          },
        ],
      });
      const target = apply(
        { kitchen: { watts: 0 }, hall: { watts: 0 }, porch: { watts: 0 }, meter: { seen: [] } },
        [kitchen, hall, porch, meter],
        (sm) => {
          sourceHandlers(kitchenOn, 1, "stalled")(sm);
          sourceHandlers(hallOn, 2, "stalled")(sm);
          sourceHandlers(porchOn, 3, "stalled")(sm);
        },
      );

      await dispatch(target, start()).done();

      expect(target.porch.watts).toBe(3);
      expect(target.meter.seen).toEqual(["1", "2"]);
    });

    it("two states may declare one outcome name: applyFlow takes both, and each folds its own outcome only, as neither takes the other's", async () => {
      const { source: kitchen, sourceOn: kitchenOn } = defineSource("kitchen");
      const { source: hall, sourceOn: hallOn } = defineSource("hall");
      const target = apply({ kitchen: { watts: 0 }, hall: { watts: 0 } }, [kitchen, hall], (sm) => {
        sourceHandlers(kitchenOn, 1, "quiet")(sm);
        sourceHandlers(hallOn, 2, "quiet")(sm);
      });

      await dispatch(target, start()).done();

      expect([target.kitchen.watts, target.hall.watts]).toEqual([1, 2]);
    });

    it("from is called once every state is defined: it may name a ref whose defineFlow runs after the flow that takes it", async () => {
      const meter = defineMeter();
      // `later` does not exist yet: read now, as a state file reads a state file it imports in a cycle, it would throw.
      defineFlow(meter.idle, {
        takes: [{ from: () => [later.sourceOn.shine], rows: { lit: (m, { watts }) => ({ seen: [`${watts}`] }) } }],
      });
      const later = defineSource("lamp");
      const target = apply(
        { lamp: { watts: 0 }, meter: { seen: [] } },
        [later.source, meter],
        sourceHandlers(later.sourceOn, 5, "quiet"),
      );

      await dispatch(target, start()).done();

      expect(target.meter.seen).toEqual(["5"]);
    });

    it("takes that lists one handler's outcome twice, in two entries or in one entry's from, throws SF105 at applyFlow, and for a flow defined after applyFlow at the first send that walks it", () => {
      const { source, sourceOn } = defineSource("lamp");
      const takeTwice = (meter: ReturnType<typeof defineMeter>) =>
        defineFlow(meter.idle, {
          takes: [
            { from: () => [sourceOn.shine], rows: { lit: (m) => m } },
            { from: () => [sourceOn.shine], rows: { lit: (m) => m } },
          ],
        });
      const repeated = `meter.idle: takes lamp.on.shine:lit twice${suffix("SF105")}`;

      const early = defineMeter();
      takeTwice(early);
      expect(() => apply({ lamp: { watts: 0 }, meter: { seen: [] } }, [source, early])).toThrow(repeated);

      const listedTwice = defineMeter();
      defineFlow(listedTwice.idle, {
        takes: [{ from: () => [sourceOn.shine, sourceOn.shine], rows: { lit: (m) => m } }],
      });
      expect(() => apply({ lamp: { watts: 0 }, meter: { seen: [] } }, [source, listedTwice])).toThrow(repeated);

      const late = defineMeter();
      const target = apply(
        { lamp: { watts: 0 }, meter: { seen: [] } },
        [source, late],
        sourceHandlers(sourceOn, 1, "quiet"),
      );
      takeTwice(late);
      expect(() => dispatch(target, start())).toThrow(repeated);
    });

    it("a background answer's rows run in pre-order of the flow's states: the answering node's own row at its place, beside the rows that take the outcome", async () => {
      const ran: string[] = [];
      const source = defineState<{ watts: number }>()
        .name("source")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(source.off, { signals: { start: (s) => source.on(s) } });
      const sourceOn = defineFlow(source.on, {
        handlers: {
          hum: {
            on: "background",
            args: () => ({}),
            outcomes: {
              stalled: rejected<{ code: number }>("stalled").row((s) => {
                ran.push("source's own row");
                return s;
              }),
            },
          },
        },
      });
      const meter = defineMeter();
      defineFlow(meter.idle, {
        takes: [
          {
            from: () => [sourceOn.hum],
            rows: {
              stalled: (m) => {
                ran.push("meter's row");
                return m;
              },
            },
          },
        ],
      });
      const register = (sm: StateManager) =>
        sm.implement(sourceOn.hum, async (_args, { answer }) => answer.stalled({ code: 1 }));

      const ranIn = async (states: object[]) => {
        ran.length = 0;
        await dispatch(apply({ source: { watts: 0 }, meter: { seen: [] } }, states, register), start()).done();
        await new Promise((resolve) => setTimeout(resolve, 0));
        return [...ran];
      };

      expect(await ranIn([meter, source])).toEqual(["meter's row", "source's own row"]);
      expect(await ranIn([source, meter])).toEqual(["source's own row", "meter's row"]);
    });
  });

  it("a background outcome's row declared with its handler runs at the answering node only, not at another node of its variant", async () => {
    const start = defineSignal("start");
    const tag = defineState<{ n: number }>()
      .name("tag")
      .signals({ start })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(tag.off, { signals: { start: (t) => tag.on(t) } });
    const tagOn = defineFlow(tag.on, {
      handlers: {
        watch: {
          on: "background",
          args: (_t, { key }) => ({ key: key as string }),
          outcomes: { done: ok<{ n: number }>("done").row((t, { n }) => ({ ...t, n })) },
        },
      },
    });
    const board = defineState<{ tags: ReturnType<typeof tag.items> }>()
      .name("board")
      .holds({ tags: tag })
      .variant("open", { initial: true })
      .build();
    const target = apply(
      {
        board: {
          tags: tag
            .items()
            .with("a", tag.off({ n: 0 }))
            .with("b", tag.off({ n: 0 })),
        },
      },
      [board],
      (sm) => sm.implement(tagOn.watch, async ({ key }, { answer }) => answer.done({ n: key === "a" ? 7 : 9 })),
    );

    await dispatch(target, start()).done();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(["a", "b"].map((key) => target.board.tags.get(key)?.n)).toEqual([7, 9]);
  });

  it("the failure row takes what led to a failed step: the handler that refused it, of two that declare its outcome, or that threw, the outcome and its data", () => {
    const lamp = defineState<{ failure: FailureData | null }>()
      .name("lamp")
      .signals({ switchOn })
      .variant("off", { initial: true })
      .variant("on")
      .variant("broken")
      .build();
    defineFlow(lamp.off, { signals: { switchOn: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) } });
    const broke = rejected<{ code: number }>("the bulb broke");
    const lampOn = defineFlow(lamp.on, {
      handlers: {
        shine: { on: "enter", args: () => ({}), outcomes: { lit: ok("lit"), broke } },
        glow: { on: "enter", args: () => ({}), outcomes: { glowed: ok("glowed"), broke } },
      },
    });
    defineFlow(lamp.broken, { failure: (l, failure) => ({ ...l, failure }) });
    const failureWhen = (glow: "breaks" | "throws") => {
      const target = apply({ lamp: { failure: null } }, [lamp], (sm) => {
        sm.implement(lampOn.shine, (_args, { answer }) => answer.lit());
        sm.implement(lampOn.glow, (_args, { answer }) => {
          if (glow === "throws") {
            throw new Error("the socket sparked");
          }
          return answer.broke({ code: 7 });
        });
      });
      dispatch(target, switchOn());
      return [variantOf(target.lamp), target.lamp.failure];
    };

    expect(failureWhen("breaks")).toEqual([
      "lamp.broken",
      {
        kind: "rejected",
        reason: "the bulb broke",
        error: undefined,
        handler: "lamp.on.glow",
        outcome: "broke",
        data: { code: 7 },
      },
    ]);
    expect(failureWhen("throws")).toEqual([
      "lamp.broken",
      { kind: "error", reason: "the socket sparked", error: new Error("the socket sparked"), handler: "lamp.on.glow" },
    ]);
  });

  it("a defineFlow that declares a handler after a target's first send: the target's next send throws SF103 for it", () => {
    const open = defineSignal("open");
    const door = defineState<{ id: string }>()
      .name("door")
      .signals({ open, switchOn })
      .variant("shut", { initial: true })
      .variant("ajar")
      .build();
    defineFlow(door.shut, { signals: { open: (d) => door.ajar(d) } });
    const target = apply({ door: { id: "front" } }, [door]);
    expect(dispatch(target, switchOn()).kind).toBe(ResultKind.Ignored);

    defineFlow(door.ajar, { handlers: { creak: { on: "enter", args: () => ({}), outcomes: { creaked: ok() } } } });

    expect(() => dispatch(target, open())).toThrow(
      `Object: no implementation is set for door.ajar.creak; register each with implement, or replace the handlers with replaceHandlers${suffix("SF103")}`,
    );
  });

  it("listHandlers and replaceHandlers list and replace a handler declared in defineFlow; listStates lists it, whether each outcome has a row, and what each variant takes", () => {
    const lamp = defineState<{ watts: number }>()
      .name("lamp")
      .signals({ switchOn })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(lamp.off, { signals: { switchOn: (l) => lamp.on(l) } });
    const lampOn = defineFlow(lamp.on, {
      handlers: {
        shine: {
          on: "enter",
          args: () => ({}),
          outcomes: { lit: ok<{ watts: number }>().row((l, { watts }) => ({ ...l, watts })), dark: ok() },
        },
      },
    });
    const meter = defineState<{ watts: number }>().name("meter").variant("idle", { initial: true }).build();
    defineFlow(meter.idle, { takes: [{ from: () => [lampOn.shine], rows: { lit: (m, { watts }) => ({ watts }) } }] });
    const target = apply({ lamp: { watts: 0 }, meter: { watts: 0 } }, [lamp, meter], (sm) =>
      sm.implement(lampOn.shine, (_args, { answer }) => answer.lit({ watts: 9 })),
    );
    const stoodIn: unknown[] = [];

    expect(listHandlers(target)).toStrictEqual([
      { variant: "lamp.on", kind: "enter", name: "shine", set: "implementation" },
    ]);
    {
      using _standIns = replaceHandlers(target, (handler, at) => () => {
        stoodIn.push([handler, at]);
        return noOutcome;
      });
      expect(listHandlers(target).map(({ set }) => set)).toStrictEqual(["stand-in"]);
      dispatch(target, switchOn());
    }

    expect(stoodIn).toEqual([[lampOn.shine, { on: "enter", path: "lamp" }]]);
    expect(target.meter.watts).toBe(0);
    const [listedLamp, listedMeter] = listStates([lamp, meter]);
    expect(listedLamp.variants[1].handlers).toStrictEqual([
      {
        name: "shine",
        id: "lamp.on.shine",
        on: "enter",
        outcomes: [
          { name: "lit", kind: "ok", row: true },
          { name: "dark", kind: "ok", row: false },
        ],
      },
    ]);
    expect(listedMeter.variants[0]).toMatchObject({ takes: [{ handler: "lamp.on.shine", outcomes: ["lit"] }] });
  });

  describe("a product's whole state: the microphone", () => {
    type Track = AudioTrack & { resets: number };

    function track(canceller: boolean): Track {
      const made: Track = {
        enabled: true,
        readyState: "live",
        onended: null,
        stop: () => {},
        resets: 0,
        echoCanceller: canceller
          ? {
              reset: () => {
                made.resets += 1;
              },
            }
          : null,
      };
      return made;
    }

    /** A microphone whose browser answers openStream with `answer`. */
    function microphone(answer: "gotStream" | "refused", opened: Track) {
      return apply(
        {
          microphone: microphoneState.off({
            constraints: false,
            stream: null,
            fallback: false,
            enabled: true,
            error: null,
          }),
        },
        [microphoneState],
        (sm) => {
          sm.implement(microphoneLive.openStream, async (_args, { answer: answers }) =>
            answer === "gotStream"
              ? answers.gotStream({ stream: DisposableBox.of(new OpenStream(opened)) })
              : answers.refused({ name: "NotAllowedError" }),
          );
          sm.implement(microphoneLive.applyEnabled, ({ stream, enabled }, { answer: answers }) => {
            if (stream === null) {
              return answers.noStream();
            }
            stream.deref().track.enabled = enabled;
            return answers.applied();
          });
          sm.implement(microphoneLive.resetCanceller, ({ stream }, { answer: answers }) => {
            const { echoCanceller } = stream.deref().track;
            if (echoCanceller === null) {
              return answers.noCanceller();
            }
            echoCanceller.reset();
            return answers.reset();
          });
        },
      );
    }

    it("open lands a stream by openStream's row, and setEnabled reaches its track through applyEnabled", async () => {
      const opened = track(true);
      const mic = microphone("gotStream", opened);

      await dispatch(mic, microphoneSignals.open({ constraints: true })).done();
      const disabled = dispatch(mic, microphoneSignals.setEnabled({ enabled: false }));

      expect(variantOf(mic.microphone)).toBe("microphone.live");
      expect(mic.microphone.stream?.deref().track).toBe(opened);
      expect(disabled.outcomesOf(microphoneLive.applyEnabled).map(({ name }) => name)).toEqual(["applied"]);
      expect(opened.enabled).toBe(false);
    });

    it("the browser's refusal fails the microphone by refused's row, with the refusal's name", async () => {
      const mic = microphone("refused", track(true));

      await dispatch(mic, microphoneSignals.open({ constraints: true })).done();

      expect([variantOf(mic.microphone), mic.microphone.error]).toEqual(["microphone.failed", "NotAllowedError"]);
    });

    it("resetEcho asks for resetCanceller by name; its refusal refuses the step", async () => {
      const withCanceller = track(true);
      const mic = microphone("gotStream", withCanceller);
      const without = microphone("gotStream", track(false));
      await dispatch(mic, microphoneSignals.open({ constraints: true })).done();
      await dispatch(without, microphoneSignals.open({ constraints: true })).done();

      const reset = dispatch(mic, microphoneSignals.resetEcho());
      const refused = dispatch(without, microphoneSignals.resetEcho());

      expect([reset.kind, withCanceller.resets]).toEqual([ResultKind.OK, 1]);
      expect([refused.kind, refused.message]).toEqual([ResultKind.Rejected, "the device has no echo canceller"]);
      expect(variantOf(without.microphone)).toBe("microphone.live");
    });
  });

  it("the compile fixture fails exactly on its marked lines: the rows each moment requires and refuses, the refs, a call by name, and what takes admits", () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const file = join(repo, "src/.tests/fixtures/flow-handlers-typing.ts");
    const config = ts.readConfigFile(join(repo, "tsconfig.json"), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, repo);
    const program = ts.createProgram([file], options);
    const source = program.getSourceFile(file);
    if (source === undefined) {
      throw new Error(`the compiler did not read ${file}`);
    }
    const diagnosed = new Map<number, string>();
    for (const diagnostic of ts.getPreEmitDiagnostics(program, source)) {
      const line = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
      diagnosed.set(line, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    }
    const marked = source.text.split("\n").flatMap((text, i) => (/\/\/ EXPECT ERROR\s*$/.test(text) ? [i + 1] : []));

    // The messages of unmarked lines show in the failure, so a wrong typing is readable from it.
    expect([...diagnosed].filter(([line]) => !marked.includes(line))).toEqual([]);
    expect([...diagnosed.keys()].sort((a, b) => a - b)).toEqual(marked);
    expect(marked.length).toBeGreaterThan(0);
  }, 60_000); // A program over the package's sources takes the compiler a few seconds.
});
