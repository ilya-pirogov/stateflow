import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type InstanceOf,
  type Items,
  lock,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
} from "..";

/**
 * A declared update handler runs exactly when its arguments changed: its builder reads the node alone, so of the nodes a
 * step gives another instance of the same variant, a row's or the engine's rebuild around changed nested states, the
 * handler runs on those where what its builder makes from the new instance differs by value from what it makes from
 * the instance before. defineFlow binds a variant once, so a definition is made inside the test that binds its rows,
 * or once for a describe whose tests share them.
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
      .variant("set", { initial: true })
      .build();
    const dialSet = defineFlow(dial.set, {
      signals: {
        turn: (d, { level }) => ({ ...d, level }),
        label: (d, { text }) => ({ ...d, text }),
      },
      handlers: { apply: { on: "update", args: (d) => ({ level: d.level }), outcomes: { applied: ok() } } },
    });
    return { dial, dialSet };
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
        .variant("set", { initial: true })
        .build();
      const dialSet = defineFlow(dial.set, {
        signals: { label: (d, { text }) => ({ ...d, text }) },
        handlers: {
          apply: { on: "update", args: (d) => ({ level: d.level }), outcomes: { applied: ok() } },
          note: { on: "update", args: (d) => ({ text: d.text }), outcomes: { noted: ok() } },
        },
      });
      const target = { dial: { level: 0, text: "" } };
      const applied: unknown[] = [];
      const noted: string[] = [];
      const entries = apply(target, [dial], (sm) => {
        sm.addHandler(dialSet.apply, (args, { answer }) => {
          applied.push(args);
          return answer.applied();
        });
        sm.addHandler(dialSet.note, ({ text }, { answer }) => {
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
      const { dial, dialSet } = defineDial();
      const target = { dial: { level: 0, text: "" } };
      const declared: unknown[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dialSet.apply, (args, { answer }) => {
          declared.push(args);
          return answer.applied();
        });
      });

      dispatch(target, turn({ level: 3 }));
      dispatch(target, turn({ level: 3 }));
      dispatch(target, turn({ level: 4 }));

      expect(declared).toEqual([{ level: 3 }, { level: 4 }]);
    });

    it("arguments equal by value are no change: a fresh object or a fresh array under a key runs nothing", () => {
      const dial = defineState<DialProps>()
        .name("dial")
        .signals({ turn, label })
        .variant("set", { initial: true })
        .build();
      const dialSet = defineFlow(dial.set, {
        signals: { turn: (d, { level }) => ({ ...d, level }), label: (d, { text }) => ({ ...d, text }) },
        handlers: {
          range: {
            on: "update",
            args: (d) => ({ range: { min: 0, max: d.level }, marks: [0, d.level] }),
            outcomes: { ranged: ok() },
          },
        },
      });
      const target = { dial: { level: 0, text: "" } };
      const ranged: unknown[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dialSet.range, (args, { answer }) => {
          ranged.push(args);
          return answer.ranged();
        });
      });

      dispatch(target, label({ text: "volume" }));
      dispatch(target, turn({ level: 2 }));
      dispatch(target, label({ text: "gain" }));

      expect(ranged).toEqual([{ range: { min: 0, max: 2 }, marks: [0, 2] }]);
    });

    it("NaN equals NaN: arguments that hold NaN, at the top or inside a record, run nothing on an update that leaves them NaN", () => {
      const meter = defineState<{ hits: number; tries: number; text: string }>()
        .name("meter")
        .signals({ label })
        .variant("x", { initial: true })
        .build();
      const meterX = defineFlow(meter.x, {
        signals: { label: (m, { text }) => ({ ...m, text }) },
        handlers: {
          top: { on: "update", args: (m) => ({ ratio: m.hits / m.tries }), outcomes: { rated: ok() } },
          inside: {
            on: "update",
            args: (m) => ({ rate: { ratio: m.hits / m.tries } }),
            outcomes: { rated: ok() },
          },
        },
      });
      const target = { meter: { hits: 0, tries: 0, text: "" } };
      const rated: unknown[] = [];
      apply(target, [meter], (sm) => {
        sm.addHandler(meterX.top, (args, { answer }) => {
          rated.push(args);
          return answer.rated();
        });
        sm.addHandler(meterX.inside, (args, { answer }) => {
          rated.push(args);
          return answer.rated();
        });
      });

      dispatch(target, label({ text: "a" }));

      expect(target.meter.text).toBe("a");
      expect(rated).toEqual([]);
    });

    it("a key the arguments gain or lose is a change, though its value is undefined on both sides", () => {
      const pick = defineSignal<{ side: "left" | "right" }>("pick");
      const fader = defineState<{ side: "left" | "right"; value: number | undefined }>()
        .name("fader")
        .signals({ pick })
        .variant("x", { initial: true })
        .build();
      const faderX = defineFlow(fader.x, {
        signals: { pick: (f, { side }) => ({ ...f, side }) },
        handlers: {
          move: {
            on: "update",
            args: (f) => (f.side === "left" ? { left: f.value } : { right: f.value }),
            outcomes: { moved: ok() },
          },
        },
      });
      const target = { fader: { side: "left" as const, value: undefined } };
      const moved: unknown[] = [];
      apply(target, [fader], (sm) => {
        sm.addHandler(faderX.move, (args, { answer }) => {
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
        .variant("set", { initial: true })
        .build();
      const dialSet = defineFlow(dial.set, {
        signals: { turn: (_d, { level }) => ({ level }) },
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
      });
      const target = { dial: { level: -1 } };
      const levels: number[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dialSet.apply, ({ level }, { answer }) => {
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
        .variant("set", { initial: true })
        .build();
      const dialSet = defineFlow(dial.set, {
        signals: { turn: (_d, { level }) => ({ level }) },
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
      });
      const target = { dial: { level: 0 } };
      apply(target, [dial], (sm) => sm.addHandler(dialSet.apply, (_args, { answer }) => answer.applied()));

      dispatch(target, turn({ level: 1 }));
      const changed = built;
      dispatch(target, turn({ level: 1 }));

      expect([changed, built - changed]).toEqual([2, 2]);
    });

    it("a failed step's instance of the same variant runs the handler when its arguments differ from the committed one's, and not when they are equal", () => {
      const fail = defineSignal<{ level: number; fallback: number }>("fail");
      const dial = defineState<DialProps>().name("dial").signals({ fail }).variant("set", { initial: true }).build();
      // The failed keeps the variant: the failed step gives the node another instance of it.
      const dialSet = defineFlow(dial.set, {
        signals: {
          fail: (d, { level, fallback }) =>
            StateResult.ok(dial.set({ ...d, level }), dial.set({ ...d, level: fallback })),
        },
        handlers: {
          apply: {
            on: "update",
            args: (d) => ({ level: d.level }),
            outcomes: { applied: ok(), tooHigh: rejected() },
          },
        },
      });
      const target = { dial: { level: 5, text: "" } };
      const levels: number[] = [];
      apply(target, [dial], (sm) => {
        sm.addHandler(dialSet.apply, ({ level }, { answer }) => {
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

  describe("a value of another state", () => {
    const follow = defineSignal("follow");

    /** The flow's definitions by name, as a state module would import them with `import type`. */
    type Defs = { lamp: typeof lamp; meter: typeof meter };

    // turn reaches both: the lamp is on above level 0, the meter counts. The meter's show gets the lamp's on through
    // the meter's own props, which its row of follow copies from the lamp.
    const lamp = defineState<{ on: boolean }, Defs>()
      .name("lamp")
      .signals({ turn })
      .variant("x", { initial: true })
      .build();
    const meter = defineState<{ turns: number; on: boolean }, Defs>()
      .name("meter")
      .signals({ turn, follow })
      .variant("x", { initial: true })
      .build();
    defineFlow(lamp.x, { signals: { turn: (_l, { level }) => ({ on: level > 0 }) } });
    const meterX = defineFlow(meter.x, {
      signals: {
        turn: (m) => ({ ...m, turns: m.turns + 1 }),
        follow: (m, _payload, ctx) => ({ ...m, on: ctx.read("lamp").on }),
      },
      handlers: { show: { on: "update", args: (m) => ({ on: m.on }), outcomes: { shown: ok() } } },
    });

    it("a value of another state that the node's row takes, for a signal sent under the same lock, runs the handler in that signal's step", async () => {
      const target = { lamp: { on: false }, meter: { turns: 0, on: false } };
      const shown: unknown[] = [];
      apply(target, [lamp, meter], (sm) => {
        sm.addHandler(meterX.show, (args, { answer }) => {
          shown.push(args);
          return answer.shown();
        });
      });

      // The meter is updated by every send; only the second follow takes a lamp that turned on.
      {
        await using send = await lock(target);
        send(turn({ level: 0 }));
        send(follow());
      }
      {
        await using send = await lock(target);
        send(turn({ level: 1 }));
        expect(shown).toEqual([]);
        send(follow());
      }

      expect(target.meter.turns).toBe(2);
      expect(shown).toEqual([{ on: true }]);
    });
  });

  describe("a later round of the step", () => {
    it("a node another state's answer updates compares its arguments with those built on the snapshot the round before ran its handlers on", () => {
      const nudge = defineSignal<{ level: number }>("nudge");
      const knob = defineState<{ level: number; shown: number }>()
        .name("knob")
        .signals({ nudge })
        .variant("x", { initial: true })
        .build();
      const knobX = defineFlow(knob.x, {
        signals: { nudge: (k, { level }) => ({ ...k, level }) },
        handlers: {
          apply: {
            on: "update",
            args: (k) => ({ level: k.level }),
            outcomes: { applied: ok<{ level: number }>().row((k, { level }) => ({ ...k, shown: level })) },
          },
        },
      });
      const panel = defineState<{ main: InstanceOf<typeof knob>; note: number }>()
        .name("panel")
        .holds({ main: knob })
        .signals({ nudge })
        .variant("x", { initial: true })
        .build();
      const panelX = defineFlow(panel.x, {
        handlers: {
          follow: { on: "update", args: (p) => ({ shown: p.main.shown }), outcomes: { followed: ok() } },
        },
        takes: [{ from: () => [knobX.apply], rows: { applied: (p) => ({ ...p, note: p.note + 1 }) } }],
      });
      const target = { panel: { main: knob.x({ level: 0, shown: 0 }), note: 0 } };
      const followed: unknown[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(knobX.apply, ({ level }, { answer }) => answer.applied({ level }));
        sm.addHandler(panelX.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
      });

      // The knob folds applied, shown 3, and the engine rebuilds the panel around it; the panel's row for applied then
      // updates the panel, so a second round runs its handlers, comparing with the snapshot the first round ran its
      // handlers on, where the knob still shows 0.
      dispatch(target, nudge({ level: 3 }));

      expect(target.panel.note).toBe(1);
      expect(followed).toEqual([{ shown: 3 }]);
    });

    it("a node a later round rebuilds again compares with what its handlers saw in the earlier round, so arguments unchanged since then run nothing", () => {
      const nudge = defineSignal<{ level: number }>("nudge");
      const knob = defineState<{ level: number; shown: number }>()
        .name("knob")
        .signals({ nudge })
        .variant("x", { initial: true })
        .build();
      const knobX = defineFlow(knob.x, {
        signals: { nudge: (k, { level }) => ({ ...k, level }) },
        handlers: {
          apply: {
            on: "update",
            args: (k) => ({ level: k.level }),
            outcomes: { applied: ok<{ level: number }>().row((k, { level }) => ({ ...k, shown: level })) },
          },
        },
      });
      const tally = defineState<{ count: number }>().name("tally").variant("x", { initial: true }).build();
      defineFlow(tally.x, {
        takes: [{ from: () => [knobX.apply], rows: { applied: (t) => ({ count: t.count + 1 }) } }],
      });
      const panel = defineState<{ main: InstanceOf<typeof knob>; tally: InstanceOf<typeof tally> }>()
        .name("panel")
        .holds({ main: knob, tally })
        .variant("x", { initial: true })
        .build();
      const panelX = defineFlow(panel.x, {
        handlers: {
          follow: { on: "update", args: (p) => ({ level: p.main.level }), outcomes: { followed: ok() } },
        },
      });
      const target = { panel: { main: knob.x({ level: 0, shown: 0 }), tally: tally.x({ count: 0 }) } };
      const followed: unknown[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(knobX.apply, ({ level }, { answer }) => answer.applied({ level }));
        sm.addHandler(panelX.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
      });

      // The first round rebuilds the panel around the nudged knob, and follow runs on level 3; the tally's row for
      // applied then changes the tally in a second round, which rebuilds the panel again with level 3 still.
      dispatch(target, nudge({ level: 3 }));

      expect(target.panel.tally.count).toBe(1);
      expect(followed).toEqual([{ level: 3 }]);
    });
  });

  describe("an outcome's fold", () => {
    const nudge = defineSignal<{ level: number }>("nudge");

    /** A knob whose update handler apply, with the arguments `applyArgs` builds, answers applied with its level, which
     * the knob's row writes into shown; its update handler show gets shown. */
    function defineKnob(applyArgs: (k: { level: number; shown: number }) => { level: number }) {
      const knob = defineState<{ level: number; shown: number }>()
        .name("knob")
        .signals({ nudge })
        .variant("x", { initial: true })
        .build();
      const knobX = defineFlow(knob.x, {
        signals: { nudge: (k, { level }) => ({ ...k, level }) },
        handlers: {
          apply: {
            on: "update",
            args: applyArgs,
            outcomes: { applied: ok<{ level: number }>().row((k, { level }) => ({ ...k, shown: level })) },
          },
          show: { on: "update", args: (k) => ({ shown: k.shown }), outcomes: { showed: ok() } },
        },
      });
      return { knob, knobX };
    }

    it("a fold below a node runs the node's update handler that reads it, once for each value folded, with the new arguments, in the step that folded it", () => {
      const { knob, knobX } = defineKnob((k) => ({ level: k.level }));
      const panel = defineState<{ main: InstanceOf<typeof knob> }>()
        .name("panel")
        .holds({ main: knob })
        .variant("x", { initial: true })
        .build();
      const panelX = defineFlow(panel.x, {
        handlers: {
          follow: { on: "update", args: (p) => ({ shown: p.main.shown }), outcomes: { followed: ok() } },
        },
      });
      const target = { panel: { main: knob.x({ level: 0, shown: 0 }) } };
      const followed: unknown[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(knobX.apply, ({ level }, { answer }) => answer.applied({ level }));
        sm.addHandler(knobX.show, (_args, { answer }) => answer.showed());
        sm.addHandler(panelX.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
      });

      const first = dispatch(target, nudge({ level: 3 }));
      dispatch(target, nudge({ level: 4 }));

      expect(target.panel.main.shown).toBe(4);
      expect(followed).toEqual([{ shown: 3 }, { shown: 4 }]);
      expect(first.outcomes.map(({ handler, path }) => `${handler} on ${path}`)).toEqual([
        "knob.x.apply on panel.main",
        "panel.x.follow on panel",
        "knob.x.show on panel.main",
      ]);
    });

    it("a fold runs the node's other update handler that reads it, and not the handler that answered when its own arguments do not read it", () => {
      const { knob, knobX } = defineKnob((k) => ({ level: k.level }));
      const target = { knob: { level: 0, shown: 0 } };
      const calls: string[] = [];
      apply(target, [knob], (sm) => {
        sm.addHandler(knobX.apply, ({ level }, { answer }) => {
          calls.push(`apply ${level}`);
          return answer.applied({ level });
        });
        sm.addHandler(knobX.show, ({ shown }, { answer }) => {
          calls.push(`show ${shown}`);
          return answer.showed();
        });
      });

      dispatch(target, nudge({ level: 3 }));

      expect(calls).toEqual(["apply 3", "show 3"]);
    });

    it("the handler that answered runs once more when its own arguments read what its row wrote, and the step settles in the round after, where its arguments no longer change", () => {
      const { knob, knobX } = defineKnob((k) => ({ level: k.level, shown: k.shown }));
      const target = { knob: { level: 0, shown: 0 } };
      const applied: unknown[] = [];
      apply(target, [knob], (sm) => {
        sm.addHandler(knobX.apply, (args, { answer }) => {
          applied.push(args);
          return answer.applied({ level: args.level });
        });
        sm.addHandler(knobX.show, (_args, { answer }) => answer.showed());
      });

      expect(dispatch(target, nudge({ level: 3 })).kind).toBe(ResultKind.OK);

      expect(applied).toEqual([
        { level: 3, shown: 0 },
        { level: 3, shown: 3 },
      ]);
      expect(target.knob.shown).toBe(3);
    });

    it("when another state takes the outcome of a handler that runs once more, the second answer would decide that state twice: the step is refused with SF030 and nothing commits", () => {
      const { knob, knobX } = defineKnob((k) => ({ level: k.level, shown: k.shown }));
      const tally = defineState<{ count: number }>().name("tally").variant("x", { initial: true }).build();
      defineFlow(tally.x, {
        takes: [{ from: () => [knobX.apply], rows: { applied: (t) => ({ count: t.count + 1 }) } }],
      });
      const target = { knob: { level: 0, shown: 0 }, tally: { count: 0 } };
      const applied: unknown[] = [];
      apply(target, [knob, tally], (sm) => {
        sm.addHandler(knobX.apply, (args, { answer }) => {
          applied.push(args);
          return answer.applied({ level: args.level });
        });
        sm.addHandler(knobX.show, (_args, { answer }) => answer.showed());
      });
      const before = { ...target };

      const result = dispatch(target, nudge({ level: 3 }));

      expect(result.code).toBe("SF030");
      expect(applied).toEqual([
        { level: 3, shown: 0 },
        { level: 3, shown: 3 },
      ]);
      expect(target.knob).toBe(before.knob);
      expect(target.tally).toBe(before.tally);
    });

    it("an enter handler's fold runs the node's update handler that reads it, in the entering step", () => {
      const push = defineSignal("push");
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(lamp.off, { signals: { push: (l) => lamp.on(l) } });
      const lampOn = defineFlow(lamp.on, {
        handlers: {
          arrive: {
            on: "enter",
            args: () => ({}),
            outcomes: { arrived: ok<{ watts: number }>().row((l, { watts }) => ({ ...l, watts })) },
          },
          show: { on: "update", args: (l) => ({ watts: l.watts }), outcomes: { showed: ok() } },
        },
      });
      const target = { lamp: { watts: 0 } };
      const showed: unknown[] = [];
      apply(target, [lamp], (sm) => {
        sm.addHandler(lampOn.arrive, (_args, { answer }) => answer.arrived({ watts: 5 }));
        sm.addHandler(lampOn.show, (args, { answer }) => {
          showed.push(args);
          return answer.showed();
        });
      });

      const result = dispatch(target, push());

      expect(showed).toEqual([{ watts: 5 }]);
      expect(result.outcomes.map(({ handler }) => handler)).toEqual(["lamp.on.arrive", "lamp.on.show"]);
    });

    it("in a failed step, the update handler above a node whose failure row wrote what its builder reads runs", () => {
      const push = defineSignal("push");
      const lamp = defineState<{ why: string }>()
        .name("lamp")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .variant("broken")
        .build();
      defineFlow(lamp.off, { signals: { push: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) } });
      const lampOn = defineFlow(lamp.on, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { noPower: rejected("no power") } } },
      });
      defineFlow(lamp.broken, { failure: (l, { reason }) => ({ ...l, why: reason ?? "" }) });
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .holds({ lamp })
        .variant("x", { initial: true })
        .build();
      const panelX = defineFlow(panel.x, {
        handlers: { follow: { on: "update", args: (p) => ({ why: p.lamp.why }), outcomes: { followed: ok() } } },
      });
      const target = { panel: { lamp: lamp.off({ why: "" }) } };
      const followed: unknown[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(lampOn.arrive, (_args, { answer }) => answer.noPower());
        sm.addHandler(panelX.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
      });

      expect(String(dispatch(target, push()))).toBe("Rejected: no power");

      expect(String(target.panel.lamp)).toBe("lamp.broken(why='no power')");
      expect(followed).toEqual([{ why: "no power" }]);
    });

    describe("a step whose folds keep changing its handlers' arguments", () => {
      const set = defineSignal<{ a: number }>("set");
      const fall = defineSignal("fall");

      /** A pair whose update handlers left and right each read a and b and answer what their rows write: left into b,
       * right into a, each one more than it read, so every round changes both handlers' arguments again. In y, an
       * enter handler refuses, so fall's step fails into an x whose a changed. */
      function definePair() {
        const pair = defineState<{ a: number; b: number }>()
          .name("pair")
          .signals({ set, fall })
          .variant("x", { initial: true })
          .variant("y")
          .build();
        const pairX = defineFlow(pair.x, {
          signals: {
            set: (p, { a }) => ({ ...p, a }),
            fall: (p) => StateResult.ok(pair.y(p), pair.x({ ...p, a: p.a + 1 })),
          },
          handlers: {
            left: {
              on: "update",
              args: (p) => ({ a: p.a, b: p.b }),
              outcomes: { movedB: ok<{ to: number }>().row((p, { to }) => ({ ...p, b: to })) },
            },
            right: {
              on: "update",
              args: (p) => ({ a: p.a, b: p.b }),
              outcomes: { movedA: ok<{ to: number }>().row((p, { to }) => ({ ...p, a: to })) },
            },
          },
        });
        const pairY = defineFlow(pair.y, {
          handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { refused: rejected("no") } } },
        });
        const target = { pair: { a: 0, b: 0 } };
        const calls = { count: 0 };
        apply(target, [pair], (sm) => {
          sm.addHandler(pairX.left, ({ a }, { answer }) => {
            calls.count++;
            return answer.movedB({ to: a + 1 });
          });
          sm.addHandler(pairX.right, ({ b }, { answer }) => {
            calls.count++;
            return answer.movedA({ to: b + 1 });
          });
          sm.addHandler(pairY.arrive, (_args, { answer }) => answer.refused());
        });
        return { target, calls };
      }

      it("is refused after 100 rounds with an error that names the handlers of the last round and their node, and nothing commits", () => {
        const { target, calls } = definePair();
        const before = target.pair;

        const result = dispatch(target, set({ a: 1 }));

        // Both handlers ran in each of the 100 rounds.
        expect(calls.count).toBe(200);
        expect(result.kind).toBe(ResultKind.Error);
        expect(result.code).toBe("SF104");
        expect(result.error?.message).toContain("pair.x.left on pair, pair.x.right on pair");
        expect(target.pair).toBe(before);
      });

      it("in a failed step, which commits whatever happens, its rounds stop after 100: it commits and keeps the error", () => {
        const { target, calls } = definePair();
        const before = target.pair;

        const result = dispatch(target, fall());

        expect(calls.count).toBe(200);
        expect(result.kind).toBe(ResultKind.Error);
        expect(result.code).toBe("SF104");
        expect(String(target.pair)).toMatch(/^pair\.x\(/);
        expect(target.pair).not.toBe(before);
      });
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
        .variant("x", { initial: true })
        .build();
      const knobX = defineFlow(knob.x, {
        signals: { poke: (k) => ({ ...k, count: k.count + 1 }) },
        handlers: { apply: { on: "update", args: (k) => ({ level: k.level }), outcomes: { applied: ok() } } },
      });
      return { knob, knobX };
    }

    it("a parent's row that gives its nested state another instance runs the child's handler when its arguments changed", () => {
      const { knob, knobX } = defineKnob();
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
        sm.addHandler(knobX.apply, ({ level }, { answer }) => {
          levels.push(level);
          return answer.applied();
        });
      });

      dispatch(target, turn({ level: 0 }));
      dispatch(target, turn({ level: 2 }));

      expect(levels).toEqual([2]);
    });

    it("an item a parent's row replaces with Items.with runs its handler when its arguments changed", () => {
      const { knob, knobX } = defineKnob();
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
        sm.addHandler(knobX.apply, ({ level }, { answer }) => {
          levels.push(level);
          return answer.applied();
        });
      });

      // a gets another instance with the same level, b one with a new level.
      dispatch(target, setKnob({ key: "a", level: 0 }));
      dispatch(target, setKnob({ key: "b", level: 1 }));

      expect(levels).toEqual([1]);
    });

    /** A board of knobs a and b whose update handler follow gets what `read` makes of its knobs. */
    function defineBoard(read: (knobs: Items<ReturnType<typeof defineKnob>["knob"]>) => object) {
      const { knob, knobX } = defineKnob();
      const board = defineState<{ knobs: Items<typeof knob> }>()
        .name("board")
        .holds({ knobs: knob })
        .variant("x", { initial: true })
        .build();
      const boardX = defineFlow(board.x, {
        handlers: { follow: { on: "update", args: (b) => read(b.knobs), outcomes: { followed: ok() } } },
      });
      const knobs = knob
        .items()
        .with("a", knob.x({ level: 0, count: 0 }))
        .with("b", knob.x({ level: 0, count: 0 }));
      const target = { board: { knobs } };
      const followed: unknown[] = [];
      apply(target, [board], (sm) => {
        sm.addHandler(boardX.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
        sm.addHandler(knobX.apply, (_args, { answer }) => answer.applied());
      });
      return { target, followed };
    }

    it("a change of a nested state that the parent's builder reads runs the parent's update handler once a step, with the new arguments, however many of its nested states changed", () => {
      const { target, followed } = defineBoard((knobs) => ({ counts: [...knobs.values()].map((k) => k.count) }));

      // Each knob's own row counts: the engine rebuilds the board around the new knobs, both in one step.
      dispatch(target, poke());

      expect(target.board.knobs.get("a")?.count).toBe(1);
      expect(followed).toEqual([{ counts: [1, 1] }]);
    });

    it("a change of a nested state that the parent's builder does not read runs nothing on the parent", () => {
      const { target, followed } = defineBoard((knobs) => ({ levels: [...knobs.values()].map((k) => k.level) }));

      dispatch(target, poke());

      expect(target.board.knobs.get("b")?.count).toBe(1);
      expect(followed).toEqual([]);
    });

    it("a parent the engine only rebuilds around its child's failed takes no failure", () => {
      const push = defineSignal("push");
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .variant("broken")
        .build();
      defineFlow(lamp.off, { signals: { push: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) } });
      const lampOn = defineFlow(lamp.on, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { noPower: rejected("no power") } } },
      });
      const panel = defineState<{ lamp: InstanceOf<typeof lamp>; note: string }>()
        .name("panel")
        .holds({ lamp })
        .variant("x", { initial: true })
        .build();
      const panelX = defineFlow(panel.x, {
        handlers: { follow: { on: "update", args: (p) => ({ lamp: String(p.lamp) }), outcomes: { followed: ok() } } },
        failure: (p) => ({ ...p, note: "failed" }),
      });
      const target = { panel: { lamp: lamp.off({ watts: 1 }), note: "" } };
      const followed: unknown[] = [];
      apply(target, [panel], (sm) => {
        sm.addHandler(lampOn.arrive, (_args, { answer }) => answer.noPower());
        sm.addHandler(panelX.follow, (args, { answer }) => {
          followed.push(args);
          return answer.followed();
        });
      });

      expect(String(dispatch(target, push()))).toBe("Rejected: no power");

      // The refused step rebuilt the panel around lamp.on, the failed step around lamp.broken.
      expect(followed).toEqual([{ lamp: "lamp.on(watts=1)" }, { lamp: "lamp.broken(watts=1)" }]);
      expect(String(target.panel.lamp)).toBe("lamp.broken(watts=1)");
      expect(target.panel.note).toBe("");
    });
  });
});
