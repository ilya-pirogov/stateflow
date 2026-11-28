import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowConfig,
  ok,
  type StateManager,
} from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { dryRun, startCoverage } from "..";

/**
 * The tools on a flow that declares its handlers: dryRun lists the declared handlers a step calls, and coverage counts
 * a refusal of each declared handler that runs inside a step.
 */
describe("tools on a flow that declares its handlers", () => {
  const start = defineSignal("start");
  /** A ticker: start enters on, which declares the enter handler show and the background handler watch. */
  const ticker = defineState<{ n: number }>()
    .name("ticker")
    .signals({ start })
    .variant("off", { initial: true })
    .variant("on", {
      handlers: {
        show: { on: "enter", args: () => ({}), outcomes: { shown: ok() } },
        watch: { on: "background", args: () => ({}), outcomes: { seen: ok() } },
      },
    })
    .build();
  defineFlow(ticker.off, { signals: { start: (t) => ticker.on(t) } });
  defineFlow(ticker.on, {});

  const setup = (sm: StateManager) => {
    sm.addHandler(ticker.on.handlers.show, (_args, { answer }) => answer.shown());
    sm.addHandler(ticker.on.handlers.watch, () => new Promise<never>(() => {}));
  };
  const build = (flow: FlowConfig) => {
    const target = { ticker: { n: 0 } };
    applyFlow(target, [ticker], setup, { ...flow, logHandlers: [() => {}] });
    return target;
  };

  it("dryRun answers for a flow that declares a background handler, and lists the declared handlers its step calls", async () => {
    const answer = await dryRun(build({}), start(), build);

    expect(answer).toMatchObject({
      result: { kind: "OK" },
      changes: [{ node: "ticker" }],
      handlers: [
        { variant: "ticker.on", kind: "enter", name: "show" },
        { variant: "ticker.on", kind: "background", name: "watch" },
      ],
    });
  });

  it("coverage adds a refusal item for a declared handler that runs inside a step, none for a background one", () => {
    using coverage = startCoverage([ticker]);
    dispatch(build({}), start());

    expect(coverage.report().missing.filter((item) => item.startsWith("refusal"))).toEqual(["refusal ticker.on enter"]);
  });
});
