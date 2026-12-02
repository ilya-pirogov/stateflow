import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  FAILURE,
  type HandlerRef,
  type InstanceOf,
  type Items,
  lock,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateInstance,
  type StateManager,
  StateResult,
  stateVar,
} from "..";
// A type the package does not export: the rows defineFlow takes for a variant.
import type { Rows } from "../rows";

/**
 * The failed path: `StateResult.ok(next, failed?)`. When a handler refuses the step, every answer with a failed
 * goes there, and an answer without one stays as it was. When no answer has a failed, nothing commits. Otherwise
 * the failed step runs, the diff from the snapshot the reducers ran on: it exits every node it leaves, so it exits
 * again a node the refused step exited when it leaves the same instance, gives a node it holds as the same instance no
 * call, also one the refused step exited, and folds the failure data, the refusal's reason among it, into every node
 * it enters or updates whose variant has a `failure` row. Its handlers' refusals do not stop its commit, and they become an Error
 * of the result. Every definition with rows is made inside its test, because defineFlow binds once per variant.
 */
describe("failed", () => {
  const push = defineSignal("push");

  // Log entries are delivered after the dispatch returns.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /**
   * `setup`, then each of `defaults`, through a copy of `sm` whose addHandler registers a handler only the first time
   * it is given one, so each default stands in for a handler `setup` left unregistered: the target's first send needs
   * every declared handler, and a second addHandler of one handler throws. The copy's `implementation: never` accepts
   * any handler's implementation.
   */
  function withDefaults(
    setup: (sm: StateManager) => void,
    ...defaults: Array<(sm: StateManager) => void>
  ): (sm: StateManager) => void {
    return (sm) => {
      const registered = new Set<HandlerRef>();
      const once = {
        ...sm,
        addHandler: (handler: HandlerRef, implementation: never) => {
          if (!registered.has(handler)) {
            registered.add(handler);
            sm.addHandler(handler, implementation);
          }
        },
      } as StateManager;
      setup(once);
      for (const register of defaults) {
        register(once);
      }
    };
  }

  type DoorProps = { n: number; reason?: string };

  /** The rows a test gives one variant of a state whose helper declares that variant's handlers: all but those. */
  type RowsBesideHandlers<V> = Omit<Rows<V>, "handlers">;

  /**
   * What each variant of the door declares: the exit handler leave, the update handler change, which may answer
   * changeStuck, the enter handler arrive, which may answer stuck or jamRefuses, and the commit handler settle. Each
   * gets the instance it runs for, so an update handler runs for every new instance, whatever its props.
   */
  const doorHandlers = {
    leave: { on: "exit", args: (s: DoorProps) => ({ s }), outcomes: { left: ok() } },
    change: {
      on: "update",
      args: (s: DoorProps) => ({ s }),
      outcomes: { changed: ok(), changeStuck: rejected("stuck") },
    },
    arrive: {
      on: "enter",
      args: (s: DoorProps) => ({ s }),
      outcomes: { arrived: ok(), stuck: rejected("stuck"), jamRefuses: rejected("jam refuses") },
    },
    settle: { on: "commit", args: (s: DoorProps) => ({ s }), outcomes: { settled: ok() } },
  } as const;

  /** A door: closed (initial), open and jammed; its flows are defineDoorFlows'. */
  const defineDoor = () =>
    defineState<DoorProps>()
      .name("door")
      .signals({ push })
      .variant("closed", { initial: true })
      .variant("open")
      .variant("jammed")
      .build();
  type Door = ReturnType<typeof defineDoor>;
  type DoorTarget = { door: InstanceOf<Door> };

  /** The flows of `door`'s variants: each declares doorHandlers beside the rows `rows` gives it. */
  function defineDoorFlows(
    door: Door,
    rows: {
      closed?: RowsBesideHandlers<Door["closed"]>;
      open?: RowsBesideHandlers<Door["open"]>;
      jammed?: RowsBesideHandlers<Door["jammed"]>;
    } = {},
  ) {
    return {
      closed: defineFlow(door.closed, { ...rows.closed, handlers: doorHandlers }),
      open: defineFlow(door.open, { ...rows.open, handlers: doorHandlers }),
      jammed: defineFlow(door.jammed, { ...rows.jammed, handlers: doorHandlers }),
    };
  }
  type DoorFlows = ReturnType<typeof defineDoorFlows>;
  type DoorVariant = keyof DoorFlows;

  /**
   * How an update or enter call refuses, by the label it records: "stuck" answers changeStuck from an update and stuck
   * from an enter; "jamRefuses" answers jamRefuses from an enter.
   */
  type Refusals = Record<string, "stuck" | "jamRefuses">;

  /**
   * A door target whose handlers on every variant, declared by `flows`, record "<kind> <instance>" (an enter or update
   * also the instance before) and answer what `refusals` gives for that record, passing otherwise.
   */
  function makeDoor(
    door: Door,
    flows: DoorFlows,
    calls: string[],
    refusals: Refusals = {},
    entries: StateFlowLogEntry[] = [],
  ) {
    const target = { door: { n: 0 } };
    const typed = target as unknown as DoorTarget;
    applyFlow(
      target,
      [door],
      (sm) => record(sm, flows, ["closed", "open", "jammed"], calls, refusals, () => typed.door),
      {
        logHandlers: [(entry) => entries.push(entry)],
      },
    );
    return typed;
  }

  /**
   * Registers every handler `flows` declares: those of the variants `recorded` record their calls to `calls` and answer
   * as makeDoor says; the others pass without a record. `held` gives the door the target holds, which is the instance
   * before the step, since a handler runs before its step commits.
   */
  function record(
    sm: StateManager,
    flows: DoorFlows,
    recorded: readonly DoorVariant[],
    calls: string[],
    refusals: Refusals,
    held: () => unknown,
  ): void {
    for (const variant of ["closed", "open", "jammed"] as const) {
      const flow = flows[variant];
      const note = (label: string): void => {
        if (recorded.includes(variant)) {
          calls.push(label);
        }
      };
      sm.addHandler(flow.leave, ({ s }, { answer }) => {
        note(`exit ${String(s)}`);
        return answer.left();
      });
      sm.addHandler(flow.change, ({ s }, { answer }) => {
        const label = `update ${String(s)} from ${String(held())}`;
        note(label);
        return refusals[label] === "stuck" ? answer.changeStuck() : answer.changed();
      });
      sm.addHandler(flow.arrive, ({ s }, { answer }) => {
        const label = `enter ${String(s)} from ${String(held())}`;
        note(label);
        return answer[refusals[label] ?? "arrived"]();
      });
      sm.addHandler(flow.settle, ({ s }, { answer }) => {
        note(`commit ${String(s)}`);
        return answer.settled();
      });
    }
  }

  describe("ok(next, failed)", () => {
    it("handlers pass: next commits, and failed does not, so no failure row runs", () => {
      const door = defineDoor();
      const failure = vi.fn((s: DoorProps) => s);
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) } },
        jammed: { failure },
      });
      const calls: string[] = [];
      const target = makeDoor(door, flows, calls);

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.OK);
      expect(String(target.door)).toBe("door.open(n=1)");
      expect(failure).not.toHaveBeenCalled();
      expect(calls).toEqual([
        "exit door.closed(n=0)",
        "enter door.open(n=1) from door.closed(n=0)",
        "commit door.open(n=1)",
      ]);
    });

    it("refused without failed: nothing commits, and the result is the merged refusal", () => {
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .build();
      const doorClosed = defineFlow(door.closed, {
        signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 })) },
        handlers: {
          first: { on: "exit", args: () => ({}), outcomes: { refusedFirst: rejected("first") } },
          second: { on: "exit", args: () => ({}), outcomes: { secondLeft: ok() } },
        },
      });
      const doorOpen = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { arrived: ok() } } },
      });
      const calls: string[] = [];
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) => {
        sm.addHandler(doorClosed.first, (_args, { answer }) => {
          calls.push("exit first");
          return answer.refusedFirst();
        });
        sm.addHandler(doorClosed.second, () => {
          calls.push("exit second");
          throw new Error("second");
        });
        sm.addHandler(doorOpen.arrive, (_args, { answer }) => {
          calls.push("enter door.open");
          return answer.arrived();
        });
      });
      const before = target.door;

      const result = dispatch(target, push());

      // Both exit handlers ran and their refusals merged, the Error over the Rejected; the enter phase did not run.
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe("second");
      expect(target.door).toBe(before);
      expect(calls).toEqual(["exit first", "exit second"]);
    });

    it("refused with failed: failed commits and the result is the merged refusal; the failed step leaves the instance the refused step left, so it exits it again, then enters failed", () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed({ n: 7 })) } },
      });
      const calls: string[] = [];
      const target = makeDoor(door, flows, calls, { "enter door.open(n=1) from door.closed(n=0)": "stuck" });

      const result = dispatch(target, push());

      expect(String(result)).toBe("Rejected: stuck");
      expect(String(target.door)).toBe("door.jammed(n=7)");
      expect(calls).toEqual([
        "exit door.closed(n=0)",
        "enter door.open(n=1) from door.closed(n=0)",
        "exit door.closed(n=0)",
        "enter door.jammed(n=7) from door.closed(n=0)",
        "commit door.jammed(n=7)",
      ]);
    });

    it("a failed of the variant the refused step exited is an update of the instance before the signal, which leaves no variant, so the exit does not run again; after a refused update it is an update too", () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.closed({ n: 5 })) } },
      });
      const calls: string[] = [];
      const target = makeDoor(door, flows, calls, { "enter door.open(n=1) from door.closed(n=0)": "stuck" });

      dispatch(target, push());

      expect(String(target.door)).toBe("door.closed(n=5)");
      // The diff from the snapshot the reducer ran on: closed to closed is an update; what the exit did stays done.
      expect(calls).toEqual([
        "exit door.closed(n=0)",
        "enter door.open(n=1) from door.closed(n=0)",
        "update door.closed(n=5) from door.closed(n=0)",
      ]);

      const shut = defineDoor();
      const shutFlows = defineDoorFlows(shut, {
        closed: { signals: { push: (s) => StateResult.ok(shut.closed({ n: s.n + 1 }), shut.closed({ n: 5 })) } },
      });
      const shutCalls: string[] = [];
      const shutTarget = makeDoor(shut, shutFlows, shutCalls, {
        "update door.closed(n=1) from door.closed(n=0)": "stuck",
      });

      dispatch(shutTarget, push());

      expect(shutCalls).toEqual([
        "update door.closed(n=1) from door.closed(n=0)",
        "update door.closed(n=5) from door.closed(n=0)",
      ]);
    });

    it("a failed that is the node's own instance before the signal gets no call after the refused step ran its exit: the exit stays done, and the node keeps that instance", async () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: {
          signals: {
            // The reducer's state is typed as its props, so the instance comes from ctx; the definition's call types
            // it as its variants' calls do, so ok() takes it as failed.
            push: (s, _signal, ctx) => StateResult.ok(door.open({ n: s.n + 1 }), door(ctx)),
          },
        },
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = makeDoor(door, flows, calls, { "enter door.open(n=1) from door.closed(n=0)": "stuck" }, entries);
      const before = target.door;

      const result = dispatch(target, push());
      await tick();

      expect(String(result)).toBe("Rejected: stuck");
      expect(target.door).toBe(before);
      expect(calls).toEqual(["exit door.closed(n=0)", "enter door.open(n=1) from door.closed(n=0)"]);
      // The failed step changes nothing, so the entry holds the attempt alone.
      expect(entries).toHaveLength(1);
      expect(entries[0].stateChanges).toEqual([
        { stateName: "door", oldState: "door.closed(n=0)", newState: "door.open(n=1)" },
      ]);
      expect(entries[0].finalStates).toEqual({ door: "door.closed(n=0)" });
    });

    it("every state with failed goes there, exited again where the failed step leaves the instance the refused step left, and one without stays as it was with no call, though the refused step exited it", () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) } },
      });
      const gate = defineState<{ n: number }>()
        .name("gate")
        .signals({ push })
        .variant("down", { initial: true })
        .variant("up")
        .build();
      const gateDown = defineFlow(gate.down, {
        signals: { push: (s) => gate.up(s) },
        handlers: {
          lower: { on: "exit", args: () => ({}), outcomes: { lowered: ok() } },
          close: { on: "enter", args: () => ({}), outcomes: { closedGate: ok() } },
        },
      });
      const gateUp = defineFlow(gate.up, {
        handlers: { raise: { on: "enter", args: () => ({}), outcomes: { gateStuck: rejected("gate stuck") } } },
      });
      const calls: string[] = [];
      const target = { door: { n: 0 }, gate: { n: 0 } };
      const typed = target as unknown as DoorTarget;
      applyFlow(target, [door, gate], (sm) => {
        record(sm, flows, ["closed", "open", "jammed"], calls, {}, () => typed.door);
        sm.addHandler(gateDown.lower, (_args, { answer }) => {
          calls.push("exit gate.down");
          return answer.lowered();
        });
        sm.addHandler(gateUp.raise, (_args, { answer }) => {
          calls.push("enter gate.up");
          return answer.gateStuck();
        });
        sm.addHandler(gateDown.close, (_args, { answer }) => {
          calls.push("enter gate.down");
          return answer.closedGate();
        });
      });
      const gateBefore = target.gate;

      const result = dispatch(target, push());

      expect(String(result)).toBe("Rejected: gate stuck");
      expect(String(typed.door)).toBe("door.jammed(n=0)");
      expect(target.gate).toBe(gateBefore);
      expect(calls).toEqual([
        "exit door.closed(n=0)",
        "exit gate.down",
        "enter door.open(n=1) from door.closed(n=0)",
        "enter gate.up",
        "exit door.closed(n=0)",
        "enter door.jammed(n=0) from door.closed(n=0)",
        "commit door.jammed(n=0)",
      ]);
    });

    it("a refused step and its failed step write one entry: the attempt's changes and handler results, then the failed step's", async () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) } },
      });
      const entries: StateFlowLogEntry[] = [];
      const target = makeDoor(door, flows, [], { "enter door.open(n=1) from door.closed(n=0)": "stuck" }, entries);

      dispatch(target, push());
      await tick();

      expect(entries).toHaveLength(1);
      const [entry] = entries;
      expect(entry.finalResult).toBe("Rejected: stuck");
      expect(entry.finalStates).toEqual({ door: "door.jammed(n=0)" });
      expect(entry.stateChanges).toEqual([
        { stateName: "door", oldState: "door.closed(n=0)", newState: "door.open(n=1)" },
        { stateName: "door", oldState: "door.closed(n=0)", newState: "door.jammed(n=0)" },
      ]);
      expect(entry.handlerResults.map((line) => [line.type, line.result])).toEqual([
        ["exit", "OK(left)"],
        ["enter", "Rejected(stuck): stuck"],
        ["exit", "OK(left)"],
        ["enter", "OK(arrived)"],
        ["commit", "OK(settled)"],
      ]);
    });
  });

  describe("an ancestor without failed", () => {
    /**
     * A panel holding one lamp; panel.idle -> panel.busy and lamp.off -> lamp.on both answer push. Each variant
     * declares an exit, an update and an enter handler, each given the variant it runs for; the update handler also
     * gets the instance, so it runs for every new instance. lamp.on's enter handler may refuse with noPower. Returns
     * the states and their variants' flows.
     */
    function definePanel(lampFailed: boolean) {
      const lampHandlers = {
        leave: { on: "exit", args: (l: object) => ({ variant: String(stateVar(l)) }), outcomes: { lampLeft: ok() } },
        change: {
          on: "update",
          args: (l: object) => ({ variant: String(stateVar(l)), l }),
          outcomes: { lampChanged: ok() },
        },
        arrive: {
          on: "enter",
          args: (l: object) => ({ variant: String(stateVar(l)) }),
          outcomes: { lampArrived: ok(), noPower: rejected("no power") },
        },
      } as const;
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .variant("broken")
        .build();
      const lampFlows = {
        off: defineFlow(lamp.off, {
          signals: { push: (l) => (lampFailed ? StateResult.ok(lamp.on(l), lamp.broken(l)) : lamp.on(l)) },
          handlers: lampHandlers,
        }),
        on: defineFlow(lamp.on, { handlers: lampHandlers }),
        broken: defineFlow(lamp.broken, { handlers: lampHandlers }),
      };
      const panelHandlers = {
        leave: { on: "exit", args: (p: object) => ({ variant: String(stateVar(p)) }), outcomes: { panelLeft: ok() } },
        change: {
          on: "update",
          args: (p: object) => ({ variant: String(stateVar(p)), p }),
          outcomes: { panelChanged: ok() },
        },
        arrive: {
          on: "enter",
          args: (p: object) => ({ variant: String(stateVar(p)) }),
          outcomes: { panelArrived: ok() },
        },
      } as const;
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .holds({ lamp })
        .signals({ push })
        .variant("idle", { initial: true })
        .variant("busy")
        .build();
      const panelFlows = {
        idle: defineFlow(panel.idle, { signals: { push: (p) => panel.busy(p) }, handlers: panelHandlers }),
        busy: defineFlow(panel.busy, { handlers: panelHandlers }),
      };
      return { lamp, panel, lampFlows, panelFlows };
    }

    it("exited by the refused step, it stays as it was: the failed step gives it no call, or an update when a child's failed rebuilt it; a child that its failed replaces is exited again", () => {
      for (const lampFailed of [true, false]) {
        const { lamp, panel, lampFlows, panelFlows } = definePanel(lampFailed);
        // A second state with failed, so a failed step runs when the lamp declares none.
        const door = defineDoor();
        const flows = defineDoorFlows(door, {
          closed: { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } },
        });
        const calls: string[] = [];
        const target = { panel: { lamp: lamp.off({ watts: 1 }) }, door: { n: 0 } };
        const typed = target as unknown as { panel: InstanceOf<typeof panel>; door: InstanceOf<Door> };
        applyFlow(target, [panel, door], (sm) => {
          for (const flow of [lampFlows.off, lampFlows.on, lampFlows.broken]) {
            sm.addHandler(flow.leave, ({ variant: name }, { answer }) => {
              calls.push(`exit ${name}`);
              return answer.lampLeft();
            });
            sm.addHandler(flow.arrive, ({ variant: name }, { answer }) => {
              calls.push(`enter ${name}`);
              return flow === lampFlows.on ? answer.noPower() : answer.lampArrived();
            });
            sm.addHandler(flow.change, ({ variant: name }, { answer }) => {
              calls.push(`update ${name}`);
              return answer.lampChanged();
            });
          }
          for (const flow of [panelFlows.idle, panelFlows.busy]) {
            sm.addHandler(flow.leave, ({ variant: name }, { answer }) => {
              calls.push(`exit ${name}`);
              return answer.panelLeft();
            });
            sm.addHandler(flow.arrive, ({ variant: name }, { answer }) => {
              calls.push(`enter ${name}`);
              return answer.panelArrived();
            });
            sm.addHandler(flow.change, ({ variant: name }, { answer }) => {
              calls.push(`update ${name}`);
              return answer.panelChanged();
            });
          }
          record(sm, flows, ["jammed"], calls, {}, () => typed.door);
        });
        const panelBefore = target.panel;

        const result = dispatch(target, push());

        expect(String(result), String(lampFailed)).toBe("Rejected: no power");
        expect(stateVar(typed.panel), String(lampFailed)).toBe(panel.idle);
        expect(String(typed.door), String(lampFailed)).toBe("door.jammed(n=0)");
        const failedStep = calls.slice(calls.indexOf("enter lamp.on") + 1);
        // The refused step exited the panel and its lamp; what those exits did stays done.
        expect(calls.slice(0, 2), String(lampFailed)).toEqual(["exit lamp.off", "exit panel.idle"]);
        if (lampFailed) {
          // The engine rebuilt the panel around the lamp's failed: an update of the panel, whose builder gets its
          // instance. The failed step leaves the lamp the refused step left, so it exits it again.
          expect(String(typed.panel.lamp)).toBe("lamp.broken(watts=1)");
          expect(failedStep).toEqual([
            "exit lamp.off",
            "update panel.idle",
            "enter lamp.broken",
            "enter door.jammed(n=0) from door.closed(n=0)",
            "commit door.jammed(n=0)",
          ]);
        } else {
          expect(target.panel).toBe(panelBefore);
          expect(failedStep).toEqual(["enter door.jammed(n=0) from door.closed(n=0)", "commit door.jammed(n=0)"]);
        }
      }
    });
  });

  describe("what the refused step exited", () => {
    it("a child that a parent's next removed, and whose parent's failed brings it back as the same instance, gets no call: its exit stays done; the parent's failed is an update; at the top level and nested", () => {
      for (const nested of [false, true]) {
        const lamp = defineState<{ watts: number }>().name("lamp").variant("off", { initial: true }).build();
        const lampOff = defineFlow(lamp.off, {
          handlers: {
            leave: { on: "exit", args: (l, ctx) => ({ lamp: String(l), key: ctx.key }), outcomes: { left: ok() } },
            arrive: { on: "enter", args: (l) => ({ lamp: String(l) }), outcomes: { arrived: ok() } },
          },
        });
        const slot = defineState<{ n: number; lamp?: InstanceOf<typeof lamp> }>()
          .name("slot")
          .holds({ lamp })
          .signals({ push })
          .variant("idle", { initial: true })
          .build();
        // next drops the lamp; failed holds the very lamp the reducer ran on.
        const slotIdle = defineFlow(slot.idle, {
          signals: { push: (s) => StateResult.ok(slot.idle({ n: s.n + 1 }), slot.idle({ ...s, n: 9 })) },
          handlers: { change: { on: "update", args: (s) => ({ n: s.n }), outcomes: { changed: ok() } } },
        });
        const root = defineState<{ slot: InstanceOf<typeof slot> }>()
          .name("root")
          .holds({ slot })
          .variant("x", { initial: true })
          .build();
        const gate = defineState<{ n: number }>()
          .name("gate")
          .signals({ push })
          .variant("down", { initial: true })
          .build();
        const gateDown = defineFlow(gate.down, {
          signals: { push: (g) => ({ n: g.n + 1 }) },
          handlers: { lift: { on: "update", args: (g) => ({ n: g.n }), outcomes: { stuck: rejected("stuck") } } },
        });
        const calls: string[] = [];
        const register = (sm: StateManager): void => {
          sm.addHandler(lampOff.leave, ({ lamp: left, key }, { answer }) => {
            calls.push(`exit ${left} ${String(key)}`);
            return answer.left();
          });
          sm.addHandler(lampOff.arrive, ({ lamp: entered }, { answer }) => {
            calls.push(`enter ${entered}`);
            return answer.arrived();
          });
          sm.addHandler(slotIdle.change, ({ n }, { answer }) => {
            calls.push(`update slot n=${n}`);
            return answer.changed();
          });
          sm.addHandler(gateDown.lift, (_args, { answer }) => {
            calls.push("update gate");
            return answer.stuck();
          });
        };
        const held = { n: 0, lamp: lamp.off({ watts: 1 }) };
        const inRoot = { root: { slot: slot.idle(held) }, gate: { n: 0 } };
        const atTop = { slot: held, gate: { n: 0 } };
        if (nested) {
          applyFlow(inRoot, [root, gate], register);
        } else {
          applyFlow(atTop, [slot, gate], register);
        }
        const target: { gate: unknown } = nested ? inRoot : atTop;
        const label = nested ? "nested" : "top level";
        const gateBefore = target.gate;
        const slotAt = (): InstanceOf<typeof slot> =>
          nested
            ? (inRoot as unknown as { root: InstanceOf<typeof root> }).root.slot
            : (atTop as unknown as { slot: InstanceOf<typeof slot> }).slot;
        const lampBefore = slotAt().lamp;

        const result = dispatch(target, push());

        expect(String(result), label).toBe("Rejected: stuck");
        expect(slotAt().n, label).toBe(9);
        expect(slotAt().lamp, label).toBe(lampBefore);
        expect(target.gate, label).toBe(gateBefore);
        expect(calls, label).toEqual([
          "exit lamp.off(watts=1) undefined",
          "update slot n=1",
          "update gate",
          "update slot n=9",
        ]);
      }
    });
  });

  describe("every end of a dispatch", () => {
    const start = defineSignal("start");
    const stop = defineSignal("stop");
    const go = defineSignal("go");

    type JobProps = { n: number; reason?: string };

    /**
     * A job whose idle reducer declares done through running (transitional), with failed, and answers go with
     * stopped and no failed; running's stop reducer is an abort reducer; failed's failure row takes the reason. idle
     * declares the exit handlers release and unlock, which may refuse with first and second; running the enter handler
     * begin, which may refuse with busy; done the transition handler work, which may refuse with noRoute; failed the
     * enter handler mend, which may refuse with jamRefuses. Returns the state and its variants' flows.
     */
    function defineJob() {
      const job = defineState<JobProps>()
        .name("job")
        .signals({ start, stop, go })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .variant("stopped")
        .build();
      const jobIdle = defineFlow(job.idle, {
        signals: {
          start: (s) =>
            StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s), { timeoutMs: 100 }),
          go: (s) => job.stopped(s),
        },
        handlers: {
          release: { on: "exit", args: () => ({}), outcomes: { released: ok(), first: rejected("first") } },
          unlock: { on: "exit", args: () => ({}), outcomes: { unlocked: ok(), second: rejected("second") } },
        },
      });
      const jobRunning = defineFlow(job.running, {
        signals: { stop: (s) => job.stopped(s) },
        handlers: { begin: { on: "enter", args: () => ({}), outcomes: { begun: ok(), busy: rejected("busy") } } },
      });
      const jobDone = defineFlow(job.done, {
        handlers: {
          work: { on: "transition", args: () => ({}), outcomes: { worked: ok(), noRoute: rejected("no route") } },
        },
      });
      const jobFailed = defineFlow(job.failed, {
        failure: (s, { reason }) => ({ ...s, reason }),
        handlers: {
          mend: { on: "enter", args: () => ({}), outcomes: { mended: ok(), jamRefuses: rejected("jam refuses") } },
        },
      });
      return { job, jobIdle, jobRunning, jobDone, jobFailed };
    }

    type Job = ReturnType<typeof defineJob>;

    /** A target of the job's flow, with the handlers `init` registers, and every other one passing. */
    function makeJob(made: Job, init: (sm: StateManager) => void): { job: InstanceOf<Job["job"]> } {
      const target = { job: { n: 0 } };
      applyFlow(
        target,
        [made.job],
        withDefaults(init, (sm) => {
          sm.addHandler(made.jobIdle.release, (_args, { answer }) => answer.released());
          sm.addHandler(made.jobIdle.unlock, (_args, { answer }) => answer.unlocked());
          sm.addHandler(made.jobRunning.begin, (_args, { answer }) => answer.begun());
          sm.addHandler(made.jobDone.work, async (_args, { answer }) => answer.worked());
          sm.addHandler(made.jobFailed.mend, (_args, { answer }) => answer.mended());
        }),
      );
      return target as unknown as { job: InstanceOf<Job["job"]> };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("everything passed: next commits, and the result is OK", async () => {
      const made = defineJob();
      const t = makeJob(made, () => {});

      const outcome = await dispatch(t, start()).done();

      expect(String(outcome)).toBe("OK");
      expect(String(t.job)).toBe("job.done(n=1)");
    });

    it("a handler of a step refused it and the reducer gave no failed, as only an ok answer may: the state is as it was, and the result is the merged refusal", () => {
      const made = defineJob();
      const t = makeJob(made, (sm) => {
        sm.addHandler(made.jobIdle.release, (_args, { answer }) => answer.first());
        sm.addHandler(made.jobIdle.unlock, (_args, { answer }) => answer.second());
      });
      const before = t.job;

      const result = dispatch(t, go());

      expect(String(result)).toBe("Rejected: first");
      expect(t.job).toBe(before);
    });

    it("a handler of a step refused it and a failed is given: failed commits with the refusal as its reason, and the result is the merged refusal", () => {
      const made = defineJob();
      const t = makeJob(made, (sm) => sm.addHandler(made.jobRunning.begin, (_args, { answer }) => answer.busy()));

      const result = dispatch(t, start());

      expect(String(result)).toBe("Rejected: busy");
      expect(String(t.job)).toBe("job.failed(n=0 reason=busy)");
    });

    it("the work refused, or outlasted its timeout: failed commits with the refusal's message or the timeout's as its reason, and the result is the refusal, or an Error whose error is the TransitionAborted of kind timeout", async () => {
      for (const [work, text, reason] of [
        ["refuses", "Rejected: no route", "no route"],
        [
          "never answers",
          "TransitionAborted: job did not reach job.done within 100 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
          "job did not reach job.done within 100 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
        ],
      ] as const) {
        const made = defineJob();
        const t = makeJob(made, (sm) =>
          sm.addHandler(
            made.jobDone.work,
            work === "refuses" ? async (_args, { answer }) => answer.noRoute() : () => new Promise<never>(() => {}),
          ),
        );

        const r = dispatch(t, start());
        await vi.advanceTimersByTimeAsync(100);

        expect(String(await r.done())).toBe(text);
        expect(stateVar(t.job)).toBe(made.job.failed);
        expect(t.job.reason).toBe(reason);
      }
    });

    it("a handler of the step into failed refused it: failed commits anyway with its reason, and the result is that handler's Error", async () => {
      const made = defineJob();
      const t = makeJob(made, (sm) => {
        sm.addHandler(made.jobDone.work, async (_args, { answer }) => answer.noRoute());
        sm.addHandler(made.jobFailed.mend, (_args, { answer }) => answer.jamRefuses());
      });

      const outcome = await dispatch(t, start()).done();

      expect(outcome.kind).toBe(ResultKind.Error);
      expect(outcome.error?.message).toBe(
        "jam refuses [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal.",
      );
      expect(String(t.job)).toBe("job.failed(n=0 reason='no route')");
    });

    it("an abort was accepted: the state is the abort reducer's; the transition's result is Rejected 'aborted by stop', the abort's that of its step", async () => {
      const made = defineJob();
      const t = makeJob(made, (sm) =>
        sm.addHandler(made.jobDone.work, (_args, { signal }) => {
          return new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          });
        }),
      );
      const send = await lock(t);
      const original = send(start());

      const aborting = send(stop(), { abort: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(String(await original.done())).toBe("Rejected: aborted by stop");
      expect(String(await aborting.done())).toBe("OK");
      expect(String(t.job)).toBe("job.stopped(n=0)");
      await send[Symbol.asyncDispose]();
    });

    it("disposeFlow ran during the work: nothing more commits, and the result is an Error", async () => {
      const made = defineJob();
      const t = makeJob(made, (sm) => sm.addHandler(made.jobDone.work, () => new Promise<never>(() => {})));
      const r = dispatch(t, start());

      disposeFlow(t);
      await vi.advanceTimersByTimeAsync(100);

      expect((await r.done()).kind).toBe(ResultKind.Error);
      expect(Reflect.has(t, "job")).toBe(false);
    });
  });

  describe("the failure row", () => {
    /** The failure row that puts the reason in props. */
    const withReason = (s: DoorProps, { reason }: { reason?: string }): DoorProps => ({ ...s, reason });

    it("a failed step folds { kind, reason, outcome: the rejected outcome's name, handler: its handler's id } into failed through its variant's failure row: kind rejected, and the reason of a rejected outcome, the first of two that merged; a rejected outcome without a reason gives none", () => {
      for (const [answers, reason] of [
        [["first", "second"], "first"],
        [["plain", "unlatched"], undefined],
      ] as const) {
        const door = defineState<DoorProps>()
          .name("door")
          .signals({ push })
          .variant("closed", { initial: true })
          .variant("open")
          .variant("jammed")
          .build();
        const seen: Array<{ reason?: string }> = [];
        const doorClosed = defineFlow(door.closed, {
          signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) },
          handlers: {
            release: { on: "exit", args: () => ({}), outcomes: { first: rejected("first"), plain: rejected() } },
            unlatch: { on: "exit", args: () => ({}), outcomes: { second: rejected("second"), unlatched: ok() } },
          },
        });
        defineFlow(door.jammed, {
          failure: (s, failure) => {
            seen.push(failure);
            return withReason(s, failure);
          },
        });
        const target = { door: { n: 0 } };
        applyFlow(target, [door], (sm) => {
          sm.addHandler(doorClosed.release, (_args, { answer }) => answer[answers[0]]());
          sm.addHandler(doorClosed.unlatch, (_args, { answer }) => answer[answers[1]]());
        });
        const typed = target as unknown as { door: InstanceOf<typeof door> };

        dispatch(target, push());

        expect(seen, String(answers)).toEqual([
          { kind: "rejected", reason, error: undefined, outcome: answers[0], handler: "door.closed.release" },
        ]);
        expect(stateVar(typed.door), String(answers)).toBe(door.jammed);
        expect(typed.door.reason, String(answers)).toBe(reason);
      }
    });

    it("the reason of an Error is its error's message: two merged Errors give their AggregateError's joined message", () => {
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) } });
      const doorOpen = defineFlow(door.open, {
        handlers: {
          first: { on: "enter", args: () => ({}), outcomes: { firstPassed: ok() } },
          second: { on: "enter", args: () => ({}), outcomes: { secondPassed: ok() } },
        },
      });
      defineFlow(door.jammed, { failure: withReason });
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) => {
        sm.addHandler(doorOpen.first, () => {
          throw new Error("broken");
        });
        sm.addHandler(doorOpen.second, () => {
          throw new Error("worse");
        });
      });
      const typed = target as unknown as { door: InstanceOf<typeof door> };

      const result = dispatch(target, push());

      expect(result.error?.message).toBe("broken; worse");
      expect(typed.door.reason).toBe("broken; worse");
    });

    it("a handler that throws gives the failure row kind error, whose error is that very Error and whose reason its message", () => {
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      const seen: unknown[] = [];
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) } });
      const { arrive } = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { arrived: ok() } } },
      });
      defineFlow(door.jammed, {
        failure: (s, failure) => {
          seen.push(failure);
          return s;
        },
      });
      const broken = new Error("broken");
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) =>
        sm.addHandler(arrive, () => {
          throw broken;
        }),
      );

      dispatch(target, push());

      expect(seen).toEqual([{ kind: "error", reason: "broken", error: broken, handler: "door.open.arrive" }]);
      expect((seen[0] as { error: unknown }).error).toBe(broken);
    });

    it("the failure row folds into a node the failed step updates too: a failed of the variant the node had before the signal", () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: {
          signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.closed({ n: 5 })) },
          failure: withReason,
        },
      });
      const calls: string[] = [];
      const target = makeDoor(door, flows, calls, { "enter door.open(n=1) from door.closed(n=0)": "stuck" });

      dispatch(target, push());

      // The failure row's fold gives the door a new instance of closed. The arguments of its update handler change are the
      // instance itself (doorHandlers), so a further round runs it again.
      expect(calls.slice(-2)).toEqual([
        "update door.closed(n=5) from door.closed(n=0)",
        "update door.closed(n=5 reason=stuck) from door.closed(n=0)",
      ]);
      expect(String(target.door)).toBe("door.closed(n=5 reason=stuck)");
    });

    it("a variant without a failure row folds nothing, which is no error: failed keeps the props its reducer gave", () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed({ n: 7 })) } },
      });
      const target = makeDoor(door, flows, [], { "enter door.open(n=1) from door.closed(n=0)": "stuck" });

      const result = dispatch(target, push());

      expect(String(result)).toBe("Rejected: stuck");
      expect(String(target.door)).toBe("door.jammed(n=7)");
    });

    it("the failure row folds in the same fold as the enter handlers' outcomes, before them: an enter handler sees failed as its reducer gave it, the commit handlers see both", () => {
      const door = defineState<DoorProps & { notes?: string }>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } });
      const doorOpen = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("stuck") } } },
      });
      const doorJammed = defineFlow(door.jammed, {
        failure: (s, { reason }) => ({ ...s, reason }),
        handlers: {
          note: {
            on: "enter",
            args: (s) => ({ reason: s.reason }),
            outcomes: {
              // Reads the reason the failure row folded in before it.
              noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, notes: `${note} after ${s.reason}` })),
            },
          },
          settle: {
            on: "commit",
            args: (s) => ({ reason: s.reason, notes: s.notes }),
            outcomes: { settled: ok() },
          },
        },
      });
      const seen: string[] = [];
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) => {
        sm.addHandler(doorOpen.arrive, (_args, { answer }) => answer.stuck());
        sm.addHandler(doorJammed.note, ({ reason }, { answer }) => {
          seen.push(`enter sees ${String(reason)}`);
          return answer.noted({ note: "seen" });
        });
        sm.addHandler(doorJammed.settle, ({ reason, notes }, { answer }) => {
          seen.push(`commit sees ${reason}, ${notes}`);
          return answer.settled();
        });
      });

      dispatch(target, push());

      expect(seen).toEqual(["enter sees undefined", "commit sees stuck, seen after stuck"]);
    });

    it("an outcome the variant declares under the name failure does not collide with the failure row: each folds through its own row", () => {
      const door = defineState<DoorProps & { note?: string }>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } });
      const doorOpen = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("stuck") } } },
      });
      const doorJammed = defineFlow(door.jammed, {
        failure: (s, { reason }) => ({ ...s, reason }),
        handlers: {
          note: {
            on: "enter",
            args: () => ({}),
            outcomes: { failure: ok<{ note: string }>().row((s, { note }) => ({ ...s, note })) },
          },
        },
      });
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) => {
        sm.addHandler(doorOpen.arrive, (_args, { answer }) => answer.stuck());
        sm.addHandler(doorJammed.note, (_args, { answer }) => answer.failure({ note: "from the handler" }));
      });

      const result = dispatch(target, push());

      expect(String(result)).toBe("Rejected: stuck");
      expect(String(target.door)).toBe("door.jammed(n=0 reason=stuck note='from the handler')");
    });

    it("a symbol user code makes, even with Symbol.for('FAILURE'), is not FAILURE: a row keyed by it gets no failure", () => {
      const mine = Symbol.for("FAILURE");
      // A door whose open's enter handler refuses, declared in the variant's options: the FAILURE key is a row of that
      // form only.
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open", {
          handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("stuck") } } },
        })
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open({ n: s.n + 1 }), door.jammed(s)) } });
      // Cast, as plain JavaScript would pass it: the rows' type takes no key but the declared names and FAILURE.
      defineFlow(door.jammed, { outcomes: { [mine]: (s: DoorProps) => ({ ...s, reason: "mine" }) } } as never);
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) =>
        sm.addHandler(door.open.handlers.arrive, (_args, { answer }) => answer.stuck()),
      );

      dispatch(target, push());

      expect(mine).not.toBe(FAILURE);
      expect(String(target.door)).toBe("door.jammed(n=0)");
    });

    it("a failure row that throws in a failed step is skipped: failed commits without its reason, its Error joins the result, and the outcomes still fold", () => {
      const door = defineState<DoorProps & { note?: string }>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } });
      const doorOpen = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("stuck") } } },
      });
      const doorJammed = defineFlow(door.jammed, {
        failure: () => {
          throw new Error("reducer broke");
        },
        handlers: {
          note: {
            on: "enter",
            args: () => ({}),
            outcomes: { noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, note })) },
          },
        },
      });
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) => {
        sm.addHandler(doorOpen.arrive, (_args, { answer }) => answer.stuck());
        sm.addHandler(doorJammed.note, (_args, { answer }) => answer.noted({ note: "noted" }));
      });

      const result = dispatch(target, push());

      expect(String(target.door)).toBe("door.jammed(n=0 note=noted)");
      // The failed step's Error outranks the refused step's Rejected.
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe("reducer broke");
    });

    it("a state without signals takes its failure row alone", () => {
      const lamp = defineState<{ watts: number; reason?: string }>()
        .name("lamp")
        .variant("off", { initial: true })
        .variant("broken")
        .build();
      defineFlow(lamp.broken, { failure: (l, { reason }) => ({ ...l, reason }) });
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .holds({ lamp })
        .signals({ push })
        .variant("idle", { initial: true })
        .variant("busy")
        .build();
      defineFlow(panel.idle, {
        signals: { push: (p) => StateResult.ok(panel.busy(p), panel.idle({ lamp: lamp.broken(p.lamp) })) },
      });
      const { occupy } = defineFlow(panel.busy, {
        handlers: { occupy: { on: "enter", args: () => ({}), outcomes: { noRoom: rejected("no room") } } },
      });
      const target = { panel: { lamp: lamp.off({ watts: 1 }) } };
      applyFlow(target, [panel], (sm) => sm.addHandler(occupy, (_args, { answer }) => answer.noRoom()));
      const typed = target as unknown as { panel: InstanceOf<typeof panel> };

      const result = dispatch(target, push());

      expect(String(result)).toBe("Rejected: no room");
      expect(String(typed.panel.lamp)).toBe("lamp.broken(watts=1 reason='no room')");
    });

    it("a node the failed step leaves as it is runs no failure row: it keeps its instance", () => {
      const door = defineDoor();
      const failure = vi.fn(withReason);
      const flows = defineDoorFlows(door, {
        closed: {
          signals: { push: (s, _signal, ctx) => StateResult.ok(door.open({ n: s.n + 1 }), door(ctx)) },
          failure,
        },
      });
      const target = makeDoor(door, flows, [], { "enter door.open(n=1) from door.closed(n=0)": "stuck" });
      const before = target.door;

      const result = dispatch(target, push());

      expect(String(result)).toBe("Rejected: stuck");
      expect(target.door).toBe(before);
      expect(failure).not.toHaveBeenCalled();
    });

    it("a function as failed in a reducer: ok refuses it there, which is the reducer's Error, and nothing runs", () => {
      // Called as plain JavaScript would call it: a function as failed does not compile.
      const okOf = StateResult.ok as (...args: unknown[]) => StateResult;
      const door = defineDoor();
      const jammed = () => door.jammed({ n: 0 });
      const flows = defineDoorFlows(door, { closed: { signals: { push: (s) => okOf(door.open(s), jammed) } } });
      const calls: string[] = [];
      const target = makeDoor(door, flows, calls);
      const before = target.door;

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "StateResult.ok: failed must be an instance of next's state [SF069] Pass a failed made by a variant of next's state.",
      );
      expect(target.door).toBe(before);
      expect(calls).toEqual([]);
    });
  });

  describe("a failed instance checked when the reducer returns", () => {
    it("of another state: the reducer's Error, and nothing runs", () => {
      const other = defineState<{ n: number }>().name("other").variant("x", { initial: true }).build();
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        // Another state's instance as failed does not type-check, hence the cast.
        closed: { signals: { push: (s) => StateResult.ok(door.open(s), other.x({ n: 0 }) as never) } },
      });
      const calls: string[] = [];
      const target = makeDoor(door, flows, calls);

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "StateResult.ok: failed must be an instance of next's state [SF069] Pass a failed made by a variant of next's state.",
      );
      expect(calls).toEqual([]);
    });

    it("replacing an answered node below: an Error, and nothing runs", () => {
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(lamp.off, { signals: { push: (l) => lamp.on(l) } });
      const { light } = defineFlow(lamp.on, {
        handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } },
      });
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .holds({ lamp })
        .signals({ push })
        .variant("idle", { initial: true })
        .variant("busy")
        .build();
      // next keeps the lamp the lamp's reducer answered for; failed holds another lamp in its place.
      defineFlow(panel.idle, {
        signals: { push: (p) => StateResult.ok(panel.busy(p), panel.idle({ lamp: lamp.off({ watts: 0 }) })) },
      });
      const entered: string[] = [];
      const target = { panel: { lamp: lamp.off({ watts: 1 }) } };
      applyFlow(target, [panel], (sm) => {
        sm.addHandler(light, (_args, { answer }) => {
          entered.push("lamp.on");
          return answer.lit();
        });
      });
      const before = target.panel;

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "panel replaced or removed panel.lamp, whose own reducer also answered [SF023] Keep the nested state in the parent's answer, or let only one of the two reducers answer.",
      );
      expect(target.panel).toBe(before);
      expect(entered).toEqual([]);
    });
  });

  describe("nested failed", () => {
    const go = defineSignal("go");

    /**
     * A lamp that go switches on, with broken as its failed; on's enter handler light may refuse with noPower. Returns
     * the state and on's flow; broken's is left to the test.
     */
    const defineLamp = () => {
      const lamp = defineState<{ watts: number; reason?: string }>()
        .name("lamp")
        .signals({ go })
        .variant("off", { initial: true })
        .variant("on")
        .variant("broken")
        .build();
      defineFlow(lamp.off, { signals: { go: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) } });
      const lampOn = defineFlow(lamp.on, {
        handlers: { light: { on: "enter", args: () => ({}), outcomes: { noPower: rejected("no power") } } },
      });
      return { lamp, lampOn };
    };

    /** A box that go fills, with broken as its failed; full's enter handler fill refuses with tooHeavy. Returns the
     * state and full's flow. */
    const defineBox = () => {
      const box = defineState<{ n: number }>()
        .name("box")
        .signals({ go })
        .variant("empty", { initial: true })
        .variant("full")
        .variant("broken")
        .build();
      defineFlow(box.empty, { signals: { go: (b) => StateResult.ok(box.full({ n: b.n + 1 }), box.broken(b)) } });
      const boxFull = defineFlow(box.full, {
        handlers: { fill: { on: "enter", args: () => ({}), outcomes: { tooHeavy: rejected("too heavy") } } },
      });
      return { box, boxFull };
    };

    it("every node the failed step enters or updates runs its failure row: the parent's failed and the child's failed inside it both get the reason", () => {
      const { lamp, lampOn } = defineLamp();
      defineFlow(lamp.broken, { failure: (l, { reason }) => ({ ...l, reason }) });
      const panel = defineState<{ lamp: InstanceOf<typeof lamp>; reason?: string }>()
        .name("panel")
        .holds({ lamp })
        .signals({ go })
        .variant("idle", { initial: true })
        .variant("busy")
        .variant("jammed")
        .build();
      defineFlow(panel.idle, { signals: { go: (p) => StateResult.ok(panel.busy(p), panel.jammed(p)) } });
      defineFlow(panel.jammed, { failure: (p, { reason }) => ({ ...p, reason }) });
      const target = { panel: { lamp: lamp.off({ watts: 1 }) } };
      applyFlow(target, [panel], (sm) => {
        sm.addHandler(lampOn.light, (_args, { answer }) => answer.noPower());
      });
      const typed = target as unknown as { panel: InstanceOf<typeof panel> };

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no power");
      expect(stateVar(typed.panel)).toBe(panel.jammed);
      expect(typed.panel.reason).toBe("no power");
      expect(stateVar(typed.panel.lamp)).toBe(lamp.broken);
      expect(typed.panel.lamp.reason).toBe("no power");
    });

    it("a nested node's failed is its parent's answer with the child's failed in it", () => {
      const { lamp, lampOn } = defineLamp();
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .holds({ lamp })
        .signals({ go })
        .variant("idle", { initial: true })
        .variant("busy")
        .variant("jammed")
        .build();
      defineFlow(panel.idle, { signals: { go: (p) => StateResult.ok(panel.busy(p), panel.jammed(p)) } });
      const target = { panel: { lamp: lamp.off({ watts: 1 }) } };
      applyFlow(target, [panel], (sm) => {
        sm.addHandler(lampOn.light, (_args, { answer }) => answer.noPower());
      });

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no power");
      expect(String(target.panel)).toBe("panel.jammed(lamp=lamp.broken(watts=1))");
    });

    it("a nested node whose failed is its own instance before the signal gets no call after the refused step ran its exit, and neither does its parent: the panel keeps its instance", async () => {
      // Each variant declares an exit, an update and an enter handler, each given the instance it runs for; on's
      // enter handler refuses.
      const lampHandlers = {
        leave: { on: "exit", args: (l: object) => ({ lamp: String(l) }), outcomes: { lampLeft: ok() } },
        change: { on: "update", args: (l: object) => ({ lamp: String(l) }), outcomes: { lampChanged: ok() } },
      } as const;
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .signals({ go })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      const lampOff = defineFlow(lamp.off, {
        signals: {
          // ctx.parent is the panel the reducer ran on, so its lamp is the instance before the signal.
          go: (l, _signal, ctx) =>
            StateResult.ok(lamp.on(l), (ctx.parent as unknown as { lamp: ReturnType<typeof lamp.off> }).lamp),
        },
        handlers: {
          ...lampHandlers,
          arrive: { on: "enter", args: (l) => ({ lamp: String(l) }), outcomes: { lampArrived: ok() } },
        },
      });
      const lampOn = defineFlow(lamp.on, {
        handlers: {
          ...lampHandlers,
          arrive: { on: "enter", args: (l) => ({ lamp: String(l) }), outcomes: { noPower: rejected("no power") } },
        },
      });
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .holds({ lamp })
        .variant("idle", { initial: true })
        .build();
      const panelIdle = defineFlow(panel.idle, {
        handlers: {
          leave: { on: "exit", args: (p) => ({ panel: String(p) }), outcomes: { panelLeft: ok() } },
          change: { on: "update", args: (p) => ({ panel: String(p) }), outcomes: { panelChanged: ok() } },
          arrive: { on: "enter", args: (p) => ({ panel: String(p) }), outcomes: { panelArrived: ok() } },
        },
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { panel: { lamp: lamp.off({ watts: 1 }) } };
      const typed = target as unknown as { panel: InstanceOf<typeof panel> };
      applyFlow(
        target,
        [panel],
        (sm) => {
          for (const flow of [lampOff, lampOn]) {
            sm.addHandler(flow.leave, ({ lamp: left }, { answer }) => {
              calls.push(`exit ${left}`);
              return answer.lampLeft();
            });
            sm.addHandler(flow.change, ({ lamp: changed }, { answer }) => {
              calls.push(`update ${changed}`);
              return answer.lampChanged();
            });
          }
          // The target holds the lamp before the step, since a handler runs before its step commits.
          sm.addHandler(lampOff.arrive, ({ lamp: entered }, { answer }) => {
            calls.push(`enter ${entered} from ${String(typed.panel.lamp)}`);
            return answer.lampArrived();
          });
          sm.addHandler(lampOn.arrive, ({ lamp: entered }, { answer }) => {
            calls.push(`enter ${entered} from ${String(typed.panel.lamp)}`);
            return answer.noPower();
          });
          sm.addHandler(panelIdle.leave, ({ panel: left }, { answer }) => {
            calls.push(`exit ${left}`);
            return answer.panelLeft();
          });
          sm.addHandler(panelIdle.change, ({ panel: changed }, { answer }) => {
            calls.push(`update ${changed}`);
            return answer.panelChanged();
          });
          sm.addHandler(panelIdle.arrive, ({ panel: entered }, { answer }) => {
            calls.push(`enter ${entered} from ${String(typed.panel)}`);
            return answer.panelArrived();
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const before = target.panel;

      const result = dispatch(target, go());
      await tick();

      expect(String(result)).toBe("Rejected: no power");
      expect(target.panel).toBe(before);
      // The attempt rebuilt the panel around the lamp, which updates it; the failed step changes nothing.
      expect(calls).toEqual([
        "exit lamp.off(watts=1)",
        "update panel.idle(lamp=lamp.on(watts=1))",
        "enter lamp.on(watts=1) from lamp.off(watts=1)",
      ]);
      expect(entries.map((entry) => entry.stateChanges)).toEqual([
        [
          {
            stateName: "panel",
            oldState: "panel.idle(lamp=lamp.off(watts=1))",
            newState: "panel.idle(lamp=lamp.on(watts=1))",
          },
          { stateName: "panel.lamp", oldState: "lamp.off(watts=1)", newState: "lamp.on(watts=1)" },
        ],
      ]);
    });

    /** A rack holding a shelf holding a box: the box and the rack answer `go`, the shelf in between does not. */
    function defineRack() {
      const { box, boxFull } = defineBox();
      const shelf = defineState<{ box?: InstanceOf<typeof box> }>()
        .name("shelf")
        .holds({ box })
        .variant("low", { initial: true })
        .variant("high")
        .build();
      const rack = defineState<{ shelf: InstanceOf<typeof shelf> }>()
        .name("rack")
        .holds({ shelf })
        .signals({ go })
        .variant("idle", { initial: true })
        .variant("busy")
        .variant("jammed")
        .build();
      return { box, boxFull, shelf, rack };
    }

    /** A rack target whose box's entry into full is refused. */
    function makeRack({ box, boxFull, shelf, rack }: ReturnType<typeof defineRack>) {
      const target = { rack: { shelf: shelf.low({ box: box.empty({ n: 0 }) }) } };
      applyFlow(target, [rack], (sm) => {
        sm.addHandler(boxFull.fill, (_args, { answer }) => answer.tooHeavy());
      });
      return target as unknown as { rack: InstanceOf<typeof rack> };
    }

    it("at depth 2, an ancestor's failed that replaces the node in between and keeps the answered node commits with that node's failed inside", () => {
      const made = defineRack();
      const { shelf, rack } = made;
      defineFlow(rack.idle, {
        signals: {
          go: (r) => StateResult.ok(rack.busy(r), rack.jammed({ shelf: shelf.high({ box: r.shelf.box }) })),
        },
      });
      const target = makeRack(made);

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: too heavy");
      expect(String(target.rack)).toBe("rack.jammed(shelf=shelf.high(box=box.broken(n=0)))");
    });

    it("one that removes it is an Error when the reducer returns, and nothing commits", () => {
      const made = defineRack();
      defineFlow(made.rack.idle, {
        signals: {
          go: (r) => StateResult.ok(made.rack.busy(r), made.rack.jammed({ shelf: made.shelf.high({}) })),
        },
      });
      const target = makeRack(made);
      const before = target.rack;

      const refused = dispatch(target, go());

      expect(refused.kind).toBe(ResultKind.Error);
      expect(refused.error?.message).toBe(
        "rack replaced or removed rack.shelf.box, whose own reducer also answered [SF023] Keep the nested state in the parent's answer, or let only one of the two reducers answer.",
      );
      expect(target.rack).toBe(before);
    });
  });

  describe("a failed step that keeps or updates an asynchronous variant needs no transition", () => {
    const go = defineSignal("go");
    const turnOn = defineSignal("turnOn");

    /**
     * What each variant of the lamp declares: an exit and an enter handler, given the instance's string, and an update
     * handler, given the instance itself, so it runs for every new instance even when its props are equal; the enter
     * handler may refuse with noSwitch.
     */
    const lampHandlers = {
      leave: { on: "exit", args: (l: object) => ({ lamp: String(l) }), outcomes: { lampLeft: ok() } },
      change: { on: "update", args: (l: object) => ({ lamp: l }), outcomes: { lampChanged: ok() } },
      arrive: {
        on: "enter",
        args: (l: object) => ({ lamp: String(l) }),
        outcomes: { lampArrived: ok(), noSwitch: rejected("no switch") },
      },
    } as const;

    /** A lamp whose on is asynchronous; its flows are defineLampFlows'. */
    const defineLamp = () =>
      defineState<{ watts: number }>()
        .name("lamp")
        .signals({ go, turnOn })
        .variant("off", { initial: true })
        .variant("on", { async: true })
        .build();
    type Lamp = ReturnType<typeof defineLamp>;

    /** The flows of `lamp`'s variants: each declares lampHandlers beside the rows `rows` gives it. */
    function defineLampFlows(
      lamp: Lamp,
      rows: { off?: RowsBesideHandlers<Lamp["off"]>; on?: RowsBesideHandlers<Lamp["on"]> },
    ) {
      return {
        off: defineFlow(lamp.off, { ...rows.off, handlers: lampHandlers }),
        on: defineFlow(lamp.on, { ...rows.on, handlers: lampHandlers }),
      };
    }
    type LampFlows = ReturnType<typeof defineLampFlows>;

    /** What each variant of a panel that holds the lamp declares, given as lampHandlers are. */
    const panelHandlers = {
      leave: { on: "exit", args: (p: object) => ({ panel: String(p) }), outcomes: { panelLeft: ok() } },
      change: { on: "update", args: (p: object) => ({ panel: p }), outcomes: { panelChanged: ok() } },
      arrive: { on: "enter", args: (p: object) => ({ panel: String(p) }), outcomes: { panelArrived: ok() } },
    } as const;

    /** A panel that holds the lamp, idle and busy; its flows are definePanelFlows'. */
    const definePanel = (lamp: Lamp) =>
      defineState<{ lamp: InstanceOf<Lamp> }>()
        .name("panel")
        .holds({ lamp })
        .signals({ go })
        .variant("idle", { initial: true })
        .variant("busy")
        .build();
    type Panel = ReturnType<typeof definePanel>;

    /** The flows of `panel`'s variants: each declares panelHandlers, and idle takes the rows `idle` gives it. */
    function definePanelFlows(panel: Panel, idle: RowsBesideHandlers<Panel["idle"]>) {
      return {
        idle: defineFlow(panel.idle, { ...idle, handlers: panelHandlers }),
        busy: defineFlow(panel.busy, { handlers: panelHandlers }),
      };
    }
    type PanelFlows = ReturnType<typeof definePanelFlows>;

    /** turnOn: a transition into on; on declares no transition handler, so it has no work and commits on at once. */
    const turnOnReducer = (lamp: Lamp) => (l: { watts: number }) =>
      StateResult.transition(lamp.on(l), lamp.off({ ...l }), lamp.off(l));

    /** Records "<kind> <instance>" for every enter, exit and update handler of the lamp; off's enter refuses. */
    function recordLamp(sm: StateManager, flows: LampFlows, calls: string[]): void {
      for (const flow of [flows.off, flows.on]) {
        sm.addHandler(flow.arrive, ({ lamp: entered }, { answer }) => {
          calls.push(`enter ${entered}`);
          return flow === flows.off ? answer.noSwitch() : answer.lampArrived();
        });
        sm.addHandler(flow.leave, ({ lamp: left }, { answer }) => {
          calls.push(`exit ${left}`);
          return answer.lampLeft();
        });
        sm.addHandler(flow.change, ({ lamp: changed }, { answer }) => {
          calls.push(`update ${String(changed)}`);
          return answer.lampChanged();
        });
      }
    }

    /** Records "<kind> <instance>" for every enter, exit and update handler of the panel. */
    function recordPanel(sm: StateManager, flows: PanelFlows, calls: string[]): void {
      for (const flow of [flows.idle, flows.busy]) {
        sm.addHandler(flow.arrive, ({ panel: entered }, { answer }) => {
          calls.push(`enter ${entered}`);
          return answer.panelArrived();
        });
        sm.addHandler(flow.leave, ({ panel: left }, { answer }) => {
          calls.push(`exit ${left}`);
          return answer.panelLeft();
        });
        sm.addHandler(flow.change, ({ panel: changed }, { answer }) => {
          calls.push(`update ${String(changed)}`);
          return answer.panelChanged();
        });
      }
    }

    it("an ok answer whose failed is the asynchronous instance the refused step exited: no call, so no transition is needed, and the node keeps that instance", () => {
      const lamp = defineLamp();
      const lampFlows = defineLampFlows(lamp, {
        off: { signals: { turnOn: turnOnReducer(lamp) } },
        on: { signals: { go: (l, _signal, ctx) => StateResult.ok(lamp.off(l), lamp(ctx)) } },
      });
      const calls: string[] = [];
      const target = { lamp: { watts: 5 } };
      applyFlow(target, [lamp], (sm) => recordLamp(sm, lampFlows, calls));
      expect(dispatch(target, turnOn()).kind).toBe(ResultKind.OK);
      calls.length = 0;
      const on = target.lamp;

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no switch");
      expect(target.lamp).toBe(on);
      expect(calls).toEqual(["exit lamp.on(watts=5)", "enter lamp.off(watts=5)"]);
    });

    it("a parent's failed that holds the asynchronous child the refused step exited, as the same instance: the parent's failed is an update, and the child gets no call", () => {
      const lamp = defineLamp();
      const lampFlows = defineLampFlows(lamp, { off: { signals: { turnOn: turnOnReducer(lamp) } } });
      const panel = definePanel(lamp);
      // next turns the lamp off; failed is a new panel that holds the lamp the reducer ran on.
      const panelFlows = definePanelFlows(panel, {
        signals: { go: (p) => StateResult.ok(panel.busy({ lamp: lamp.off(p.lamp) }), panel.idle(p)) },
      });
      const calls: string[] = [];
      const target = { panel: { lamp: lamp.off({ watts: 5 }) } };
      applyFlow(target, [panel], (sm) => {
        recordLamp(sm, lampFlows, calls);
        recordPanel(sm, panelFlows, calls);
      });
      expect(dispatch(target, turnOn()).kind).toBe(ResultKind.OK);
      calls.length = 0;
      const typed = target as unknown as { panel: InstanceOf<typeof panel> };
      const on = typed.panel.lamp;

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no switch");
      expect(typed.panel.lamp).toBe(on);
      expect(calls).toEqual([
        "exit lamp.on(watts=5)",
        "exit panel.idle(lamp=lamp.on(watts=5))",
        "enter panel.busy(lamp=lamp.off(watts=5))",
        "enter lamp.off(watts=5)",
        "update panel.idle(lamp=lamp.on(watts=5))",
      ]);
    });

    it("a node without failed that the refused step exited in an asynchronous variant stays as it was with no call, while another answer's failed commits", () => {
      const lamp = defineLamp();
      const lampFlows = defineLampFlows(lamp, {
        off: { signals: { turnOn: turnOnReducer(lamp) } },
        on: { signals: { go: (l) => lamp.off(l) } },
      });
      const gate = defineState<{ n: number }>()
        .name("gate")
        .signals({ go })
        .variant("down", { initial: true })
        .variant("up")
        .variant("stuck")
        .build();
      defineFlow(gate.down, { signals: { go: (g) => StateResult.ok(gate.up(g), gate.stuck(g)) } });
      const calls: string[] = [];
      const target = { lamp: { watts: 5 }, gate: { n: 0 } };
      applyFlow(target, [lamp, gate], (sm) => recordLamp(sm, lampFlows, calls));
      expect(dispatch(target, turnOn()).kind).toBe(ResultKind.OK);
      calls.length = 0;
      const on = target.lamp;

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no switch");
      expect(target.lamp).toBe(on);
      expect(String(target.gate)).toBe("gate.stuck(n=0)");
      expect(calls).toEqual(["exit lamp.on(watts=5)", "enter lamp.off(watts=5)"]);
    });

    it("a refused end step that exited an asynchronous child its failed keeps: the failed end updates the parent and gives the child no call", () => {
      const lamp = defineLamp();
      const lampFlows = defineLampFlows(lamp, { off: { signals: { turnOn: turnOnReducer(lamp) } } });
      const panel = definePanel(lamp);
      // The end turns the lamp off; temp and failed are new panels that hold the lamp the reducer ran on. The end
      // enters no asynchronous variant, so the transition has no work and its end runs inside the send.
      const panelFlows = definePanelFlows(panel, {
        signals: {
          go: (p) => StateResult.transition(panel.busy({ lamp: lamp.off(p.lamp) }), panel.idle(p), panel.idle(p)),
        },
      });
      const calls: string[] = [];
      const target = { panel: { lamp: lamp.off({ watts: 5 }) } };
      applyFlow(target, [panel], (sm) => {
        recordLamp(sm, lampFlows, calls);
        recordPanel(sm, panelFlows, calls);
      });
      expect(dispatch(target, turnOn()).kind).toBe(ResultKind.OK);
      calls.length = 0;
      const typed = target as unknown as { panel: InstanceOf<typeof panel> };
      const on = typed.panel.lamp;

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no switch");
      expect(stateVar(typed.panel)).toBe(panel.idle);
      expect(typed.panel.lamp).toBe(on);
      expect(calls).toEqual([
        // The temp step.
        "update panel.idle(lamp=lamp.on(watts=5))",
        // The end step, refused.
        "exit lamp.on(watts=5)",
        "exit panel.idle(lamp=lamp.on(watts=5))",
        "enter panel.busy(lamp=lamp.off(watts=5))",
        "enter lamp.off(watts=5)",
        // The failed end.
        "update panel.idle(lamp=lamp.on(watts=5))",
      ]);
    });

    it("a new instance of the asynchronous variant as failed is an update, which no transition needs", () => {
      const lamp = defineLamp();
      const lampFlows = defineLampFlows(lamp, {
        off: { signals: { turnOn: turnOnReducer(lamp) } },
        on: { signals: { go: (l) => StateResult.ok(lamp.off(l), lamp.on({ watts: 9 })) } },
      });
      const calls: string[] = [];
      const target = { lamp: { watts: 5 } };
      applyFlow(target, [lamp], (sm) => recordLamp(sm, lampFlows, calls));
      expect(dispatch(target, turnOn()).kind).toBe(ResultKind.OK);
      calls.length = 0;

      const result = dispatch(target, go());

      expect(String(result)).toBe("Rejected: no switch");
      expect(String(target.lamp)).toBe("lamp.on(watts=9)");
      expect(calls).toEqual(["exit lamp.on(watts=5)", "enter lamp.off(watts=5)", "update lamp.on(watts=9)"]);
    });
  });

  describe("the failed step's refusals do not stop its commit", () => {
    it("failed's handlers refuse: failed commits anyway, every phase and the commit handlers run, and the result is an Error", () => {
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } });
      const doorOpen = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("stuck") } } },
      });
      const doorJammed = defineFlow(door.jammed, {
        handlers: {
          arrive: { on: "enter", args: (s) => ({ s }), outcomes: { jamRefuses: rejected("jam refuses") } },
          settle: { on: "commit", args: (s) => ({ s }), outcomes: { settled: ok() } },
        },
      });
      // gate is updated by the refused step and leaves its variant for its failed: a new exit in the failed step.
      const gate = defineState<{ n: number }>()
        .name("gate")
        .signals({ push })
        .variant("down", { initial: true })
        .variant("up")
        .build();
      const { lower } = defineFlow(gate.down, {
        signals: { push: (s) => StateResult.ok(gate.down({ n: s.n + 1 }), gate.up(s)) },
        handlers: {
          lower: { on: "exit", args: (s) => ({ s }), outcomes: { gateRefuses: rejected("gate refuses") } },
        },
      });
      // bell is updated by both steps, to two instances: a new update in the failed step.
      const bell = defineState<{ n: number }>()
        .name("bell")
        .signals({ push })
        .variant("quiet", { initial: true })
        .build();
      const { ring } = defineFlow(bell.quiet, {
        signals: { push: (s) => StateResult.ok(bell.quiet({ n: s.n + 1 }), bell.quiet({ n: 9 })) },
        handlers: { ring: { on: "update", args: (s) => ({ s }), outcomes: { rung: ok() } } },
      });
      const calls: string[] = [];
      const target = { door: { n: 0 }, gate: { n: 0 }, bell: { n: 0 } };
      applyFlow(target, [door, gate, bell], (sm) => {
        sm.addHandler(doorOpen.arrive, (_args, { answer }) => answer.stuck());
        sm.addHandler(lower, ({ s }, { answer }) => {
          calls.push(`exit ${String(s)}`);
          return answer.gateRefuses();
        });
        sm.addHandler(ring, ({ s }, { answer }) => {
          calls.push(`update ${String(s)}`);
          if (String(s) === "bell.quiet(n=9)") {
            throw new Error("bell broke");
          }
          return answer.rung();
        });
        sm.addHandler(doorJammed.arrive, ({ s }, { answer }) => {
          calls.push(`enter ${String(s)}`);
          return answer.jamRefuses();
        });
        sm.addHandler(doorJammed.settle, ({ s }, { answer }) => {
          calls.push(`commit ${String(s)}`);
          return answer.settled();
        });
      });

      const result = dispatch(target, push());

      expect([String(target.door), String(target.gate), String(target.bell)]).toEqual([
        "door.jammed(n=0)",
        "gate.up(n=0)",
        "bell.quiet(n=9)",
      ]);
      expect(calls).toEqual([
        "update bell.quiet(n=1)",
        "exit gate.down(n=0)",
        "update bell.quiet(n=9)",
        "enter door.jammed(n=0)",
        "commit door.jammed(n=0)",
      ]);
      // The failed step's refusals merge to the update's Error, which outranks the refused step's Rejected.
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe("bell broke");
    });

    it("a refusal in the failed step that is only Rejected is an Error with its message", () => {
      const door = defineDoor();
      const flows = defineDoorFlows(door, {
        closed: { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } },
      });
      const target = makeDoor(door, flows, [], {
        "enter door.open(n=0) from door.closed(n=0)": "stuck",
        "enter door.jammed(n=0) from door.closed(n=0)": "jamRefuses",
      });

      const result = dispatch(target, push());

      expect(String(target.door)).toBe("door.jammed(n=0)");
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "jam refuses [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal.",
      );
    });

    it("outcomes fold into the failed: one whose row throws is skipped and its Error joins the result, and the later ones still fold", () => {
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } });
      const doorOpen = defineFlow(door.open, {
        handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("stuck") } } },
      });
      const doorJammed = defineFlow(door.jammed, {
        handlers: {
          first: {
            on: "enter",
            args: () => ({}),
            outcomes: { noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, reason: note })) },
          },
          second: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              broken: ok<{ note: string }>().row(() => {
                throw new Error("reducer broke");
              }),
            },
          },
          last: {
            on: "enter",
            args: () => ({}),
            outcomes: { notedLast: ok<{ note: string }>().row((s, { note }) => ({ ...s, reason: note })) },
          },
          settle: { on: "commit", args: (s) => ({ s }), outcomes: { settled: ok() } },
        },
      });
      const committed: string[] = [];
      const target = { door: { n: 0 } };
      applyFlow(target, [door], (sm) => {
        sm.addHandler(doorOpen.arrive, (_args, { answer }) => answer.stuck());
        sm.addHandler(doorJammed.first, (_args, { answer }) => answer.noted({ note: "first" }));
        sm.addHandler(doorJammed.second, (_args, { answer }) => answer.broken({ note: "broken" }));
        sm.addHandler(doorJammed.last, (_args, { answer }) => answer.notedLast({ note: "last" }));
        sm.addHandler(doorJammed.settle, ({ s }, { answer }) => {
          committed.push(String(s));
          return answer.settled();
        });
      });

      const result = dispatch(target, push());

      expect(String((target as unknown as { door: InstanceOf<typeof door> }).door)).toBe(
        "door.jammed(n=0 reason=last)",
      );
      expect(committed).toEqual(["door.jammed(n=0 reason=last)"]);
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe("reducer broke");
    });
  });

  it("one instance under keys a and b of a map enters twice in one step, and a failed step that holds it under key c enters it there: a call is the instance at its path", () => {
    const add = defineSignal("add");
    const el = defineState<{ n: number }>().name("el").variant("on", { initial: true }).build();
    const { arrive } = defineFlow(el.on, {
      handlers: { arrive: { on: "enter", args: (_s, ctx) => ({ key: ctx.key }), outcomes: { arrived: ok() } } },
    });
    const host = defineState<{ els: Items<typeof el> }>()
      .name("host")
      .holds({ els: el })
      .signals({ add })
      .variant("idle", { initial: true })
      .variant("busy")
      .build();
    const { occupy } = defineFlow(host.busy, {
      handlers: { occupy: { on: "enter", args: () => ({}), outcomes: { busy: rejected("busy") } } },
    });
    const shared = el.on({ n: 1 });
    defineFlow(host.idle, {
      signals: {
        add: (h) =>
          StateResult.ok(
            host.busy({ els: h.els.with("a", shared).with("b", shared) }),
            host.idle({ els: h.els.with("c", shared) }),
          ),
      },
    });
    const entered: unknown[] = [];
    const target = { host: { els: el.items() } };
    applyFlow(target, [host], (sm) => {
      sm.addHandler(arrive, ({ key }, { answer }) => {
        entered.push(key);
        return answer.arrived();
      });
      sm.addHandler(occupy, (_args, { answer }) => answer.busy());
    });

    const result = dispatch(target, add());

    expect(String(result)).toBe("Rejected: busy");
    expect([...(target as unknown as { host: InstanceOf<typeof host> }).host.els.keys()]).toEqual(["c"]);

    // The refused step entered the instance at a and at b, the failed step at c. A failed that held it under a or b
    // too would enter it there again (see failed-shared-instance.spec.ts).
    expect(entered).toEqual(["a", "b", "c"]);
  });

  it("the refusal reaches props only through a failure row; no prop name is reserved", () => {
    const door = defineState<{ failure: string | null }>()
      .name("door")
      .signals({ push })
      .variant("closed", { initial: true })
      .variant("open")
      .variant("jammed")
      .build();
    defineFlow(door.closed, { signals: { push: (s) => StateResult.ok(door.open(s), door.jammed(s)) } });
    const { arrive } = defineFlow(door.open, {
      handlers: { arrive: { on: "enter", args: () => ({}), outcomes: { arrived: ok(), stuck: rejected("stuck") } } },
    });
    defineFlow(door.jammed, { signals: { push: (s) => door.closed(s) } });
    const target = { door: { failure: null } };
    let refuse = true;
    applyFlow(target, [door], (sm) => {
      sm.addHandler(arrive, (_args, { answer }) => (refuse ? answer.stuck() : answer.arrived()));
    });
    const typed = target as unknown as { door: StateInstance<{ failure: string | null }> };

    dispatch(target, push());

    // serializeDebug prints null as N.
    expect(String(typed.door)).toBe("door.jammed(failure=N)");
    // Back to closed by an ordinary signal: nothing refused, and nothing reaches props.
    refuse = false;
    dispatch(target, push());
    expect(String(typed.door)).toBe("door.closed(failure=N)");
  });
});
