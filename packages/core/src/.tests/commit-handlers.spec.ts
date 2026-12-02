import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  type InstanceOf,
  type Items,
  lock,
  ok,
  type ReducerContext,
  ResultKind,
  type StateFlowLogEntry,
  type StateInstance,
  StateResult,
  sync,
} from "..";

/**
 * Declared commit handlers (`on: "commit"`) run right after the commit, inside the dispatch, wherever an enter handler
 * of their variant runs. They cannot fail the dispatch: a throw is logged as their handler result, and a returned
 * promise is not awaited, its rejection reported through console.error. Definitions are made inside each test, because
 * defineFlow binds once per variant.
 */
describe("commit handlers", () => {
  const toggle = defineSignal("toggle");
  const dimTo = defineSignal<{ level: number }>("dimTo");
  const start = defineSignal("start");

  type LampProps = { level: number };
  type Lamp = { lamp: StateInstance<LampProps> };

  /** A fresh `lamp`: toggle switches off and on, dimTo updates `on` in place. off and on each declare the commit
   * handler `announce`, whose builder passes the instance entered. Returns the state and its variants' refs. */
  function defineLamp() {
    const announce = { on: "commit", args: (s: LampProps) => ({ state: s }), outcomes: { announced: ok() } } as const;
    const lamp = defineState<LampProps>()
      .name("lamp")
      .signals({ toggle, dimTo })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    const lampOff = defineFlow(lamp.off, { signals: { toggle: () => lamp.on({ level: 10 }) }, handlers: { announce } });
    const lampOn = defineFlow(lamp.on, {
      signals: { toggle: () => lamp.off({ level: 0 }), dimTo: (_s, { level }) => lamp.on({ level }) },
      handlers: { announce },
    });
    return { lamp, lampOff, lampOn };
  }

  type JobProps = { n: number };
  type Job = { job: StateInstance<JobProps> };

  /** done's transition handler, which makes the job's transition wait for its work. */
  const work = { on: "transition", args: () => ({}), outcomes: { worked: ok() } } as const;
  /** done's commit handler. */
  const noteDone = { on: "commit", args: () => ({}), outcomes: { noted: ok() } } as const;

  /** A fresh `job` whose idle reducer declares done (next) through running (temp), with failed. running declares the
   * commit handler `noteRunning`; each test declares done's handlers. Returns the state and running's refs. */
  function defineJob() {
    const job = defineState<JobProps>()
      .name("job")
      .signals({ start })
      .variant("idle", { initial: true })
      .variant("running")
      .variant("done", { async: true })
      .variant("failed")
      .build();
    defineFlow(job.idle, {
      signals: { start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)) },
    });
    const jobRunning = defineFlow(job.running, {
      handlers: { noteRunning: { on: "commit", args: () => ({}), outcomes: { noted: ok() } } },
    });
    return { job, jobRunning };
  }

  /** A promise and the function that resolves it. */
  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve: (value: T) => void = () => {};
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  // Runs pending microtasks and the timers due now (log entries are delivered on a microtask).
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a commit handler runs after the commit (the getter shows the new state) and before send() returns; its builder reads the committed snapshot", async () => {
    const lamp = defineState<LampProps>()
      .name("lamp")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(lamp.off, { signals: { toggle: () => lamp.on({ level: 10 }) } });
    const lampOn = defineFlow(lamp.on, {
      handlers: {
        light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } },
        announce: {
          on: "commit",
          args: (s, ctx) => ({ state: s, lamp: ctx.read("lamp"), key: ctx.key, ctx }),
          outcomes: { announced: ok() },
        },
      },
    });
    const entries: StateFlowLogEntry[] = [];
    const t = { lamp: { level: 0 } } as unknown as Lamp;
    const seen: string[] = [];
    const calls: Array<{ state: unknown; lamp: unknown; key: unknown; ctx: ReducerContext }> = [];
    applyFlow(
      t,
      [lamp],
      (sm) => {
        sm.addHandler(lampOn.light, (_args, { answer }) => {
          seen.push(`enter sees ${String(t.lamp)}`);
          return answer.lit();
        });
        sm.addHandler(lampOn.announce, (args, { answer }) => {
          seen.push(`commit sees ${String(t.lamp)}`);
          calls.push(args);
          return answer.announced();
        });
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    await using send = await lock(t);
    const r = send(toggle());

    // Both ran inside send(): enter before the commit, the commit handler after it.
    expect(seen).toEqual(["enter sees lamp.off(level=0)", "commit sees lamp.on(level=10)"]);
    expect(r.kind).toBe(ResultKind.OK);
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe(t.lamp);
    expect(calls[0].key).toBeUndefined();
    expect(calls[0].lamp).toBe(t.lamp);
    expect(Object.isFrozen(calls[0].ctx)).toBe(true);
    await tick();
    expect(entries[0].handlerResults).toContainEqual({
      type: "commit",
      handlerName: "lamp.on.announce",
      stateName: "lamp",
      result: "OK(announced)",
    });
  });

  it("it runs where enter does: it fires on an entered variant and not on an update", () => {
    const { lamp, lampOff, lampOn } = defineLamp();
    const t = { lamp: { level: 0 } } as unknown as Lamp;
    const fired: string[] = [];
    applyFlow(t, [lamp], (sm) => {
      sm.addHandler(lampOn.announce, ({ state }, { answer }) => {
        fired.push(`on ${String(state)}`);
        return answer.announced();
      });
      sm.addHandler(lampOff.announce, ({ state }, { answer }) => {
        fired.push(`off ${String(state)}`);
        return answer.announced();
      });
    });

    // The initial off was never entered, so nothing fires before the first dispatch.
    expect(fired).toEqual([]);
    dispatch(t, toggle());
    dispatch(t, dimTo({ level: 5 }));
    dispatch(t, toggle());

    expect(String(t.lamp)).toBe("lamp.off(level=0)");
    expect(fired).toEqual(["on lamp.on(level=10)", "off lamp.off(level=0)"]);
  });

  it("a throw is caught, logged as type commit, and leaves the result unchanged", async () => {
    const lamp = defineState<LampProps>()
      .name("lamp")
      .signals({ toggle })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(lamp.off, { signals: { toggle: () => lamp.on({ level: 10 }) } });
    const lampOn = defineFlow(lamp.on, {
      handlers: {
        explode: { on: "commit", args: () => ({}), outcomes: { exploded: ok() } },
        afterExplode: { on: "commit", args: () => ({}), outcomes: { ran: ok() } },
      },
    });
    const entries: StateFlowLogEntry[] = [];
    const t = { lamp: { level: 0 } } as unknown as Lamp;
    const later: string[] = [];
    applyFlow(
      t,
      [lamp],
      (sm) => {
        sm.addHandler(lampOn.explode, () => {
          throw new Error("boom");
        });
        sm.addHandler(lampOn.afterExplode, (_args, { answer }) => {
          later.push("ran");
          return answer.ran();
        });
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    const r = dispatch(t, toggle());

    expect(r.kind).toBe(ResultKind.OK);
    expect(String(t.lamp)).toBe("lamp.on(level=10)");
    expect(later).toEqual(["ran"]);
    await tick();
    expect(entries).toHaveLength(1);
    expect(entries[0].finalResult).toBe("OK");
    expect(entries[0].handlerResults).toContainEqual({
      type: "commit",
      handlerName: "lamp.on.explode",
      stateName: "lamp",
      result: "Error: boom",
    });
    expect(entries[0].handlerResults).toContainEqual({
      type: "commit",
      handlerName: "lamp.on.afterExplode",
      stateName: "lamp",
      result: "OK(ran)",
    });
  });

  it("an async commit handler that rejects is reported through console.error and raises no unhandled rejection; the commit and the result stand", async () => {
    const { lamp, lampOff, lampOn } = defineLamp();
    const t = { lamp: { level: 0 } } as unknown as Lamp;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const late = new Error("late failure");
    try {
      applyFlow(t, [lamp], (sm) => {
        sm.addHandler(lampOn.announce, async () => {
          throw late;
        });
        sm.addHandler(lampOff.announce, (_args, { answer }) => answer.announced());
      });

      const r = dispatch(t, toggle());

      expect(r.kind).toBe(ResultKind.OK);
      expect(String(t.lamp)).toBe("lamp.on(level=10)");
      // Node reports an unhandled rejection after the microtasks of the turn that left it unhandled.
      await tick();
      await tick();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith("[SF/Object] commit handler lamp.on.announce on lamp.on rejected:", late);
  });

  it("it fires for temp's commit before the work starts, and for next's commit", async () => {
    const { job, jobRunning } = defineJob();
    const jobDone = defineFlow(job.done, { handlers: { work, noteDone } });
    const t = { job: { n: 0 } } as unknown as Job;
    const order: string[] = [];
    const working = deferred<void>();
    applyFlow(t, [job], (sm) => {
      sm.addHandler(jobRunning.noteRunning, (_args, { answer }) => {
        order.push(`commit running, getter ${String(t.job)}`);
        return answer.noted();
      });
      sm.addHandler(jobDone.work, async (_args, { answer }) => {
        order.push("work starts");
        await working.promise;
        return answer.worked();
      });
      sm.addHandler(jobDone.noteDone, (_args, { answer }) => {
        order.push(`commit done, getter ${String(t.job)}`);
        return answer.noted();
      });
    });

    const r = dispatch(t, start());

    expect(r.kind).toBe(ResultKind.InTransition);
    expect(order).toEqual(["commit running, getter job.running(n=0)", "work starts"]);
    working.resolve();
    const outcome = await r.done();
    expect(outcome.kind).toBe(ResultKind.OK);
    expect(order).toEqual([
      "commit running, getter job.running(n=0)",
      "work starts",
      "commit done, getter job.done(n=0)",
    ]);
  });

  it("it fires for entered nested states with their key (undefined for a single nested state), after the parent's", () => {
    // A handler that records its node.
    const record = {
      on: "commit",
      args: (s: object, ctx: ReducerContext) => ({ state: String(s), key: ctx.key }),
      outcomes: { recorded: ok() },
    } as const;
    const member = defineState<{ name: string }>()
      .name("member")
      .variant("waiting", { initial: true })
      .variant("active")
      .build();
    const memberWaiting = defineFlow(member.waiting, { handlers: { record } });
    const memberActive = defineFlow(member.active, { handlers: { record } });
    type Member = InstanceOf<typeof member>;
    const set = defineSignal<{ members: Items<typeof member>; host?: Member }>("set");
    const room = defineState<{ members?: Items<typeof member>; host?: Member }>()
      .name("room")
      .holds({ members: member, host: member })
      .signals({ set })
      .variant("closed", { initial: true })
      .variant("open")
      .stringRepr((r) => [...(r.members?.keys() ?? [])].join(","))
      .build();
    defineFlow(room.closed, { signals: { set: (_s, { members, host }) => room.open({ members, host }) } });
    const roomOpen = defineFlow(room.open, {
      signals: { set: (_s, { members, host }) => room.open({ members, host }) },
      handlers: { record },
    });
    const t = { room: {} } as unknown as { room: StateInstance<{ members?: Items<typeof member> }> };
    const fired: Array<{ label: string; state: string; key: unknown }> = [];
    applyFlow(t, [room], (sm) => {
      sm.addHandler(roomOpen.record, (args, { answer }) => {
        fired.push({ label: "room", ...args });
        return answer.recorded();
      });
      sm.addHandler(memberWaiting.record, (args, { answer }) => {
        fired.push({ label: "member", ...args });
        return answer.recorded();
      });
      sm.addHandler(memberActive.record, (args, { answer }) => {
        fired.push({ label: "member", ...args });
        return answer.recorded();
      });
    });
    const a = member.waiting({ name: "ann" });
    const host = member.active({ name: "hal" });

    dispatch(
      t,
      set({
        members: member
          .items()
          .with("a", a)
          .with("b", member.active({ name: "bob" })),
        host,
      }),
    );
    // a changes variant (a commit); b gets a new instance of the same variant, which is an update and fires nothing,
    // and the host is the same instance.
    dispatch(
      t,
      set({
        members: member
          .items()
          .with("a", member.active(a))
          .with("b", member.active({ name: "bea" })),
        host,
      }),
    );

    expect(fired).toEqual([
      { label: "room", state: "room.open(a,b)", key: undefined },
      { label: "member", state: "member.waiting(name=ann)", key: "a" },
      { label: "member", state: "member.active(name=bob)", key: "b" },
      { label: "member", state: "member.active(name=hal)", key: undefined },
      { label: "member", state: "member.active(name=ann)", key: "a" },
    ]);
  });

  it("a temp commit handler that calls sync(), or lock() on a free lock, resolves after the end, both for an end inside send() and for an async end; nothing hangs", async () => {
    // End inside send(): done has no transition handler, so next commits before dispatch() returns.
    const { job: job1, jobRunning: job1Running } = defineJob();
    const job1Done = defineFlow(job1.done, { handlers: { noteDone } });
    const t1 = { job: { n: 0 } } as unknown as Job;
    const order1: string[] = [];
    let synced1: Promise<void> | null = null;
    let locked1: Promise<unknown> | null = null;
    applyFlow(t1, [job1], (sm) => {
      sm.addHandler(job1Running.noteRunning, (_args, { answer }) => {
        synced1 = sync(t1).then(() => {
          order1.push(`sync resolved at ${String(t1.job)}`);
        });
        locked1 = lock(t1).then(async (send) => {
          order1.push(`lock resolved at ${String(t1.job)}`);
          await send[Symbol.asyncDispose]();
        });
        return answer.noted();
      });
      sm.addHandler(job1Done.noteDone, (_args, { answer }) => answer.noted());
    });

    const r1 = dispatch(t1, start());

    expect(r1.kind).toBe(ResultKind.OK);
    expect(String(t1.job)).toBe("job.done(n=0)");
    await Promise.all([synced1, locked1]);
    expect(order1).toEqual(["sync resolved at job.done(n=0)", "lock resolved at job.done(n=0)"]);

    // Async end: the work's promise settles later.
    const { job: job2, jobRunning: job2Running } = defineJob();
    const job2Done = defineFlow(job2.done, { handlers: { work, noteDone } });
    const t2 = { job: { n: 0 } } as unknown as Job;
    const order2: string[] = [];
    const working = deferred<void>();
    let synced2: Promise<void> | null = null;
    let locked2: Promise<unknown> | null = null;
    applyFlow(t2, [job2], (sm) => {
      sm.addHandler(job2Running.noteRunning, (_args, { answer }) => {
        synced2 = sync(t2).then(() => {
          order2.push(`sync resolved at ${String(t2.job)}`);
        });
        locked2 = lock(t2).then(async (send) => {
          order2.push(`lock resolved at ${String(t2.job)}`);
          await send[Symbol.asyncDispose]();
        });
        return answer.noted();
      });
      sm.addHandler(job2Done.work, async (_args, { answer }) => {
        await working.promise;
        return answer.worked();
      });
      sm.addHandler(job2Done.noteDone, (_args, { answer }) => answer.noted());
    });

    const r2 = dispatch(t2, start());

    expect(r2.kind).toBe(ResultKind.InTransition);
    await tick();
    expect(order2).toEqual([]);
    working.resolve();
    await r2.done();
    await Promise.all([synced2, locked2]);
    expect(order2).toEqual(["sync resolved at job.done(n=0)", "lock resolved at job.done(n=0)"]);
  });

  it("a commit handler that calls disposeFlow on its own target logs the StateFlowError as its handler result; the step completes and the work still starts", async () => {
    const { job, jobRunning } = defineJob();
    const jobDone = defineFlow(job.done, { handlers: { work, noteDone } });
    const entries: StateFlowLogEntry[] = [];
    const t = { job: { n: 0 } } as unknown as Job;
    const order: string[] = [];
    applyFlow(
      t,
      [job],
      (sm) => {
        sm.addHandler(jobRunning.noteRunning, (_args, { answer }) => {
          disposeFlow(t);
          return answer.noted();
        });
        sm.addHandler(jobDone.work, async (_args, { answer }) => {
          order.push("work starts");
          return answer.worked();
        });
        sm.addHandler(jobDone.noteDone, (_args, { answer }) => answer.noted());
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );

    const r = dispatch(t, start());

    expect(r.kind).toBe(ResultKind.InTransition);
    expect(order).toEqual(["work starts"]);
    expect((await r.done()).kind).toBe(ResultKind.OK);
    expect(String(t.job)).toBe("job.done(n=0)");
    await tick();
    const temp = entries.find((entry) => entry.transition === "temp");
    expect(temp?.handlerResults).toContainEqual({
      type: "commit",
      handlerName: "job.running.noteRunning",
      stateName: "job",
      result:
        "StateFlowError: Cannot dispose Object from inside its own dispatch [SF043] Dispose after the dispatch returns.",
    });
  });

  it("a temp commit handler that throws an Error whose string form throws is logged, and the transition still ends", async () => {
    class ToStringThrows extends Error {
      override toString(): string {
        throw new Error("no string form");
      }
    }
    // Error.prototype.toString reads message, so a throwing message getter breaks the string form too.
    const messageThrows = (): Error =>
      Object.defineProperty(new Error(), "message", {
        get() {
          throw new Error("no message");
        },
      });
    for (const [name, error] of [
      ["toString throws", () => new ToStringThrows("boom")],
      ["message getter throws", messageThrows],
    ] as const) {
      const { job, jobRunning } = defineJob();
      const jobDone = defineFlow(job.done, { handlers: { noteDone } });
      const entries: StateFlowLogEntry[] = [];
      const t = { job: { n: 0 } } as unknown as Job;
      applyFlow(
        t,
        [job],
        (sm) => {
          sm.addHandler(jobRunning.noteRunning, () => {
            throw error();
          });
          sm.addHandler(jobDone.noteDone, (_args, { answer }) => answer.noted());
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );

      const r = dispatch(t, start());

      expect(r.kind, name).toBe(ResultKind.OK);
      expect(String(t.job), name).toBe("job.done(n=0)");
      await sync(t);
      await tick();
      const temp = entries.find((entry) => entry.transition === "temp");
      expect(temp?.handlerResults, name).toContainEqual({
        type: "commit",
        handlerName: "job.running.noteRunning",
        stateName: "job",
        result: "Error: a thrown value with no string form",
      });
    }
  });
});
