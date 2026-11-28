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
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
} from "..";

/**
 * A declared update handler runs only when its arguments changed: of the nodes a step gives another instance of the
 * same variant, whoever built it, the handler runs on those where a key of what its builder makes from the new instance
 * differs by Object.is from what it makes from the instance before. defineFlow binds a variant once, so a definition is
 * made inside the test that binds its rows, or once for a describe whose tests share them.
 */
describe("update handlers run when their arguments changed", () => {
  const turn = defineSignal<{ level: number }>("turn");
  const label = defineSignal<{ text: string }>("label");

  // Log entries are delivered after the dispatch returns.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  type DialProps = { level: number; text: string };

  /** A dial whose update handler apply gets its level; turn sets the level, label the text apply does not read. */
  function defineDial() {
    const dial = defineState<DialProps>()
      .name("dial")
      .signals({ turn, label })
      .variant("set", {
        initial: true,
        handlers: { apply: { on: "update", args: (d) => ({ level: d.level }), outcomes: { applied: ok() } } },
      })
      .build();
    defineFlow(dial.set, {
      signals: {
        turn: (d, { level }) => ({ ...d, level }),
        label: (d, { text }) => ({ ...d, text }),
      },
    });
    return dial;
  }

  /** Applies the flow to `target`, registering through `setup`; returns the log entries. */
  function apply<T extends object>(target: T, states: object[], setup: (sm: StateManager) => void) {
    const entries: StateFlowLogEntry[] = [];
    applyFlow(target as never, states as never, setup, { logHandlers: [(entry) => entries.push(entry)] });
    return entries;
  }

  describe("the node's own instances", () => {
    it("an update handler whose arguments a step left equal is not called, logged or recorded; one of the same variant whose arguments changed runs", async () => {
      // defineDial's dial, whose set also declares note, an update handler that gets the text.
      const dial = defineState<DialProps>()
        .name("dial")
        .signals({ turn, label })
        .variant("set", {
          initial: true,
          handlers: {
            apply: { on: "update", args: (d) => ({ level: d.level }), outcomes: { applied: ok() } },
            note: { on: "update", args: (d) => ({ text: d.text }), outcomes: { noted: ok() } },
          },
        })
        .build();
      defineFlow(dial.set, { signals: { label: (d, { text }) => ({ ...d, text }) } });
      const target = { dial: { level: 0, text: "" } };
      const applied: unknown[] = [];
      const noted: string[] = [];
      const entries = apply(target, [dial], (sm) => {
        sm.addHandler(dial.set.handlers.apply, (args, { answer }) => {
          applied.push(args);
          return answer.applied();
        });
        sm.addHandler(dial.set.handlers.note, ({ text }, { answer }) => {
          noted.push(text);
          return answer.noted();
        });
      });

      const result = dispatch(target, label({ text: "volume" }));
      await tick();

      expect(target.dial.text).toBe("volume");
      expect(applied).toEqual([]);
      expect(noted).toEqual(["volume"]);
      expect(result.outcomes.map(({ handler }) => handler)).toEqual(["dial.set.note"]);
      expect(entries[0].handlerResults.map(({ handlerName }) => handlerName)).toEqual(["dial.set.note"]);
    });

    it("one key changed runs the handler with the new arguments", () => {
      const dial = defineDial();
      const target = { dial: { level: 0, text: "" } };
      const declared: unknown[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dial.set.handlers.apply, (args, { answer }) => {
          declared.push(args);
          return answer.applied();
        });
      });

      dispatch(target, turn({ level: 3 }));
      dispatch(target, turn({ level: 3 }));
      dispatch(target, turn({ level: 4 }));

      expect(declared).toEqual([{ level: 3 }, { level: 4 }]);
    });

    it("a key the arguments gain or lose is a change, though its value is undefined on both sides", () => {
      const pick = defineSignal<{ side: "left" | "right" }>("pick");
      const fader = defineState<{ side: "left" | "right"; value: number | undefined }>()
        .name("fader")
        .signals({ pick })
        .variant("x", {
          initial: true,
          handlers: {
            move: {
              on: "update",
              args: (f) => (f.side === "left" ? { left: f.value } : { right: f.value }),
              outcomes: { moved: ok() },
            },
          },
        })
        .build();
      defineFlow(fader.x, { signals: { pick: (f, { side }) => ({ ...f, side }) } });
      const target = { fader: { side: "left" as const, value: undefined } };
      const moved: unknown[] = [];
      apply(target, [fader], (sm) => {
        sm.addHandler(fader.x.handlers.move, (args, { answer }) => {
          moved.push(args);
          return answer.moved();
        });
      });

      dispatch(target, pick({ side: "right" }));

      expect(moved).toEqual([{ right: undefined }]);
    });

    it("a builder that throws on the instance before counts as a change: the handler runs on the new arguments, and only a throw on the new instance refuses the step", () => {
      const dial = defineState<{ level: number }>()
        .name("dial")
        .signals({ turn })
        .variant("set", {
          initial: true,
          handlers: {
            apply: {
              on: "update",
              args: ({ level }) => {
                if (level < 0) {
                  throw new Error("no level yet");
                }
                return { level };
              },
              outcomes: { applied: ok() },
            },
          },
        })
        .build();
      defineFlow(dial.set, { signals: { turn: (_d, { level }) => ({ level }) } });
      const target = { dial: { level: -1 } };
      const levels: number[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dial.set.handlers.apply, ({ level }, { answer }) => {
          levels.push(level);
          return answer.applied();
        });
      });

      expect(dispatch(target, turn({ level: 1 })).kind).toBe(ResultKind.OK);
      expect(dispatch(target, turn({ level: -2 })).kind).toBe(ResultKind.Error);

      expect(levels).toEqual([1]);
      expect(target.dial.level).toBe(1);
    });

    it("the builder runs once on each instance: twice for an update that runs the handler, as for one that does not", () => {
      let built = 0;
      const dial = defineState<{ level: number }>()
        .name("dial")
        .signals({ turn })
        .variant("set", {
          initial: true,
          handlers: {
            apply: {
              on: "update",
              args: ({ level }) => {
                built++;
                return { level };
              },
              outcomes: { applied: ok() },
            },
          },
        })
        .build();
      defineFlow(dial.set, { signals: { turn: (_d, { level }) => ({ level }) } });
      const target = { dial: { level: 0 } };
      apply(target, [dial], (sm) => sm.addHandler(dial.set.handlers.apply, (_args, { answer }) => answer.applied()));

      dispatch(target, turn({ level: 1 }));
      const changed = built;
      dispatch(target, turn({ level: 1 }));

      expect([changed, built - changed]).toEqual([2, 2]);
    });

    it("a failed step's instance of the same variant runs the handler when its arguments differ from the committed one's, and not when they are equal", () => {
      const fail = defineSignal<{ level: number; fallback: number }>("fail");
      const dial = defineState<DialProps>()
        .name("dial")
        .signals({ fail })
        .variant("set", {
          initial: true,
          handlers: {
            apply: {
              on: "update",
              args: (d) => ({ level: d.level }),
              outcomes: { applied: ok(), tooHigh: rejected() },
            },
          },
        })
        .build();
      // The failed keeps the variant: the failed step gives the node another instance of it.
      defineFlow(dial.set, {
        signals: {
          fail: (d, { level, fallback }) =>
            StateResult.ok(dial.set({ ...d, level }), dial.set({ ...d, level: fallback })),
        },
      });
      const target = { dial: { level: 5, text: "" } };
      const levels: number[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dial.set.handlers.apply, ({ level }, { answer }) => {
          levels.push(level);
          return level > 10 ? answer.tooHigh() : answer.applied();
        });
      });

      dispatch(target, fail({ level: 20, fallback: 5 }));
      expect(levels).toEqual([20]);

      dispatch(target, fail({ level: 20, fallback: 0 }));
      expect(levels).toEqual([20, 20, 0]);
      expect(target.dial.level).toBe(0);
    });
  });

  describe("what the builder reads through its ctx", () => {
    const flip = defineSignal("flip");

    /** The flow's definitions by name, as a state module would import them with `import type`. */
    type Defs = { lamp: typeof lamp; meter: typeof meter };

    // turn reaches both: the lamp is on above level 0, the meter counts. flip reaches the lamp only.
    const lamp = defineState<{ on: boolean }, Defs>()
      .name("lamp")
      .signals({ turn, flip })
      .variant("x", { initial: true })
      .build();
    const meter = defineState<{ turns: number }, Defs>()
      .name("meter")
      .signals({ turn })
      .variant("x", {
        initial: true,
        handlers: {
          show: { on: "update", args: (_m, ctx) => ({ on: ctx.read("lamp").on }), outcomes: { shown: ok() } },
        },
      })
      .build();
    defineFlow(lamp.x, { signals: { turn: (_l, { level }) => ({ on: level > 0 }), flip: (l) => ({ on: !l.on }) } });
    defineFlow(meter.x, { signals: { turn: (m) => ({ turns: m.turns + 1 }) } });

    function applyMeter() {
      const target = { lamp: { on: false }, meter: { turns: 0 } };
      const shown: unknown[] = [];
      apply(target, [lamp, meter], (sm) => {
        sm.addHandler(meter.x.handlers.show, (args, { answer }) => {
          shown.push(args);
          return answer.shown();
        });
      });
      return { target, shown };
    }

    it("a value read through ctx.read that changed runs the handler of a node the step updated", () => {
      const { target, shown } = applyMeter();

      // The meter is updated both times; only the second turn switches the lamp it reads.
      dispatch(target, turn({ level: 0 }));
      dispatch(target, turn({ level: 1 }));

      expect(target.meter.turns).toBe(2);
      expect(shown).toEqual([{ on: true }]);
    });

    it("a change in another state alone runs no update handler, though the builder reads it", () => {
      const { target, shown } = applyMeter();

      dispatch(target, flip());

      expect(target.lamp.on).toBe(true);
      expect(shown).toEqual([]);
    });
  });

  describe("a later round of the step", () => {
    it("a node another state's answer updates compares its arguments with its instance where the step started", () => {
      const nudge = defineSignal<{ level: number }>("nudge");
      const knob = defineState<{ level: number; shown: number }>()
        .name("knob")
        .signals({ nudge })
        .variant("x", {
          initial: true,
          handlers: {
            apply: { on: "update", args: (k) => ({ level: k.level }), outcomes: { applied: ok<{ level: number }>() } },
          },
        })
        .build();
      defineFlow(knob.x, {
        signals: { nudge: (k, { level }) => ({ ...k, level }) },
        outcomes: { applied: (k, { level }) => ({ ...k, shown: level }) },
      });
      const panel = defineState<{ main: InstanceOf<typeof knob>; note: number }>()
        .name("panel")
        .holds({ main: knob })
        .signals({ nudge })
        .variant("x", {
          initial: true,
          handlers: {
            follow: { on: "update", args: (p) => ({ shown: p.main.shown }), outcomes: { followed: ok() } },
          },
        })
        .build();
      defineFlow(panel.x, { outcomes: { applied: (p) => ({ ...p, note: p.note + 1 }) } });
      const target = { panel: { main: knob.x({ level: 0, shown: 0 }), note: 0 } };
      const followed: unknown[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(knob.x.handlers.apply, ({ level }, { answer }) => answer.applied({ level }));
        sm.addHandler(panel.x.handlers.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
      });

      // The knob folds applied, shown 3, and the engine rebuilds the panel around it; the panel's row for applied then
      // updates the panel in a second round, where the rebuild it replaces already shows 3 but the panel the step
      // started from shows 0.
      dispatch(target, nudge({ level: 3 }));

      expect(target.panel.note).toBe(1);
      expect(followed).toEqual([{ shown: 3 }]);
    });
  });

  describe("nested states", () => {
    const setKnob = defineSignal<{ key: string; level: number }>("setKnob");
    const poke = defineSignal("poke");

    /** A knob whose update handler apply gets its level; poke bumps its count, which apply does not read. */
    function defineKnob() {
      const knob = defineState<{ level: number; count: number }>()
        .name("knob")
        .signals({ poke })
        .variant("x", {
          initial: true,
          handlers: { apply: { on: "update", args: (k) => ({ level: k.level }), outcomes: { applied: ok() } } },
        })
        .build();
      defineFlow(knob.x, { signals: { poke: (k) => ({ ...k, count: k.count + 1 }) } });
      return knob;
    }

    it("a parent's row that gives its nested state another instance runs the child's handler when its arguments changed", () => {
      const knob = defineKnob();
      const panel = defineState<{ main: InstanceOf<typeof knob> }>()
        .name("panel")
        .holds({ main: knob })
        .signals({ turn })
        .variant("x", { initial: true })
        .build();
      defineFlow(panel.x, { signals: { turn: (p, { level }) => ({ main: knob.x({ ...p.main, level }) }) } });
      const target = { panel: { main: knob.x({ level: 0, count: 0 }) } };
      const levels: number[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(knob.x.handlers.apply, ({ level }, { answer }) => {
          levels.push(level);
          return answer.applied();
        });
      });

      dispatch(target, turn({ level: 0 }));
      dispatch(target, turn({ level: 2 }));

      expect(levels).toEqual([2]);
    });

    it("an item a parent's row replaces with Items.with runs its handler when its arguments changed", () => {
      const knob = defineKnob();
      const board = defineState<{ knobs: Items<typeof knob> }>()
        .name("board")
        .holds({ knobs: knob })
        .signals({ setKnob })
        .variant("x", { initial: true })
        .build();
      defineFlow(board.x, {
        signals: {
          setKnob: (b, { key, level }) => ({ knobs: b.knobs.with(key, knob.x({ level, count: 0 })) }),
        },
      });
      const knobs = knob
        .items()
        .with("a", knob.x({ level: 0, count: 0 }))
        .with("b", knob.x({ level: 0, count: 0 }));
      const target = { board: { knobs } };
      const levels: number[] = [];
      apply(target, [board], (sm) => {
        sm.addHandler(knob.x.handlers.apply, ({ level }, { answer }) => {
          levels.push(level);
          return answer.applied();
        });
      });

      // a gets another instance with the same level, b one with a new level.
      dispatch(target, setKnob({ key: "a", level: 0 }));
      dispatch(target, setKnob({ key: "b", level: 1 }));

      expect(levels).toEqual([1]);
    });

    it("an engine rebuild of a parent that only swapped its nested states runs no update handler on it, though its builder reads them", () => {
      const knob = defineKnob();
      const board = defineState<{ knobs: Items<typeof knob> }>()
        .name("board")
        .holds({ knobs: knob })
        .variant("x", {
          initial: true,
          handlers: { follow: { on: "update", args: (b) => ({ knobs: b.knobs }), outcomes: { followed: ok() } } },
        })
        .build();
      const target = { board: { knobs: knob.items().with("a", knob.x({ level: 0, count: 0 })) } };
      const followed: unknown[] = [];
      apply(target, [board], (sm) => {
        sm.addHandler(board.x.handlers.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
        sm.addHandler(knob.x.handlers.apply, (_args, { answer }) => answer.applied());
      });

      // The knob's own row counts; the engine rebuilds the board to hold the new knob, and a rebuild is no update of the
      // board (see diffNode), so its handler's arguments are not built.
      dispatch(target, poke());

      expect(target.board.knobs.get("a")?.count).toBe(1);
      expect(followed).toEqual([]);
    });
  });
});
