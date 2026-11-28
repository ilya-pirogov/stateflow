import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type HandlerRef,
  ignored,
  ok,
  type Result,
  ResultKind,
  rejected,
  replaceHandlers,
  type StateFlowLogEntry,
  type StateInstance,
  type StateManager,
  StateResult,
} from "..";
import { answersOf } from "../outcomes";
import { Verdict } from "../result";

/**
 * A declared enter, exit or update handler's rejected outcome or throw refuses the dispatch: nothing commits, the
 * dispatch's result is the failure (a throw becomes an Error), and the handler's result in the log entry carries it.
 * Handlers run phase by phase, exit, then update, then enter: every handler of the failing phase runs, its failures
 * merge in call order (states in the flow's order, one variant's handlers in the order it declares them), and the
 * later phases, the commit and the commit handlers do not. A commit handler runs after the commit and cannot refuse
 * it. When the reducer declared a failed, the refused step goes to it with the same merged refusal as the result, and
 * the failed step's own handlers cannot refuse it: their failure, a failing exit's included, which the failed step
 * calls again where it leaves the same instance, is an Error of the result (failed.spec.ts has the failed path itself).
 * Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("handler result", () => {
  const toggle = defineSignal("toggle");
  const bump = defineSignal("bump");

  type Target = { light: StateInstance<{ n: number }> };

  // Log entries are delivered after the dispatch returns.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** What every handler of these lights may answer. */
  const outcomes = { done: ok(), refused: rejected("not allowed") };

  /** What an implementation answers, from the factories of its handler's outcomes, by name. */
  type Answer = (answer: Readonly<Record<string, () => object>>) => unknown;

  /**
   * An implementation of any handler that answers by `answer`, untyped as a stand-in is. Cast where addHandler registers
   * it: a function written for every handler does not fit the type addHandler gives one handler's implementation.
   */
  const answering =
    (answer: Answer) =>
    (_args: object, tools: object): unknown =>
      answer((tools as { answer: Readonly<Record<string, () => object>> }).answer);

  /**
   * A light whose one declared handler, `h`, is at the moment `kind`: off's exit, on's enter, or on's update, which
   * runs on every bump since its builder reads n. toggle leaves off and enters on; bump changes on in place. With
   * `failed`, toggle and bump go to broken when a handler refuses; broken declares the enter handler `mend`.
   */
  function defineLight(kind: "exit" | "enter" | "update", failed = false) {
    const h = { on: kind, args: (s: { n: number }) => ({ n: s.n }), outcomes };
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle, bump })
      .variant("off", { initial: true, handlers: kind === "exit" ? { h } : {} })
      .variant("on", { handlers: kind === "exit" ? {} : { h } })
      .variant("broken", { handlers: { mend: { on: "enter", args: () => ({}), outcomes } } })
      .build();
    const next = (s: { n: number }) => light.on({ n: s.n + 1 });
    defineFlow(light.off, {
      signals: { toggle: (s) => (failed ? StateResult.ok(next(s), light.broken(s)) : next(s)) },
    });
    defineFlow(light.on, {
      signals: { bump: (s) => (failed ? StateResult.ok(next(s), light.broken(s)) : next(s)) },
    });
    return light;
  }
  type Light = ReturnType<typeof defineLight>;

  /** A target of `light` whose `h` answers by `answer` and whose mend by `mend`, its entries going to `entries`. */
  function make(
    light: Light,
    answer: Answer,
    entries: StateFlowLogEntry[] = [],
    mend: Answer = (a) => a.done(),
  ): Target {
    // defineLight declares `h` on off for an exit and on on otherwise; the two variants' handlers together hold it.
    const handlers: Readonly<Record<string, HandlerRef>> = { ...light.off.handlers, ...light.on.handlers };
    const target = { light: { n: 0 } };
    applyFlow(
      target,
      [light],
      (sm) => {
        sm.addHandler(handlers.h, answering(answer) as never);
        sm.addHandler(light.broken.handlers.mend, answering(mend) as never);
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );
    return target as unknown as Target;
  }

  // For each moment: the dispatch that runs it, and the state before that dispatch and after its failed step. toggle
  // leaves off and enters on; bump changes on in place, so its target is toggled first.
  const kinds: ["exit" | "enter" | "update", (t: Target) => Result, string][] = [
    ["exit", (t) => dispatch(t, toggle()), "light.off(n=0)"],
    ["enter", (t) => dispatch(t, toggle()), "light.off(n=0)"],
    [
      "update",
      (t) => {
        dispatch(t, toggle());
        return dispatch(t, bump());
      },
      "light.on(n=1)",
    ],
  ];

  // What a failing handler does, the result kind it gives, that result's string form, which the entry's finalResult
  // shares, and the string form of its handler result in the log entry, which names a declared outcome. A Symbol has a
  // string form; the next two thrown values have none.
  const failures: [string, Answer, ResultKind, string, string][] = [
    [
      "answers a rejected outcome",
      (answer) => answer.refused(),
      ResultKind.Rejected,
      "Rejected: not allowed",
      "Rejected(refused): not allowed",
    ],
    [
      "throws an Error",
      () => {
        throw new Error("boom");
      },
      ResultKind.Error,
      "Error: boom",
      "Error: boom",
    ],
    [
      "throws a Symbol",
      () => {
        throw Symbol("boom");
      },
      ResultKind.Error,
      "Error: Symbol(boom)",
      "Error: Symbol(boom)",
    ],
    [
      "throws an object whose toString throws",
      () => {
        throw {
          toString() {
            throw new Error("no string form");
          },
        };
      },
      ResultKind.Error,
      "Error: a thrown value with no string form",
      "Error: a thrown value with no string form",
    ],
    [
      "throws an object with no prototype",
      () => {
        throw Object.create(null);
      },
      ResultKind.Error,
      "Error: a thrown value with no string form",
      "Error: a thrown value with no string form",
    ],
  ];

  it.each(
    kinds.flatMap(([kind, run, before]) =>
      failures.map(
        ([what, answer, resultKind, text, logged]) =>
          [kind, what, run, before, answer, resultKind, text, logged] as const,
      ),
    ),
  )("an %s handler that %s refuses the dispatch: nothing commits, the result is the failure, and its handler result carries it", async (kind, _what, run, before, answer, resultKind, text, logged) => {
    const entries: StateFlowLogEntry[] = [];
    const target = make(defineLight(kind), answer, entries);

    const result = run(target);

    expect(result.kind).toBe(resultKind);
    expect(String(result)).toBe(text);
    expect(String(target.light)).toBe(before);
    await tick();
    const entry = entries[entries.length - 1];
    expect(entry.finalResult).toBe(text);
    expect(entry.finalStates).toEqual({ light: before });
    expect(entry.handlerResults).toEqual([expect.objectContaining({ type: kind, stateName: "light", result: logged })]);
  });

  // As `kinds`, on a light whose reducers declare failed, with the state each refusal ends in. An exit has a case of
  // its own below: the failed step leaves the instance the refused step left, so it calls the exit again.
  const failingKinds: ["enter" | "update", (t: Target) => Result, string][] = [
    ["enter", (t) => dispatch(t, toggle()), "light.broken(n=0)"],
    [
      "update",
      (t) => {
        dispatch(t, toggle());
        return dispatch(t, bump());
      },
      "light.broken(n=1)",
    ],
  ];

  it.each(
    failingKinds.flatMap(([kind, run, end]) =>
      failures.map(([what, answer, resultKind, text]) => [kind, what, run, end, answer, resultKind, text] as const),
    ),
  )("with failed declared, an %s handler that %s takes the state to failed, and the result is the failure", (kind, _what, run, end, answer, resultKind, text) => {
    const target = make(defineLight(kind, true), answer);

    const result = run(target);

    expect(result.kind).toBe(resultKind);
    expect(String(result)).toBe(text);
    expect(String(target.light)).toBe(end);
  });

  // A failing exit, and the result once its second call, in the failed step, failed too: an Error over a Rejected, or
  // two Errors as one.
  const exitFailures: [string, Answer, string][] = [
    [
      "answers a rejected outcome",
      (answer) => answer.refused(),
      "StateFlowError: not allowed [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal.",
    ],
    [
      "throws an Error",
      () => {
        throw new Error("boom");
      },
      "AggregateError: boom; boom",
    ],
  ];

  it.each(
    exitFailures,
  )("with failed declared, an exit handler that %s runs again in the failed step, which leaves the same instance: the state goes to failed, and its second failure joins the result as an Error", (_what, answer, text) => {
    let calls = 0;
    const target = make(defineLight("exit", true), (factories) => {
      calls += 1;
      return answer(factories);
    });

    const result = dispatch(target, toggle());

    expect(calls).toBe(2);
    expect(String(target.light)).toBe("light.broken(n=0)");
    expect(result.kind).toBe(ResultKind.Error);
    expect(String(result)).toBe(text);
  });

  it.each(
    failures,
  )("a failed step's handler that %s does not stop its commit: failed commits, and the result is an Error", (_what, answer, _kind, text) => {
    const target = make(defineLight("enter", true), (factories) => factories.refused(), [], answer);

    const result = dispatch(target, toggle());

    expect(String(target.light)).toBe("light.broken(n=0)");
    // The failed step's failure outranks the step's Rejected: an Error stays itself, a Rejected becomes an Error.
    expect(result.kind).toBe(ResultKind.Error);
    expect(String(result)).toBe(
      text === "Rejected: not allowed"
        ? "StateFlowError: not allowed [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal."
        : text,
    );
  });

  /** A fan: toggle switches it on; off's exit handler is `leave`. */
  function defineFan() {
    const fan = defineState<{ n: number }>()
      .name("fan")
      .signals({ toggle })
      .variant("off", {
        initial: true,
        handlers: {
          leave: { on: "exit", args: () => ({}), outcomes: { left: ok(), refuses: rejected("fan refuses") } },
        },
      })
      .variant("on")
      .build();
    defineFlow(fan.off, { signals: { toggle: (s) => fan.on(s) } });
    return fan;
  }

  /**
   * A light whose off declares the exit handlers `first` and `second`, in that order; toggle switches it on. A variant
   * may not declare one outcome name twice, so first and second name their outcomes apart.
   */
  function defineTwoExits() {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", {
        initial: true,
        handlers: {
          first: {
            on: "exit",
            args: () => ({}),
            outcomes: {
              passed: ok(),
              skipped: ignored("skip"),
              notNow: rejected("not now"),
              lightRefuses: rejected("light refuses"),
            },
          },
          second: {
            on: "exit",
            args: () => ({}),
            outcomes: { fine: ok(), secondRefuses: rejected("second"), refusedToo: rejected("not now") },
          },
        },
      })
      .variant("on", {
        handlers: {
          light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } },
          announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } },
        },
      })
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    return light;
  }
  type TwoExits = ReturnType<typeof defineTwoExits>;

  /** Registers `first` and `second` of `light` answering by `first` and `second`, and its enter and commit handlers
   * answering ok. */
  function registerExits(sm: StateManager, light: TwoExits, first: Answer, second: Answer) {
    sm.addHandler(light.off.handlers.first, answering(first) as never);
    sm.addHandler(light.off.handlers.second, answering(second) as never);
    sm.addHandler(light.on.handlers.light, (_args, { answer }) => answer.lit());
    sm.addHandler(light.on.handlers.announce, (_args, { answer }) => answer.announced());
  }

  it("every handler of the failing phase runs, of every state, and of two rejected outcomes the first is the result; the later phases, the commit and the commit handlers do not", () => {
    const light = defineTwoExits();
    const fan = defineFan();
    const ran: string[] = [];
    const target = { light: { n: 0 }, fan: { n: 0 } };
    applyFlow(target, [light, fan], (sm) => {
      sm.addHandler(light.off.handlers.first, (_args, { answer }) => {
        ran.push("light exit 1");
        return answer.notNow();
      });
      sm.addHandler(light.off.handlers.second, (_args, { answer }) => {
        ran.push("light exit 2");
        return answer.secondRefuses();
      });
      sm.addHandler(fan.off.handlers.leave, (_args, { answer }) => {
        ran.push("fan exit");
        return answer.left();
      });
      sm.addHandler(light.on.handlers.light, (_args, { answer }) => {
        ran.push("light enter");
        return answer.lit();
      });
      sm.addHandler(light.on.handlers.announce, (_args, { answer }) => {
        ran.push("light commit");
        return answer.announced();
      });
    });

    const result = dispatch(target, toggle());

    expect(String(result)).toBe("Rejected: not now");
    expect(ran).toEqual(["light exit 1", "light exit 2", "fan exit"]);
    expect([String(target.light), String(target.fan)]).toEqual(["light.off(n=0)", "fan.off(n=0)"]);
  });

  it("a phase's refusals merge in call order: an Error wins over a rejected outcome, the first rejected outcome over a later one, and states go in the flow's order whatever the registration order", () => {
    const throws = (message: string) => () => {
      throw new Error(message);
    };
    // Two rejected outcomes of one variant are the test above.
    const cases: Array<[string, Answer, Answer, string]> = [
      ["Rejected, Error", (answer) => answer.notNow(), throws("boom"), "Error: boom"],
      ["Error, Rejected", throws("boom"), (answer) => answer.secondRefuses(), "Error: boom"],
      ["Ignored, Rejected", (answer) => answer.skipped(), (answer) => answer.secondRefuses(), "Rejected: second"],
    ];
    for (const [label, first, second, text] of cases) {
      const light = defineTwoExits();
      const target = { light: { n: 0 } };
      applyFlow(target, [light], (sm) => registerExits(sm, light, first, second));

      const result = dispatch(target, toggle());

      expect(String(result), label).toBe(text);
      expect(String(target.light), label).toBe("light.off(n=0)");
    }

    const light = defineTwoExits();
    const fan = defineFan();
    const target = { light: { n: 0 }, fan: { n: 0 } };
    applyFlow(target, [light, fan], (sm) => {
      // fan's handler is registered first, but light comes first in the flow, so its exit is called first.
      sm.addHandler(fan.off.handlers.leave, (_args, { answer }) => answer.refuses());
      registerExits(
        sm,
        light,
        (answer) => answer.lightRefuses(),
        (answer) => answer.fine(),
      );
    });

    expect(String(dispatch(target, toggle()))).toBe("Rejected: light refuses");
  });

  it("the refusal names the handler that refused and the state change it refused", () => {
    const light = defineTwoExits();
    const target = { light: { n: 0 } };
    // second runs after the refusal and succeeds; its name must not replace the refusing handler's.
    applyFlow(target, [light], (sm) =>
      registerExits(
        sm,
        light,
        (answer) => answer.notNow(),
        (answer) => answer.fine(),
      ),
    );

    const result = dispatch(target, toggle());

    expect(() => result.expect(ResultKind.OK)).toThrow(
      "[SF] Signal 'toggle{}' in handler 'light.off.first()' was rejected while trying to exit light: Message: not now",
    );
  });

  it("of two refusals with one reason, the result names the first handler, and each answer, frozen, records its own handler and outcome", () => {
    const light = defineTwoExits();
    const answered: object[] = [];
    const target = { light: { n: 0 } };
    applyFlow(target, [light], (sm) =>
      registerExits(
        sm,
        light,
        (answer) => {
          const outcome = answer.notNow();
          answered.push(outcome);
          return outcome;
        },
        (answer) => {
          const outcome = answer.refusedToo();
          answered.push(outcome);
          return outcome;
        },
      ),
    );

    const result = dispatch(target, toggle());

    expect(() => result.expect(ResultKind.OK)).toThrow(
      "[SF] Signal 'toggle{}' in handler 'light.off.first()' was rejected while trying to exit light: Message: not now",
    );
    expect(answered.map((outcome) => Object.isFrozen(outcome))).toEqual([true, true]);
    expect(answered).toEqual([
      expect.objectContaining({ handler: "light.off.first", name: "notNow", kind: "rejected", reason: "not now" }),
      expect.objectContaining({ handler: "light.off.second", name: "refusedToo", kind: "rejected", reason: "not now" }),
    ]);
  });

  it("a handler's ignored outcome does not refuse: the state commits and the result is OK", () => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on", {
        handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ignored("already lit") } } },
      })
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const target = { light: { n: 0 } };
    applyFlow(target, [light], (sm) => sm.addHandler(light.on.handlers.light, (_args, { answer }) => answer.lit()));

    expect(dispatch(target, toggle()).kind).toBe(ResultKind.OK);
    expect(String(target.light)).toBe("light.on(n=1)");
  });

  it.each(
    failures.filter(([what]) => what.startsWith("throws")),
  )("a commit handler that %s cannot refuse: its handler result carries the Error, the commit stands and the result is OK", async (_what, answer, _kind, text) => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on", { handlers: { announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } } } })
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const entries: StateFlowLogEntry[] = [];
    const target = { light: { n: 0 } };
    applyFlow(target, [light], (sm) => sm.addHandler(light.on.handlers.announce, answering(answer) as never), {
      logHandlers: [(entry) => entries.push(entry)],
    });

    expect(dispatch(target, toggle()).kind).toBe(ResultKind.OK);

    expect(String(target.light)).toBe("light.on(n=1)");
    await tick();
    expect(entries[0].handlerResults).toEqual([
      expect.objectContaining({ type: "commit", stateName: "light", result: text }),
    ]);
  });

  /**
   * Returns a declared implementation cannot give, since its type answers through its outcomes' factories and refuses a
   * promise from an exit, update or enter handler. A stand-in is untyped, so the engine checks what it returns: a
   * promise from those moments (SF050) or a value that no answer factory of the handler made (SF053) is an Error, as a
   * throw is.
   */
  describe("returns of a stand-in", () => {
    /** What stands in for a declared handler: untyped, as replaceHandlers takes it. */
    type StandIn = (args: object, tools: object) => unknown;

    /** A target of `light` whose `h` is `h` and whose mend is `mend`, its entries going to `entries`. The stand-ins stay
     * in force for the target's life, which is its case's. */
    function makeStandIns(light: Light, h: StandIn, mend: StandIn, entries: StateFlowLogEntry[] = []): Target {
      const target = { light: { n: 0 } };
      applyFlow(target, [light], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
      replaceHandlers(target, (handler) => (handler === light.broken.handlers.mend ? mend : h));
      return target as unknown as Target;
    }

    // defineLight declares `h` on off for an exit and on on otherwise.
    const idOf = (kind: "exit" | "enter" | "update"): string => (kind === "exit" ? "light.off.h" : "light.on.h");

    // What a stand-in returns, and the string form of the Error it gives for the handler `id`.
    const returns: [string, StandIn, (id: string) => string][] = [
      [
        "returns a promise",
        answering(async (answer) => answer.done()),
        (id) =>
          `StateFlowError: Handler '${id}' returned a promise; enter, exit, update and call handlers are synchronous [SF050] Answer synchronously; put the waiting in a transition or background handler.`,
      ],
      [
        "returns nothing",
        () => undefined,
        (id) =>
          `StateFlowError: Handler '${id}' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>().`,
      ],
      [
        "returns a reducer's StateResult",
        () => StateResult.rejected("refused"),
        (id) =>
          `StateFlowError: Handler '${id}' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>().`,
      ],
      [
        "returns another handler's outcome",
        () => answersOf("lamp.on.h", outcomes).done(),
        (id) =>
          `StateFlowError: Handler '${id}' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>().`,
      ],
      [
        "returns a merge",
        () => Verdict.ok().merge(Verdict.ok()),
        (id) =>
          `StateFlowError: Handler '${id}' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>().`,
      ],
    ];

    it.each(
      kinds.flatMap(([kind, run, before]) =>
        returns.map(([what, standIn, text]) => [kind, what, run, before, standIn, text(idOf(kind))] as const),
      ),
    )("an %s stand-in that %s refuses the dispatch: nothing commits, the result is the failure, and its handler result carries it", async (kind, _what, run, before, standIn, text) => {
      const entries: StateFlowLogEntry[] = [];
      const target = makeStandIns(
        defineLight(kind),
        standIn,
        answering((a) => a.done()),
        entries,
      );

      const result = run(target);

      expect(result.kind).toBe(ResultKind.Error);
      expect(String(result)).toBe(text);
      expect(String(target.light)).toBe(before);
      await tick();
      const entry = entries[entries.length - 1];
      expect(entry.finalResult).toBe(text);
      expect(entry.finalStates).toEqual({ light: before });
      expect(entry.handlerResults).toEqual([expect.objectContaining({ type: kind, stateName: "light", result: text })]);
    });

    it.each(
      failingKinds.flatMap(([kind, run, end]) =>
        returns.map(([what, standIn, text]) => [kind, what, run, end, standIn, text(idOf(kind))] as const),
      ),
    )("with failed declared, an %s stand-in that %s takes the state to failed, and the result is the failure", (kind, _what, run, end, standIn, text) => {
      const target = makeStandIns(
        defineLight(kind, true),
        standIn,
        answering((a) => a.done()),
      );

      const result = run(target);

      expect(result.kind).toBe(ResultKind.Error);
      expect(String(result)).toBe(text);
      expect(String(target.light)).toBe(end);
    });

    it.each(
      returns,
    )("a failed step's stand-in that %s does not stop its commit: failed commits, and the result is an Error", (_what, standIn, text) => {
      const target = makeStandIns(
        defineLight("enter", true),
        answering((a) => a.refused()),
        standIn,
      );

      const result = dispatch(target, toggle());

      expect(String(target.light)).toBe("light.broken(n=0)");
      // The failed step's failure outranks the step's Rejected: an Error stays itself, a Rejected becomes an Error.
      expect(result.kind).toBe(ResultKind.Error);
      expect(String(result)).toBe(text("light.broken.mend"));
    });

    it("a commit handler's stand-in that returns a value no answer factory made cannot refuse: its handler result carries the Error (SF053), the commit stands and the result is OK", async () => {
      const light = defineState<{ n: number }>()
        .name("light")
        .signals({ toggle })
        .variant("off", { initial: true })
        .variant("on", { handlers: { announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } } } })
        .build();
      defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
      const entries: StateFlowLogEntry[] = [];
      const target = { light: { n: 0 } };
      applyFlow(target, [light], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
      using _standIns = replaceHandlers(target, () => () => Verdict.ok());

      expect(dispatch(target, toggle()).kind).toBe(ResultKind.OK);

      expect(String(target.light)).toBe("light.on(n=1)");
      await tick();
      expect(entries[0].handlerResults).toEqual([
        expect.objectContaining({
          type: "commit",
          stateName: "light",
          result:
            "StateFlowError: Handler 'light.on.announce' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>().",
        }),
      ]);
    });
  });
});
