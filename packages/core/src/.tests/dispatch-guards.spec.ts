import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  type DispatchFn,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  lock,
  ok,
  ResultKind,
  type StateFlowLogEntry,
  type StateInstance,
  StateResult,
} from "..";

/**
 * What a dispatch may meet: re-entry from inside its own step throws, the lock holder's sends queue behind
 * a pending transition and drain in order after it, a bare dispatch during a transition throws, and the
 * `mute` option.
 */
describe("dispatch guards", () => {
  const toggle = defineSignal("toggle");
  const start = defineSignal("start");
  const bump = defineSignal("bump");
  const restart = defineSignal("restart");
  const quick = defineSignal("quick");
  const breakIt = defineSignal("breakIt");
  const poke = defineSignal("poke");

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A light whose entry into on runs its enter handler entered, and on's refs. */
  const defineEnteredLight = () => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const lightOn = defineFlow(light.on, {
      signals: { toggle: (s) => light.off(s) },
      handlers: { entered: { on: "enter", args: () => ({}), outcomes: { entered: ok() } } },
    });
    return { light, lightOn };
  };

  /** idle declares done through running; done's reducers queue up behind it in the tests. Returns done's refs too. */
  const defineJob = () => {
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ start, bump, restart, quick, breakIt, poke })
      .variant("idle", { initial: true })
      .variant("running")
      .variant("done", { async: true })
      .variant("failed")
      .variant("broken")
      .build();
    defineFlow(job.idle, {
      signals: {
        start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)),
        poke: (s) => ({ n: s.n + 1 }),
      },
    });
    const jobDone = defineFlow(job.done, {
      signals: {
        bump: (s) => ({ n: s.n + 1 }),
        restart: (s) => StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s)),
        // To its own variant with its own instance as temp, done is updated and nothing enters it: the transition has
        // no work, and it ends inside the dispatch that declares it.
        quick: (s, _signal, ctx) => StateResult.transition(job.done({ n: s.n + 5 }), job(ctx), job.failed(s)),
        breakIt: (s) => job.broken(s),
      },
      handlers: { work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } } },
    });
    return { job, jobDone };
  };
  type JobDef = ReturnType<typeof defineJob>;
  type JobTarget = { job: StateInstance<{ n: number }> };

  /** A job target whose transition into done takes 100 ms and returns OK. */
  function makeJob({ job, jobDone }: JobDef, entries: StateFlowLogEntry[] = []): JobTarget {
    const target = { job: { n: 0 } };
    applyFlow(
      target,
      [job],
      (sm) =>
        sm.implement(jobDone.work, async (_args, { answer }) => {
          await sleep(100);
          return answer.worked();
        }),
      { logHandlers: [(entry) => entries.push(entry)] },
    );
    return target as unknown as JobTarget;
  }

  it("a handler's synchronous dispatch to its own target throws; the handler's result in the log entry carries the Error, which refuses the outer dispatch", async () => {
    const { light, lightOn } = defineEnteredLight();
    const entries: StateFlowLogEntry[] = [];
    const target = { light: { n: 0 } };
    applyFlow(
      target,
      [light],
      (sm) =>
        sm.implement(lightOn.entered, (_args, { answer }) => {
          dispatch(target, toggle());
          return answer.entered();
        }),
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    const r = dispatch(target, toggle());

    expect(r.kind).toBe(ResultKind.Error);
    expect(String(r)).toBe(
      "StateFlowError: Cannot dispatch to Object from inside its own dispatch [SF016] Answer an outcome from the handler, or send after the dispatch returns.",
    );
    expect(String(target.light)).toBe("light.off(n=0)");
    await flush();
    expect(entries).toHaveLength(1);
    expect(entries[0].handlerResults).toEqual([
      expect.objectContaining({
        type: "enter",
        handlerName: "light.on.entered",
        result:
          "StateFlowError: Cannot dispatch to Object from inside its own dispatch [SF016] Answer an outcome from the handler, or send after the dispatch returns.",
      }),
    ]);
  });

  it("the lock holder's send from a handler inside the target's own step throws; the handler's result in the log entry carries the Error, which refuses the outer send", async () => {
    const { light, lightOn } = defineEnteredLight();
    const entries: StateFlowLogEntry[] = [];
    const target = { light: { n: 0 } };
    let send: DispatchFn | undefined;
    applyFlow(
      target,
      [light],
      (sm) =>
        sm.implement(lightOn.entered, (_args, { answer }) => {
          send?.(toggle());
          return answer.entered();
        }),
      { logHandlers: [(entry) => entries.push(entry)] },
    );
    send = await lock(target);

    const r = send(toggle());

    expect(r.kind).toBe(ResultKind.Error);
    expect(String(r)).toBe(
      "StateFlowError: Cannot dispatch to Object from inside its own dispatch [SF016] Answer an outcome from the handler, or send after the dispatch returns.",
    );
    expect(String(target.light)).toBe("light.off(n=0)");
    await send[Symbol.asyncDispose]();
    await flush();
    expect(entries).toHaveLength(1);
    expect(entries[0].handlerResults).toEqual([
      expect.objectContaining({
        type: "enter",
        handlerName: "light.on.entered",
        result:
          "StateFlowError: Cannot dispatch to Object from inside its own dispatch [SF016] Answer an outcome from the handler, or send after the dispatch returns.",
      }),
    ]);
  });

  it("a string form that throws while a plain step is logged leaves the dispatch: nothing commits, and the step's entry records the Error", async () => {
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .stringRepr((s) => {
        if (s.n === 13) {
          throw new Error("no string form for 13");
        }
        return `n=${s.n}`;
      })
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const entries: StateFlowLogEntry[] = [];
    const target = { light: { n: 12 } };
    applyFlow(target, [light], () => {}, { logHandlers: [(entry) => entries.push(entry)] });

    expect(() => dispatch(target, toggle())).toThrow("no string form for 13");

    expect(String(target.light)).toBe("light.off(n=12)");
    await flush();
    expect(entries).toHaveLength(1);
    expect(entries[0].finalResult).toBe("Error: no string form for 13");
  });

  it("the holder's send during a pending transition returns a pending result and is reduced after the end, in order", async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = makeJob(defineJob(), entries);
    const holder = await lock(target);
    expect(holder(start()).kind).toBe(ResultKind.InTransition);

    const first = holder(bump());
    const second = holder(bump());

    expect(first.kind).toBe(ResultKind.InTransition);
    expect(second.kind).toBe(ResultKind.InTransition);
    expect(String(target.job)).toBe("job.running(n=0)");
    await vi.advanceTimersByTimeAsync(100);
    expect((await first.done()).kind).toBe(ResultKind.OK);
    expect((await second.done()).kind).toBe(ResultKind.OK);
    expect(String(target.job)).toBe("job.done(n=2)");
    await holder[Symbol.asyncDispose]();
    await flush();
    expect(entries.map((e) => `${e.signal} ${e.finalResult}`)).toEqual([
      "start{} InTransition",
      "start{} OK",
      "bump{} OK",
      "bump{} OK",
    ]);
  });

  it("a bare dispatch during a pending transition throws, naming lock() and abort", () => {
    const target = makeJob(defineJob());
    expect(dispatch(target, start()).kind).toBe(ResultKind.InTransition);

    expect(() => dispatch(target, poke())).toThrow(
      "A transition is pending on Object; use lock() to queue, or { abort: true }",
    );
  });

  it("{ mute: true } writes no entry and { mute: false } writes one", async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = makeJob(defineJob(), entries);

    dispatch(target, poke(), { mute: true });
    await flush();
    expect(entries).toHaveLength(0);

    dispatch(target, poke(), { mute: false });
    await flush();
    expect(entries).toHaveLength(1);

    {
      await using send = await lock(target);
      send(poke(), { mute: true });
    }
    await flush();
    expect(entries).toHaveLength(1);
    expect(String(target.job)).toBe("job.idle(n=3)");
  });

  it('{ mute: "ignored" } writes no entry for an Ignored result and the usual entries for any other', async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = makeJob(defineJob(), entries);
    // A lamp whose rows refuse: toggle by a Rejected, breakIt by a throw.
    const lamp = defineState<{ n: number }>()
      .name("lamp")
      .signals({ toggle, breakIt })
      .variant("off", { initial: true })
      .build();
    defineFlow(lamp.off, {
      signals: {
        toggle: () => StateResult.rejected("stuck"),
        breakIt: () => {
          throw new Error("burnt");
        },
      },
    });
    const stuck = { lamp: { n: 0 } };
    applyFlow(stuck, [lamp], () => {}, { logHandlers: [(entry) => entries.push(entry)] });

    // idle has no row for bump.
    expect(dispatch(target, bump(), { mute: "ignored" }).kind).toBe(ResultKind.Ignored);
    {
      await using send = await lock(target);
      send(bump(), { mute: "ignored" });
    }
    dispatch(target, poke(), { mute: "ignored" });
    dispatch(stuck, toggle(), { mute: "ignored" });
    dispatch(stuck, breakIt(), { mute: "ignored" });
    dispatch(target, start(), { mute: "ignored" });
    await vi.advanceTimersByTimeAsync(100);
    expect(entries.map((e) => `${e.signal} ${e.finalResult}`)).toEqual([
      "poke{} OK",
      "toggle{} Rejected: stuck",
      "breakIt{} Error: burnt",
      "start{} InTransition",
      "start{} OK",
    ]);
  });

  it("disposeFlow from a handler inside the target's own step throws StateFlowError; the handler's result in the log entry carries it, the other handlers of its phase still run, and the dispatch is refused", async () => {
    // A light whose entry into on runs two enter handlers, disposer and then later.
    const light = defineState<{ n: number }>()
      .name("light")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(light.off, { signals: { toggle: (s) => light.on({ n: s.n + 1 }) } });
    const lightOn = defineFlow(light.on, {
      handlers: {
        disposer: { on: "enter", args: () => ({}), outcomes: { disposed: ok() } },
        later: { on: "enter", args: () => ({}), outcomes: { ran: ok() } },
      },
    });
    const entries: StateFlowLogEntry[] = [];
    let laterRan = false;
    const target = { light: { n: 0 } };
    applyFlow(
      target,
      [light],
      (sm) => {
        sm.implement(lightOn.disposer, (_args, { answer }) => {
          disposeFlow(target);
          return answer.disposed();
        });
        sm.implement(lightOn.later, (_args, { answer }) => {
          laterRan = true;
          return answer.ran();
        });
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    const r = dispatch(target, toggle());

    expect(r.kind).toBe(ResultKind.Error);
    expect(String(r)).toBe(
      "StateFlowError: Cannot dispose Object from inside its own dispatch [SF043] Dispose after the dispatch returns.",
    );
    expect(String(target.light)).toBe("light.off(n=0)");
    expect(laterRan).toBe(true);
    await flush();
    expect(entries[0].handlerResults).toEqual([
      expect.objectContaining({
        handlerName: "light.on.disposer",
        result:
          "StateFlowError: Cannot dispose Object from inside its own dispatch [SF043] Dispose after the dispatch returns.",
      }),
      expect.objectContaining({ handlerName: "light.on.later", result: "OK: ran" }),
    ]);
  });

  it("a transition handler's synchronous part that dispatches to or disposes its own target throws; the work settles to that Error, which takes the node to failed", async () => {
    const cases: Array<[(target: object) => void, string]> = [
      [
        (target) => dispatch(target, poke()),
        "Cannot dispatch to Object from inside its own dispatch [SF016] Answer an outcome from the handler, or send after the dispatch returns.",
      ],
      [
        (target) => disposeFlow(target),
        "Cannot dispose Object from inside its own dispatch [SF043] Dispose after the dispatch returns.",
      ],
    ];
    for (const [act, message] of cases) {
      const { job, jobDone } = defineJob();
      const target = { job: { n: 0 } };
      applyFlow(target, [job], (sm) =>
        sm.implement(jobDone.work, (_args, { answer }) => {
          act(target);
          return Promise.resolve(answer.worked());
        }),
      );

      const outcome = await dispatch(target, start()).done();

      expect(String(outcome), message).toBe(`StateFlowError: ${message}`);
      expect(String(target.job), message).toBe("job.failed(n=0)");
    }
  });

  it("the lock holder's send from a transition handler's synchronous part throws, though the transition is pending, and queues nothing", async () => {
    const { job, jobDone } = defineJob();
    const target = { job: { n: 0 } };
    let send: DispatchFn | undefined;
    const thrown: string[] = [];
    applyFlow(target, [job], (sm) =>
      sm.implement(jobDone.work, (_args, { answer }) => {
        try {
          send?.(poke());
        } catch (err) {
          thrown.push(String(err));
          throw err;
        }
        return Promise.resolve(answer.worked());
      }),
    );
    send = await lock(target);

    const outcome = await send(start()).done();

    const message =
      "StateFlowError: Cannot dispatch to Object from inside its own dispatch [SF016] Answer an outcome from the handler, or send after the dispatch returns.";
    expect(thrown).toEqual([message]);
    expect(String(outcome)).toBe(message);
    expect(String(target.job)).toBe("job.failed(n=0)");
    await send[Symbol.asyncDispose]();
  });

  it("a queued send that declares a transition stops the drain: the sends queued after it are reduced after that cycle's end, in order", async () => {
    const entries: StateFlowLogEntry[] = [];
    const target = makeJob(defineJob(), entries);
    const holder = await lock(target);
    expect(holder(start()).kind).toBe(ResultKind.InTransition);
    const restarted = holder(restart());
    const bumped = holder(bump());
    let bumpedSettled = false;
    const bumpedDone = bumped.done().then((r) => {
      bumpedSettled = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(100);

    expect(String(target.job)).toBe("job.running(n=0)");
    expect(bumpedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(String(target.job)).toBe("job.done(n=2)");
    expect((await restarted.done()).kind).toBe(ResultKind.OK);
    expect((await bumpedDone).kind).toBe(ResultKind.OK);
    await holder[Symbol.asyncDispose]();
    await flush();
    expect(entries.map((e) => `${e.signal} ${e.transition ?? "-"} ${e.finalResult}`)).toEqual([
      "start{} temp InTransition",
      "start{} final OK",
      "restart{} temp InTransition",
      "restart{} final OK",
      "bump{} - OK",
    ]);
  });

  it("a queued send whose dispatch throws (a string form that throws while its step is logged) settles with an Error, and the drain goes on", async () => {
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ start, bump, breakIt })
      .variant("idle", { initial: true })
      .variant("running")
      .variant("done", { async: true })
      .variant("failed")
      .variant("broken")
      .stringRepr((s) => {
        if (s.n === 13) {
          throw new Error("no string form for 13");
        }
        return `n=${s.n}`;
      })
      .build();
    defineFlow(job.idle, {
      signals: { start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)) },
    });
    const jobDone = defineFlow(job.done, {
      signals: { bump: (s) => ({ n: s.n + 1 }), breakIt: () => job.broken({ n: 13 }) },
      handlers: { work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } } },
    });
    const target = { job: { n: 0 } };
    applyFlow(target, [job], (sm) =>
      sm.implement(jobDone.work, async (_args, { answer }) => {
        await sleep(100);
        return answer.worked();
      }),
    );
    const holder = await lock(target);
    expect(holder(start()).kind).toBe(ResultKind.InTransition);
    const broken = holder(breakIt());
    const bumped = holder(bump());

    await vi.advanceTimersByTimeAsync(100);

    const b = await broken.done();
    expect(b.kind).toBe(ResultKind.Error);
    expect(b.error?.message).toBe("no string form for 13");
    expect((await bumped.done()).kind).toBe(ResultKind.OK);
    expect(String(target.job)).toBe("job.done(n=1)");
    await holder[Symbol.asyncDispose]();
  });

  it("a queued send whose transition ends synchronously: the sends queued after it are reduced next, and all settle in queue order", async () => {
    const target = makeJob(defineJob());
    const holder = await lock(target);
    expect(holder(start()).kind).toBe(ResultKind.InTransition);
    const quickly = holder(quick());
    const bumped = holder(bump());
    const order: string[] = [];
    const settled = Promise.all([
      quickly.done().then(() => order.push("quick")),
      bumped.done().then(() => order.push("bump")),
    ]);

    await vi.advanceTimersByTimeAsync(100);
    await settled;

    expect(order).toEqual(["quick", "bump"]);
    expect(String(target.job)).toBe("job.done(n=6)");
    await holder[Symbol.asyncDispose]();
  });
});
