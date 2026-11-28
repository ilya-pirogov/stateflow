import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  noOutcome,
  ok,
  passedByCaller,
  ResultKind,
  rejected,
  replaceHandlers,
  type StateFlowLogEntry,
  StateResult,
  stateVar,
} from "..";

/**
 * Stand-ins (see replaceHandlers): each is told the handler it stands in for, the moment the handler is declared at
 * and the path of the node it runs on; and one that answers noOutcome lets its handler do nothing, at every moment:
 * the step goes on, nothing folds, and the send's result records no outcome of the handler.
 */
describe("stand-ins", () => {
  const switchOn = defineSignal("switchOn");
  const ping = defineSignal("ping");
  const boot = defineSignal("boot");
  const device = defineState<{ level: number }>()
    .name("device")
    .signals({ switchOn, ping, boot })
    .variant("off", {
      initial: true,
      handlers: { release: { on: "exit", args: () => ({}), outcomes: { released: ok(), stuck: rejected() } } },
    })
    .variant("on", {
      handlers: {
        power: { on: "enter", args: () => ({}), outcomes: { powered: ok<{ level: number }>() } },
        announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } },
        beep: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { beeped: ok(), refused: rejected() } },
        watch: { on: "background", args: () => ({}), outcomes: { seen: ok<{ level: number }>() } },
      },
    })
    .variant("booting", { transitional: true })
    .variant("ready", {
      async: true,
      handlers: { load: { on: "transition", args: () => ({}), outcomes: { loaded: ok<{ level: number }>() } } },
    })
    .build();
  defineFlow(device.off, {
    signals: {
      switchOn: (d) => device.on(d),
      boot: (d) => StateResult.transition(device.ready(d), device.booting(d), device.off(d)),
    },
  });
  defineFlow(device.on, {
    signals: { ping: () => StateResult.call(device.on.handlers.beep, { id: "a" }) },
    outcomes: { powered: (_d, { level }) => ({ level }), seen: (_d, { level }) => ({ level }) },
  });
  defineFlow(device.ready, { outcomes: { loaded: (_d, { level }) => ({ level }) } });
  const { release } = device.off.handlers;
  const { power, beep, watch } = device.on.handlers;

  /** A device at level 0 whose handlers all answer noOutcome, a transition handler by a promise; its log entries go
   * to `entries`. */
  function doingNothing(entries: StateFlowLogEntry[] = []) {
    const target = { device: device.off({ level: 0 }) };
    applyFlow(target, [device], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
    replaceHandlers(
      target,
      (_handler, { on }) =>
        () =>
          on === "transition" ? Promise.resolve(noOutcome) : noOutcome,
    );
    return target;
  }

  it("is told the handler, the moment it is declared at and the path of the node it runs on", () => {
    const target = { device: device.off({ level: 0 }) };
    applyFlow(target, [device], () => {}, { logHandlers: [() => {}] });
    const told: string[] = [];
    using _standIns = replaceHandlers(target, (handler, { on, path }) => () => {
      told.push(`${handler.id} ${on} ${path}`);
      return noOutcome;
    });

    dispatch(target, switchOn());

    expect(told).toEqual([
      "device.off.release exit device",
      "device.on.power enter device",
      "device.on.announce commit device",
      "device.on.watch background device",
    ]);
  });

  it("an enter handler that answers noOutcome folds nothing, and the step commits with no outcome of it", async () => {
    const target = doingNothing();

    const result = await dispatch(target, switchOn()).done();

    expect([String(stateVar(target.device)), target.device.level]).toEqual(["device.on", 0]);
    expect(result.kind).toBe(ResultKind.OK);
    expect(result.outcomesOf(power)).toEqual([]);
  });

  it("an exit handler that answers noOutcome refuses nothing, and the step commits with no outcome of it", async () => {
    const target = doingNothing();

    const result = await dispatch(target, switchOn()).done();

    expect(String(stateVar(target.device))).toBe("device.on");
    expect(result.kind).toBe(ResultKind.OK);
    expect(result.outcomesOf(release)).toEqual([]);
  });

  it("a call that answers noOutcome leaves the node as it is, with no outcome of it", async () => {
    const target = doingNothing();
    await dispatch(target, switchOn()).done();

    const result = dispatch(target, ping());

    expect(String(stateVar(target.device))).toBe("device.on");
    expect(result.kind).toBe(ResultKind.OK);
    expect(result.outcomesOf(beep)).toEqual([]);
  });

  it("a commit handler that answers noOutcome is logged OK", async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = doingNothing(entries);

    const result = await dispatch(target, switchOn()).done();
    await new Promise((resolve) => setTimeout(resolve, 0)); // log entries are delivered after the dispatch returns

    expect(String(stateVar(target.device))).toBe("device.on");
    expect(result.kind).toBe(ResultKind.OK);
    expect(entries[0]?.handlerResults).toContainEqual({
      type: "commit",
      handlerName: "device.on.announce",
      stateName: "device",
      result: "OK",
    });
  });

  it("a transition handler that answers noOutcome is a work that went OK: the transition ends at its next, folding nothing", async () => {
    const target = doingNothing();

    const result = await dispatch(target, boot()).done();

    expect([String(stateVar(target.device)), target.device.level]).toEqual(["device.ready", 0]);
    expect(result.kind).toBe(ResultKind.OK);
    expect(result.outcomesOf(device.ready.handlers.load)).toEqual([]);
  });

  it("a background handler that answers noOutcome ends with no step, and done() resolves with no outcome of it", async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = doingNothing(entries);

    const result = await dispatch(target, switchOn()).done();
    await new Promise((resolve) => setTimeout(resolve, 0)); // log entries are delivered after the dispatch returns

    expect([String(stateVar(target.device)), target.device.level]).toEqual(["device.on", 0]);
    expect(result.kind).toBe(ResultKind.OK);
    expect(result.outcomesOf(watch)).toEqual([]);
    // an answer would be a step of its own, logged as a second entry
    expect(entries.map(({ signal }) => signal)).toEqual(["switchOn{}"]);
  });
});
