import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  ignored,
  ok,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
} from "..";
import { createMockLogger } from "../logger-mock";
import { ResultKind } from "../result";

describe("MockStateFlowLogger", () => {
  const signals = {
    next: defineSignal<{ value: number }>("next"),
    reset: defineSignal("reset"),
  };

  const testState = defineState<{ count: number }>()
    .name("test")
    .signals(signals)
    .variant("initial", { initial: true })
    .variant("active", {
      handlers: {
        checkCount: {
          on: "enter",
          args: (state) => ({ count: state.count }),
          outcomes: { fine: ok(), tooHigh: rejected("count too high") },
        },
        noteUpdate: {
          on: "update",
          args: (state) => ({ count: state.count }),
          outcomes: { nothing: ignored("noting to do") },
        },
      },
    })
    .build();

  defineFlow(testState.initial, {
    signals: {
      next: (state, signal) => testState.active({ count: signal.value }),
      reset: () => ({ count: 0 }),
    },
  });

  defineFlow(testState.active, {
    signals: {
      next: (state, signal) => ({ count: state.count + signal.value }),
      reset: () => testState.initial({ count: 0 }),
    },
  });

  /** Registers active's handlers: checkCount refuses a count above 10, noteUpdate has nothing to do. */
  function register(sm: StateManager): void {
    sm.addHandler(testState.active.handlers.checkCount, ({ count }, { answer }) =>
      count > 10 ? answer.tooHigh() : answer.fine(),
    );
    sm.addHandler(testState.active.handlers.noteUpdate, (_args, { answer }) => answer.nothing());
  }

  let context: { test: { count: number } };
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    context = { test: { count: 0 } };
    logger = createMockLogger();

    applyFlow(context, [testState], register, { logHandlers: [logger.createHandler()] });
  });

  afterEach(() => {
    logger.clear();
  });

  it("a committed dispatch logs OK, its signal, the change of variant and the enter handler's outcome", async () => {
    await dispatch(context, signals.next({ value: 5 })).done();

    logger.should
      .haveResult(ResultKind.OK)
      .haveSignal(signals.next)
      .haveStateChange(testState.initial, testState.active)
      .haveHandler(testState, "enter", "test.active.checkCount", "OK(fine)");
  });

  it("a dispatch a reducer rejects logs its Rejected result and the reducer's message", async () => {
    await dispatch(context, signals.next({ value: 15 })).done();

    logger.should
      .haveResult(ResultKind.Rejected)
      .haveSignal(signals.next, "count too high")
      .haveMessage("count too high");
  });

  it("the log keeps every dispatch: the first one's change of variant and the second one's update handler are both found", async () => {
    await dispatch(context, signals.next({ value: 5 })).done();
    await dispatch(context, signals.next({ value: 3 })).done();

    logger.should
      .haveStateChange(testState.initial, testState.active)
      .haveHandler(testState, "update", "test.active.noteUpdate");
  });

  it("should clear history between tests", async () => {
    await dispatch(context, signals.next({ value: 5 })).done();
    logger.clear();

    // After clearing, no logs should exist
    expect(() => logger.should.haveResult(ResultKind.OK)).toThrow();
  });

  it("haveHandler on an empty log fails with its own message", () => {
    expect(() => logger.should.haveHandler(testState, "enter", "test.active.checkCount")).toThrow(
      'Expected to find enter handler "test.active.checkCount" for "test"',
    );
  });

  describe("the log entry", () => {
    it("an entry names the kind of its message: a signal's step logs signal", async () => {
      const entries: StateFlowLogEntry[] = [];
      const target = { test: { count: 0 } };
      applyFlow(target, [testState], register, { logHandlers: [(entry) => entries.push(entry)] });

      await dispatch(target, signals.next({ value: 1 })).done();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(entries.map((entry) => [entry.signal, entry.messageKind])).toEqual([["next{value=1}", "signal"]]);
    });
  });
});
