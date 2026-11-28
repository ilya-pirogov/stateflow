import { describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type HandlerRef,
  type InstanceOf,
  ignored,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
} from "..";

/**
 * Commit delegates (`outcome.onCommit`): functions an implementation attaches to the outcome it answers, of any kind,
 * which run right after its step commits, before the commit handlers, in the order of the handler calls that answered
 * them; a step that does not commit drops them. A transition handler's run when the transition's end step commits,
 * before the end step's own. Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("commit delegates", () => {
  const toggle = defineSignal("toggle");
  const start = defineSignal("start");

  // Log entries are delivered after the dispatch returns.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /**
   * A setup that runs `setup`, then `defaults`, through a copy of `sm` (a plain object of functions) whose addHandler
   * registers a handler only the first time it is given one, so each default stands in for a handler `setup` left
   * unregistered. The target's first send needs every declared handler, and a second addHandler of one handler throws.
   */
  function withDefaults(
    setup: (sm: StateManager) => void,
    defaults: (sm: StateManager) => void,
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
      defaults(once);
    };
  }

  /**
   * A lamp: toggle switches off to on, with broken as the failed of that switch, and on to off. off declares the
   * enter handler settle, the exit handler release and the commit handler announce; on the enter handlers light, whose
   * lit sets the level, and check, the exit handler leave and the commit handler announce; broken the enter handlers
   * mend and inspect.
   */
  function defineLamp() {
    const announce = { on: "commit", args: () => ({}), outcomes: { announced: ok() } } as const;
    const lamp = defineState<{ level: number }>()
      .name("lamp")
      .signals({ toggle })
      .variant("off", {
        initial: true,
        handlers: {
          settle: { on: "enter", args: () => ({}), outcomes: { settled: ok() } },
          release: { on: "exit", args: () => ({}), outcomes: { released: ok() } },
          announce,
        },
      })
      .variant("on", {
        handlers: {
          light: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              lit: ok<{ level: number }>(),
              plain: ok(),
              litAlready: ignored("lit already"),
              noBulb: rejected("no bulb"),
            },
          },
          check: { on: "enter", args: () => ({}), outcomes: { fine: ok(), blown: rejected("no bulb") } },
          leave: { on: "exit", args: () => ({}), outcomes: { left: ok() } },
          announce,
        },
      })
      .variant("broken", {
        handlers: {
          mend: { on: "enter", args: () => ({}), outcomes: { mended: ok(), stillBroken: rejected("still broken") } },
          inspect: { on: "enter", args: () => ({}), outcomes: { inspected: ok(), noFuse: rejected("no fuse") } },
        },
      })
      .build();

    defineFlow(lamp.off, { signals: { toggle: (s) => StateResult.ok(lamp.on({ level: 10 }), lamp.broken(s)) } });
    defineFlow(lamp.on, {
      signals: { toggle: () => lamp.off({ level: 0 }) },
      outcomes: { lit: (s, { level }) => ({ ...s, level }) },
    });

    return lamp;
  }
  type Lamp = ReturnType<typeof defineLamp>;
  type LampTarget = { lamp: InstanceOf<Lamp> };

  /** Every handler of `lamp` answering an outcome that changes nothing and carries no delegate. */
  function lampDefaults(lamp: Lamp) {
    return (sm: StateManager): void => {
      sm.addHandler(lamp.off.handlers.settle, (_args, { answer }) => answer.settled());
      sm.addHandler(lamp.off.handlers.release, (_args, { answer }) => answer.released());
      sm.addHandler(lamp.off.handlers.announce, (_args, { answer }) => answer.announced());
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.plain());
      sm.addHandler(lamp.on.handlers.check, (_args, { answer }) => answer.fine());
      sm.addHandler(lamp.on.handlers.leave, (_args, { answer }) => answer.left());
      sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => answer.announced());
      sm.addHandler(lamp.broken.handlers.mend, (_args, { answer }) => answer.mended());
      sm.addHandler(lamp.broken.handlers.inspect, (_args, { answer }) => answer.inspected());
    };
  }

  /** A target of the lamp's flow, with the handlers `init` registers and the others' defaults, its entries going to
   * `entries`. */
  function makeLamp(
    lamp: Lamp,
    init: (sm: StateManager, target: LampTarget) => void,
    entries: StateFlowLogEntry[] = [],
  ): LampTarget {
    const target = { lamp: { level: 0 } } as unknown as LampTarget;
    applyFlow(
      target,
      [lamp],
      withDefaults((sm) => init(sm, target), lampDefaults(lamp)),
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    return target;
  }

  it("an enter handler's delegate runs inside the dispatch, after the commit and before the commit handlers", () => {
    const lamp = defineLamp();

    const seen: string[] = [];
    const target = makeLamp(lamp, (sm, t) => {
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
        seen.push(`enter sees ${String(t.lamp)}`);
        return answer.plain().onCommit(() => seen.push(`delegate sees ${String(t.lamp)}`));
      });
      sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => {
        seen.push("commit handler");
        return answer.announced();
      });
    });

    const result = dispatch(target, toggle());

    expect(result.kind).toBe(ResultKind.OK);
    expect(seen).toEqual(["enter sees lamp.off(level=0)", "delegate sees lamp.on(level=10)", "commit handler"]);
  });

  it("a step that a later handler refuses drops its delegates unrun; the failed step calls the exit again, and that call's delegate runs at the failed commit, before the failed step's enter's", () => {
    const lamp = defineLamp();

    const ran: string[] = [];
    let exits = 0;
    const target = makeLamp(lamp, (sm, t) => {
      sm.addHandler(lamp.off.handlers.release, (_args, { answer }) => {
        const call = ++exits;
        return answer.released().onCommit(() => ran.push(`off's exit call ${call}`));
      });
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) =>
        answer.plain().onCommit(() => ran.push("on's delegate")),
      );
      sm.addHandler(lamp.on.handlers.check, (_args, { answer }) => answer.blown());
      sm.addHandler(lamp.broken.handlers.mend, (_args, { answer }) =>
        answer.mended().onCommit(() => ran.push(`broken's sees ${String(t.lamp)}`)),
      );
    });

    const result = dispatch(target, toggle());

    expect(result.message).toBe("no bulb");
    expect(String(target.lamp)).toBe("lamp.broken(level=0)");
    expect(exits).toBe(2);
    expect(ran).toEqual(["off's exit call 2", "broken's sees lamp.broken(level=0)"]);
  });

  it("an exit handler's delegate runs after the commit", () => {
    const lamp = defineLamp();

    const seen: string[] = [];
    const target = makeLamp(lamp, (sm, t) => {
      sm.addHandler(lamp.on.handlers.leave, (_args, { answer }) =>
        answer.left().onCommit(() => seen.push(`delegate sees ${String(t.lamp)}`)),
      );
    });
    dispatch(target, toggle());

    dispatch(target, toggle());

    expect(seen).toEqual(["delegate sees lamp.off(level=0)"]);
  });

  it("the delegate of an outcome with data runs after the commit, which holds the outcome folded in", () => {
    const lamp = defineLamp();

    const seen: string[] = [];
    const target = makeLamp(lamp, (sm, t) => {
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) =>
        answer.lit({ level: 70 }).onCommit(() => seen.push(`delegate sees ${String(t.lamp)}`)),
      );
    });

    const result = dispatch(target, toggle());

    expect(result.kind).toBe(ResultKind.OK);
    expect(seen).toEqual(["delegate sees lamp.on(level=70)"]);
  });

  it("the delegates run in the order of the calls, exits, then updates, then enters, and an outcome's own in the order onCommit added them", () => {
    const lamp = defineLamp();
    const meter = defineState<{ n: number }>()
      .name("meter")
      .signals({ toggle })
      .variant("counting", {
        initial: true,
        handlers: { count: { on: "update", args: (m) => ({ n: m.n }), outcomes: { counted: ok() } } },
      })
      .build();
    defineFlow(meter.counting, { signals: { toggle: (s) => ({ n: s.n + 1 }) } });

    const order: string[] = [];
    const target = { lamp: { level: 0 }, meter: { n: 0 } };
    applyFlow(
      target,
      [lamp, meter],
      withDefaults((sm) => {
        sm.addHandler(lamp.on.handlers.leave, (_args, { answer }) =>
          answer.left().onCommit(
            () => order.push("exit 1"),
            () => order.push("exit 2"),
          ),
        );
        sm.addHandler(meter.counting.handlers.count, (_args, { answer }) =>
          answer.counted().onCommit(() => order.push("update")),
        );
        sm.addHandler(lamp.off.handlers.settle, (_args, { answer }) =>
          answer
            .settled()
            .onCommit(() => order.push("enter 1"))
            .onCommit(() => order.push("enter 2")),
        );
        sm.addHandler(lamp.off.handlers.announce, (_args, { answer }) => {
          order.push("commit handler");
          return answer.announced();
        });
      }, lampDefaults(lamp)),
      { logHandlers: [() => {}] },
    );
    dispatch(target, toggle());
    order.length = 0;

    dispatch(target, toggle());

    expect(order).toEqual(["exit 1", "exit 2", "update", "enter 1", "enter 2", "commit handler"]);
  });

  it("a throw is logged as a commit result named by the handler that answered the delegate, the next delegate still runs, and the dispatch stays OK", async () => {
    const lamp = defineLamp();

    const ran: string[] = [];
    const entries: StateFlowLogEntry[] = [];
    const target = makeLamp(
      lamp,
      (sm) => {
        sm.addHandler(lamp.on.handlers.light, (_args, { answer }) =>
          answer.plain().onCommit(
            () => {
              throw new Error("boom");
            },
            () => ran.push("second"),
          ),
        );
      },
      entries,
    );

    const result = dispatch(target, toggle());

    expect(result.kind).toBe(ResultKind.OK);
    expect(String(target.lamp)).toBe("lamp.on(level=10)");
    expect(ran).toEqual(["second"]);

    await tick();
    expect(entries[0].finalResult).toBe("OK");
    expect(entries[0].handlerResults).toContainEqual({
      type: "commit",
      handlerName: "lamp.on.light",
      stateName: "lamp",
      result: "Error: boom",
    });
  });

  it("onCommit keeps an outcome's kind, name and reason, and its delegates run whenever its step commits: an ignored outcome's in a step that commits, two rejected ones' in a failed step, in the order of their calls; a refused step drops a rejected one's", () => {
    const lamp = defineLamp();
    const carried: object[] = [];
    const ran: string[] = [];

    // An ignored outcome refuses nothing, so its step commits.
    const ignoring = makeLamp(lamp, (sm) => {
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
        const carrying = answer.litAlready().onCommit(() => ran.push("ignored's"));
        carried.push(carrying);
        return carrying;
      });
    });
    expect(dispatch(ignoring, toggle()).kind).toBe(ResultKind.OK);
    expect(String(ignoring.lamp)).toBe("lamp.on(level=10)");
    expect(ran).toEqual(["ignored's"]);

    // The rejected outcome refuses its step, which drops it; the failed step commits whatever its handlers answer.
    ran.length = 0;
    const failing = makeLamp(lamp, (sm) => {
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) =>
        answer.noBulb().onCommit(() => ran.push("refusal's")),
      );
      sm.addHandler(lamp.broken.handlers.mend, (_args, { answer }) => {
        const carrying = answer.stillBroken().onCommit(() => ran.push("mend's"));
        carried.push(carrying);
        return carrying;
      });
      sm.addHandler(lamp.broken.handlers.inspect, (_args, { answer }) =>
        answer.noFuse().onCommit(() => ran.push("inspect's")),
      );
    });
    dispatch(failing, toggle());
    expect(String(failing.lamp)).toBe("lamp.broken(level=0)");
    expect(ran).toEqual(["mend's", "inspect's"]);

    expect(carried).toMatchObject([
      { handler: "lamp.on.light", name: "litAlready", kind: "ignored", reason: "lit already" },
      { handler: "lamp.broken.mend", name: "stillBroken", kind: "rejected", reason: "still broken" },
    ]);
  });

  /**
   * A job: idle -> done (asynchronous) through running (temp), with failed as the failed end and a timeout of 500 ms
   * for the work. running declares the
   * enter handler begin; done the transition handlers first and second, and the enter handlers finish and check;
   * failed the enter handler mend.
   */
  function defineJob() {
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ start })
      .variant("idle", { initial: true })
      .variant("running", { handlers: { begin: { on: "enter", args: () => ({}), outcomes: { begun: ok() } } } })
      .variant("done", {
        async: true,
        handlers: {
          first: { on: "transition", args: () => ({}), outcomes: { loaded: ok() } },
          second: {
            on: "transition",
            args: () => ({}),
            outcomes: { passed: ok(), cached: ignored("cached"), noDisk: rejected("no disk") },
          },
          finish: { on: "enter", args: () => ({}), outcomes: { finished: ok() } },
          check: { on: "enter", args: () => ({}), outcomes: { fine: ok(), diskFull: rejected("disk full") } },
        },
      })
      .variant("failed", { handlers: { mend: { on: "enter", args: () => ({}), outcomes: { mended: ok() } } } })
      .build();

    defineFlow(job.idle, {
      signals: {
        start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s), { timeoutMs: 500 }),
      },
    });

    return job;
  }
  type Job = ReturnType<typeof defineJob>;
  type JobTarget = { job: InstanceOf<Job> };

  /** A target of the job's flow, with the handlers `init` registers and every other one answering at once an outcome
   * that changes nothing and carries no delegate, its entries going to `entries`. */
  function makeJob(
    job: Job,
    init: (sm: StateManager, target: JobTarget) => void,
    entries: StateFlowLogEntry[] = [],
  ): JobTarget {
    const target = { job: { n: 0 } } as unknown as JobTarget;
    applyFlow(
      target,
      [job],
      withDefaults(
        (sm) => init(sm, target),
        (sm) => {
          sm.addHandler(job.running.handlers.begin, (_args, { answer }) => answer.begun());
          sm.addHandler(job.done.handlers.first, async (_args, { answer }) => answer.loaded());
          sm.addHandler(job.done.handlers.second, async (_args, { answer }) => answer.passed());
          sm.addHandler(job.done.handlers.finish, (_args, { answer }) => answer.finished());
          sm.addHandler(job.done.handlers.check, (_args, { answer }) => answer.fine());
          sm.addHandler(job.failed.handlers.mend, (_args, { answer }) => answer.mended());
        },
      ),
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    return target;
  }

  it("a transition's temp step runs its handlers' delegates after the temp commits; the end's commit runs the transition handlers' first, in the order of the work, an ignored outcome's too, then the end step's own", async () => {
    const job = defineJob();

    const seen: string[] = [];
    let finish: () => void = () => {};
    const target = makeJob(job, (sm, t) => {
      sm.addHandler(job.running.handlers.begin, (_args, { answer }) =>
        answer.begun().onCommit(() => seen.push(`temp's sees ${String(t.job)}`)),
      );
      sm.addHandler(job.done.handlers.first, async (_args, { answer }) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return answer.loaded().onCommit(() => seen.push(`first work's sees ${String(t.job)}`));
      });
      sm.addHandler(job.done.handlers.second, async (_args, { answer }) =>
        answer.cached().onCommit(() => seen.push("second work's")),
      );
      sm.addHandler(job.done.handlers.finish, (_args, { answer }) =>
        answer.finished().onCommit(() => seen.push(`end's sees ${String(t.job)}`)),
      );
    });

    const result = dispatch(target, start());

    expect(result.kind).toBe(ResultKind.InTransition);
    expect(seen).toEqual(["temp's sees job.running(n=0)"]);

    // The first work settles last; its delegate still runs first.
    finish();
    expect((await result.done()).kind).toBe(ResultKind.OK);
    expect(seen).toEqual([
      "temp's sees job.running(n=0)",
      "first work's sees job.done(n=0)",
      "second work's",
      "end's sees job.done(n=0)",
    ]);
  });

  it("an end step that a handler refuses drops its delegates and the work's; the failed end runs its own", async () => {
    const job = defineJob();

    const seen: string[] = [];
    const target = makeJob(job, (sm, t) => {
      sm.addHandler(job.done.handlers.first, async (_args, { answer }) =>
        answer.loaded().onCommit(() => seen.push("work's")),
      );
      sm.addHandler(job.done.handlers.finish, (_args, { answer }) =>
        answer.finished().onCommit(() => seen.push("end's")),
      );
      sm.addHandler(job.done.handlers.check, (_args, { answer }) => answer.diskFull());
      sm.addHandler(job.failed.handlers.mend, (_args, { answer }) =>
        answer.mended().onCommit(() => seen.push(`failed end's sees ${String(t.job)}`)),
      );
    });

    const outcome = await dispatch(target, start()).done();

    expect(outcome.message).toBe("disk full");
    expect(seen).toEqual(["failed end's sees job.failed(n=0)"]);
  });

  it("an end step that never runs drops the work's delegates, a refusing work's included: another work refused, or the work outlasted its timeout", async () => {
    vi.useFakeTimers();
    try {
      for (const ending of ["refused", "timeout"] as const) {
        const job = defineJob();

        const seen: string[] = [];
        const target = makeJob(job, (sm) => {
          sm.addHandler(job.done.handlers.first, async (_args, { answer }) =>
            answer.loaded().onCommit(() => seen.push("passing work's")),
          );
          sm.addHandler(job.done.handlers.second, (_args, { answer }) =>
            ending === "refused"
              ? Promise.resolve(answer.noDisk().onCommit(() => seen.push("refusing work's")))
              : new Promise<never>(() => {}),
          );
        });

        const done = dispatch(target, start()).done();
        await vi.advanceTimersByTimeAsync(500);

        expect((await done).kind, ending).toBe(ending === "refused" ? ResultKind.Rejected : ResultKind.Error);
        expect(String(target.job), ending).toBe("job.failed(n=0)");
        expect(seen, ending).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a throw from a transition handler's delegate is logged in the end's entry as a commit result named by that handler, and the end stays OK", async () => {
    const job = defineJob();

    const entries: StateFlowLogEntry[] = [];
    const target = makeJob(
      job,
      (sm) => {
        sm.addHandler(job.done.handlers.first, async (_args, { answer }) =>
          answer.loaded().onCommit(() => {
            throw new Error("boom");
          }),
        );
      },
      entries,
    );

    const outcome = await dispatch(target, start()).done();

    expect(outcome.kind).toBe(ResultKind.OK);
    expect(String(target.job)).toBe("job.done(n=0)");

    await tick();
    expect(entries[1]).toMatchObject({ transition: "final", finalResult: "OK" });
    expect(entries[1].handlerResults).toContainEqual({
      type: "commit",
      handlerName: "job.done.first",
      stateName: "job",
      result: "Error: boom",
    });
  });
});
