import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Answers,
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  FAILURE,
  type FlowChange,
  type HandlerRef,
  HandlerResult,
  type InstanceOf,
  type Items,
  ignored,
  isIn,
  listen,
  lock,
  mockHandlers,
  observe,
  ok,
  type ReducerContext,
  ResultKind,
  rejected,
  replaceHandlers,
  type StateFlowLogEntry,
  type StateInstance,
  type StateManager,
  StateResult,
  setHandlersDisabled,
  stateVar,
  subscribeFlow,
  sync,
  type TransitionOptions,
} from "..";
// Types the package does not export: an implementation's answer, and a variant's `handlers`, which jobShape takes.
import type { AnswerOf, HandlerSpec, HandlerSpecs } from "../outcomes";
import { Verdict } from "../result";

/**
 * A reducer declares an entry that waits for the world with `StateResult.transition(next, temp, failed, options?)`.
 * A first step commits temp at once with the dispatch's other answers. The work is every transition handler that the
 * asynchronous variants the step from temp to next enters declare (`on: "transition"`), started together with one
 * AbortSignal. When it answers ok or ignored, its ok outcomes with data fold and next commits; a refusal, the timeout,
 * or a refused end step takes the node to its failed. An asynchronous variant is entered only that way. Every
 * definition with reducers is made inside its test, because defineFlow binds once per variant. A declared handler
 * gets no instance before its step: it runs before the step commits, so a case reads that instance from the target.
 * Cases that test the adders, the handlers-off switch, mocks or observers are still written with them.
 */
describe("transition", () => {
  const start = defineSignal("start");
  const reset = defineSignal("reset");
  const bump = defineSignal("bump");

  /**
   * A part, a or b (asynchronous). a declares the update handler touch, which may refuse, and the enter handler
   * arrive; b declares the transition handler load, which may refuse. A flow that holds a part when it is first sent to
   * sets all three. A state's outcomes are named apart from those of the other states of its flow, since a state's row
   * of a name takes another state's outcome of that name.
   */
  const part = defineState<{ v: number }>()
    .name("part")
    .variant("a", {
      initial: true,
      handlers: {
        touch: {
          on: "update",
          args: (p) => ({ v: p.v }),
          outcomes: { touched: ok(), cannotTouch: rejected("end refuses") },
        },
        arrive: { on: "enter", args: (p, ctx) => ({ part: p, key: ctx.key }), outcomes: { partArrived: ok() } },
      },
    })
    .variant("b", {
      async: true,
      handlers: {
        load: {
          on: "transition",
          args: (_p, ctx) => ({ key: ctx.key }),
          outcomes: { loaded: ok(), noPart: rejected("no part") },
        },
      },
    })
    .build();
  type Parts = Items<typeof part>;

  type JobProps = { n: number; parts?: Parts };
  type NoHandlers = Record<never, never>;
  /** The handlers a variant that is not asynchronous may declare: no transition handler, which only an asynchronous
   * variant such as done declares, so done takes any HandlerSpecs. */
  type StepHandlers = Readonly<
    Record<string, HandlerSpec<JobProps> & { readonly on: Exclude<HandlerSpec["on"], "transition"> }>
  >;

  /** A job, idle, running, done (asynchronous) or failed, whose variants declare the handlers `handlers` gives. */
  const jobShape = <
    I extends StepHandlers = NoHandlers,
    R extends StepHandlers = NoHandlers,
    D extends HandlerSpecs = NoHandlers,
    F extends StepHandlers = NoHandlers,
  >(
    handlers: { idle?: I; running?: R; done?: D; failed?: F } = {},
  ) =>
    defineState<JobProps>()
      .name("job")
      .signals({ start, reset, bump })
      .variant("idle", { initial: true, handlers: handlers.idle })
      .variant("running", { handlers: handlers.running })
      .variant("done", { async: true, handlers: handlers.done })
      .variant("failed", { handlers: handlers.failed })
      // The job's parts are left out, so every job reads as its n.
      .stringRepr((s) => `n=${s.n}`)
      .build();
  type JobDef = ReturnType<typeof jobShape>;

  /** done's transition handler, the whole work of most jobs: it answers worked, or refused for "nope". */
  const work = {
    on: "transition",
    args: () => ({}),
    outcomes: { worked: ok(), refused: rejected("nope") },
  } as const;

  /** An exit, update and enter handler whose arguments are the whole instance, so the update runs for every new one;
   * recordOn registers implementations that record each call. */
  const recorded = {
    leave: { on: "exit", args: (s: JobProps) => ({ s }), outcomes: { left: ok() } },
    change: { on: "update", args: (s: JobProps) => ({ s }), outcomes: { changed: ok() } },
    arrive: { on: "enter", args: (s: JobProps) => ({ s }), outcomes: { arrived: ok() } },
  } as const;
  type Recorded = { readonly [N in keyof typeof recorded]: HandlerRef<string, (typeof recorded)[N]> };

  /** Registers `handlers`, a variant's `recorded`: each records "<exit|update|enter> <instance>" to `calls` and passes. */
  function recordOn(sm: StateManager, handlers: Recorded, calls: string[]): void {
    sm.addHandler(handlers.leave, ({ s }, { answer }) => {
      calls.push(`exit ${String(s)}`);
      return answer.left();
    });
    sm.addHandler(handlers.change, ({ s }, { answer }) => {
      calls.push(`update ${String(s)}`);
      return answer.changed();
    });
    sm.addHandler(handlers.arrive, ({ s }, { answer }) => {
      calls.push(`enter ${String(s)}`);
      return answer.arrived();
    });
  }

  /** A job whose idle reducer declares done (next, n + 1) through running (temp), with failed; done and failed reset. */
  function defineJob<J extends JobDef>(job: J, options?: TransitionOptions): J {
    return defineJobReducer(job, (j, s) =>
      StateResult.transition(j.done({ n: s.n + 1 }), j.running(s), j.failed(s), options),
    );
  }

  /** A job with `work` as done's handler, its flows defined with `options`. */
  const defineWorkingJob = (options?: TransitionOptions) => defineJob(jobShape({ done: { work } }), options);

  /** A job whose idle reducer for `start` is `reducer`; done and failed reset to idle. */
  function defineJobReducer<J extends JobDef>(
    job: J,
    reducer: (job: JobDef, s: JobProps, ctx: ReducerContext) => StateResult,
  ): J {
    // The rows are written on JobDef: defineFlow does not type-check on the variants of a generic J, which differs
    // from JobDef only in the handlers its variants declare, and no row reads those.
    const j: JobDef = job;
    defineFlow(j.idle, { signals: { start: (s, _signal, ctx) => reducer(j, s, ctx) } });
    defineFlow(j.done, { signals: { reset: () => j.idle({ n: 0 }) } });
    defineFlow(j.failed, { signals: { reset: () => j.idle({ n: 0 }) } });
    return job;
  }

  type Target = { job: StateInstance<JobProps> };

  function make(job: JobDef, init: (sm: StateManager) => void, entries: StateFlowLogEntry[] = []): Target {
    const target = { job: { n: 0 } };
    applyFlow(target, [job], init, { logHandlers: [(entry) => entries.push(entry)] });
    return target as unknown as Target;
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** A work's answer, `answer()`, after `ms`. */
  const answerAfter = async <T>(ms: number, answer: () => T): Promise<T> => {
    await sleep(ms);
    return answer();
  };

  /** A work that never answers. */
  const never = <T>(): Promise<T> => new Promise<T>(() => {});

  /** A promise of `answer()` after `ms`, or of `aborted()` as soon as `signal` aborts. */
  function answerOrAbort<A, B>(ms: number, signal: AbortSignal, answer: () => A, aborted: () => B): Promise<A | B> {
    return new Promise<A | B>((resolve) => {
      setTimeout(() => resolve(answer()), ms);
      signal.addEventListener("abort", () => resolve(aborted()));
    });
  }

  /** A work that settles with `result` after `ms`, for the cases written with the adders. */
  const settling = (ms: number, result: () => HandlerResult) => async (): Promise<HandlerResult> => {
    await sleep(ms);
    return result();
  };

  /** An Error with no string form: its toString throws. */
  class ToStringThrows extends Error {
    override toString(): string {
      throw new Error("no string form");
    }
  }

  // Runs the timers due now (subscribeFlow, observers and listeners deliver on a 0 ms timer) and the pending
  // microtasks (log entries are delivered on one).
  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    setHandlersDisabled(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("the temp step", () => {
    it("temp commits at once: the getter, the temp entry, a declared event and subscribeFlow see it", async () => {
      const job = defineState<JobProps>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done", { async: true, handlers: { work } })
        .variant("failed")
        .stringRepr((s) => `n=${s.n}`)
        .events({
          running: (before, after) => (isIn(after, "running") && !isIn(before, "running") ? String(after) : undefined),
        })
        .build();
      defineFlow(job.idle, {
        signals: { start: (s) => StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s)) },
      });
      const entries: StateFlowLogEntry[] = [];
      const t = { job: { n: 0 } };
      applyFlow(
        t,
        [job],
        (sm) => sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(100, answer.worked)),
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const heard: string[] = [];
      using _listener = listen(t, job.events.running, (entered) => heard.push(entered));
      const changes: string[] = [];
      using _subscriber = subscribeFlow(t, (c) => changes.push(`${c.prevVariant}->${c.nextVariant}`));

      const r = dispatch(t, start());

      expect(r.kind).toBe(ResultKind.InTransition);
      expect(String(t.job)).toBe("job.running(n=0)");
      await flush();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        transition: "temp",
        finalResult: "InTransition",
        stateChanges: [{ stateName: "job", oldState: "job.idle(n=0)", newState: "job.running(n=0)" }],
      });
      expect(heard).toEqual(["job.running(n=0)"]);
      expect(changes).toEqual(["idle->running"]);
    });

    it("is a full step with the other states: their answers and their enter handlers run in it, before the work starts", () => {
      const job = defineWorkingJob();
      const led = defineState<{ n: number }>()
        .name("led")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("on", { handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } } })
        .build();
      defineFlow(led.off, { signals: { start: (s) => led.on(s) } });
      const order: string[] = [];
      const target = { job: { n: 0 }, led: { n: 0 } };
      applyFlow(target, [job, led], (sm) => {
        sm.addHandler(job.done.handlers.work, async (_args, { answer }) => {
          order.push(`work sees ${String(target.job)} and ${String(target.led)}`);
          return answer.worked();
        });
        sm.addHandler(led.on.handlers.light, (_args, { answer }) => {
          order.push("led enter");
          return answer.lit();
        });
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.InTransition);

      expect(order).toEqual(["led enter", "work sees job.running(n=0) and led.on(n=0)"]);
    });

    it("refused, it follows ok: the failed path runs, every answer with a failed goes there, no transition starts, and the entry is marked failed", async () => {
      const job = defineWorkingJob();
      const lamp = defineState<{ n: number }>()
        .name("lamp")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("on", {
          handlers: { light: { on: "enter", args: () => ({}), outcomes: { noPower: rejected("no power") } } },
        })
        .variant("broken")
        .build();
      defineFlow(lamp.off, { signals: { start: (s) => StateResult.ok(lamp.on(s), lamp.broken(s)) } });
      const entries: StateFlowLogEntry[] = [];
      let worked = 0;
      const target = { job: { n: 0 }, lamp: { n: 0 } };
      applyFlow(
        target,
        [job, lamp],
        (sm) => {
          sm.addHandler(job.done.handlers.work, async (_args, { answer }) => {
            worked += 1;
            return answer.worked();
          });
          sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.noPower());
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );

      const r = dispatch(target, start());

      expect(String(r)).toBe("Rejected: no power");
      expect([String(target.job), String(target.lamp)]).toEqual(["job.failed(n=0)", "lamp.broken(n=0)"]);
      expect(worked).toBe(0);
      // A started transition would have armed its timer, and would make a bare dispatch throw.
      expect(vi.getTimerCount()).toBe(0);
      expect(dispatch(target, reset()).kind).toBe(ResultKind.OK);
      await flush();
      expect(entries[0]).toMatchObject({ transition: "failed", finalResult: "Rejected: no power" });
    });

    it("refused, with a failed that is the node's own instance and no other failed: nothing commits, the exit the refused step ran stays done and nothing enters again, the result is the refusal, and the entry keeps its temp mark", async () => {
      const job = defineJobReducer(
        jobShape({ idle: { leave: recorded.leave, arrive: recorded.arrive }, done: { work } }),
        (job, s, ctx) => StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job(ctx)),
      );
      const entries: StateFlowLogEntry[] = [];
      const calls: string[] = [];
      const t = make(
        job,
        (sm) => {
          sm.addHandler(job.idle.handlers.leave, ({ s }) => {
            calls.push(`exit ${String(s)}`);
            throw new Error("idle exit boom");
          });
          sm.addHandler(job.idle.handlers.arrive, ({ s }, { answer }) => {
            calls.push(`enter ${String(s)}`);
            return answer.arrived();
          });
          sm.addHandler(job.done.handlers.work, async (_args, { answer }) => answer.worked());
        },
        entries,
      );
      const before = t.job;

      const r = dispatch(t, start());

      expect(r.kind).toBe(ResultKind.Error);
      expect(r.error?.message).toBe("idle exit boom");
      expect(t.job).toBe(before);
      expect(calls).toEqual(["exit job.idle(n=0)"]);
      expect(vi.getTimerCount()).toBe(0);
      await flush();
      expect(entries[0]).toMatchObject({ transition: "temp", finalStates: { job: "job.idle(n=0)" } });
    });

    // Whether the work succeeds or fails, and where the job ends.
    it.each([
      ["succeeds", "worked", "job.done(n=1)", "final"],
      ["fails", "refused", "job.failed(n=0)", "failed"],
    ] as const)("always runs: a temp that is the committed instance changes nothing there, while the other answers commit in it and keep their next when the work %s", async (_what, answered, end, mark) => {
      const job = defineJobReducer(
        jobShape({ idle: recorded, done: { ...recorded, work }, failed: recorded }),
        (job, s, ctx) => StateResult.transition(job.done({ n: s.n + 1 }), job(ctx), job.failed(s)),
      );
      const lamp = defineState<{ n: number }>()
        .name("lamp")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(lamp.off, { signals: { start: (l) => lamp.on(l) } });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { job: { n: 0 }, lamp: { n: 0 } };
      applyFlow(
        target,
        [job, lamp],
        (sm) => {
          sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, () => answer[answered]()));
          for (const variant of [job.idle, job.done, job.failed]) {
            recordOn(sm, variant.handlers, calls);
          }
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const typed = target as unknown as { job: InstanceOf<typeof job>; lamp: InstanceOf<typeof lamp> };
      const jobBefore = typed.job;

      const r = dispatch(target, start());

      expect(r.kind).toBe(ResultKind.InTransition);
      expect(typed.job).toBe(jobBefore);
      expect(String(typed.lamp)).toBe("lamp.on(n=0)");
      // The temp step made no call on the job.
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      await r.done();
      expect(String(typed.job)).toBe(end);
      expect(String(typed.lamp)).toBe("lamp.on(n=0)");
      await flush();
      expect(entries.map((e) => [e.transition, e.stateChanges.map((c) => c.stateName)])).toEqual([
        ["temp", ["lamp"]],
        [mark, ["job"]],
      ]);
    });

    it("always runs and writes its entry: a temp that is the committed instance with no other answer is a step that changes nothing, and the end writes an entry of its own", async () => {
      const job = defineJobReducer(jobShape({ done: { work } }), (job, s, ctx) =>
        StateResult.transition(job.done({ n: s.n + 1 }), job(ctx), job.failed(s)),
      );
      const entries: StateFlowLogEntry[] = [];
      const t = make(
        job,
        (sm) => sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.worked)),
        entries,
      );
      const before = t.job;

      const r = dispatch(t, start());

      expect(r.kind).toBe(ResultKind.InTransition);
      expect(t.job).toBe(before);
      await flush();
      expect(entries).toEqual([
        expect.objectContaining({
          transition: "temp",
          finalResult: "InTransition",
          stateChanges: [],
          handlerResults: [],
        }),
      ]);
      await vi.advanceTimersByTimeAsync(10);
      expect((await r.done()).kind).toBe(ResultKind.OK);
      await flush();
      expect(entries[1]).toMatchObject({
        transition: "final",
        isAsync: true,
        finalResult: "OK",
        stateChanges: [{ stateName: "job", oldState: "job.idle(n=0)", newState: "job.done(n=1)" }],
        handlerResults: [expect.objectContaining({ type: "transition", result: "OK(worked)" })],
      });
    });
  });

  describe("the work", () => {
    it("is every transition handler of every asynchronous variant the end enters, nested states included, started together in the order of the enter calls, with one AbortSignal", async () => {
      const keyOf = (_s: JobProps, ctx: ReducerContext) => ({ key: ctx.key });
      const job = defineJobReducer(
        jobShape({
          // Each handler has an outcome of its own name: a variant names each outcome once.
          done: {
            first: { on: "transition", args: keyOf, outcomes: { firstDone: ok() } },
            second: { on: "transition", args: keyOf, outcomes: { secondDone: ok() } },
          },
        }),
        (job, s) =>
          StateResult.transition(
            job.done({ n: s.n + 1, parts: part.items().with("k", part.b({ v: 1 })) }),
            job.running({ n: s.n, parts: part.items().with("k", part.a({ v: 0 })) }),
            job.failed(s),
          ),
      );
      const calls: Array<[string, AbortSignal, unknown]> = [];
      const t = make(job, (sm) => {
        sm.addHandler(job.done.handlers.first, async ({ key }, { answer, signal }) => {
          calls.push(["done first", signal, key]);
          await sleep(10);
          return answer.firstDone();
        });
        sm.addHandler(job.done.handlers.second, async ({ key }, { answer, signal }) => {
          calls.push(["done second", signal, key]);
          await sleep(10);
          return answer.secondDone();
        });
        sm.addHandler(part.b.handlers.load, async ({ key }, { answer, signal }) => {
          calls.push(["part.b", signal, key]);
          return answer.loaded();
        });
      });

      const r = dispatch(t, start());

      // All three started inside the send, before any settled.
      expect(calls.map(([label, , key]) => [label, key])).toEqual([
        ["done first", undefined],
        ["done second", undefined],
        ["part.b", "k"],
      ]);
      const [signal] = calls[0].slice(1) as [AbortSignal];
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(calls.every(([, s]) => s === signal)).toBe(true);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect((await r.done()).kind).toBe(ResultKind.OK);
      expect(String(t.job)).toBe("job.done(n=1)");
    });

    // The handlers-off switch, whose subject this is, has no counterpart: a stand-in (replaceHandlers) runs as the
    // work, so the end waits for its answer.
    it("none, or every one disabled with no mock: the end runs inside the send, next commits at once, and the dispatch writes two entries", async () => {
      for (const disabled of [false, true]) {
        const job = defineJob(jobShape());
        const entries: StateFlowLogEntry[] = [];
        const work = vi.fn(async () => HandlerResult.rejected("never runs"));
        const t = make(
          job,
          (sm) => {
            if (disabled) {
              sm.addTransitionHandler(job.done, work);
            }
          },
          entries,
        );
        setHandlersDisabled(disabled);
        {
          await using send = await lock(t);
          const r = send(start());
          expect(r.kind, `disabled: ${disabled}`).toBe(ResultKind.OK);
          expect(String(t.job)).toBe("job.done(n=1)");
        }
        await flush();
        expect(work).not.toHaveBeenCalled();
        expect(entries.map((e) => [e.transition, e.finalResult, e.isAsync])).toEqual([
          ["temp", "InTransition", false],
          ["final", "OK", false],
        ]);
      }
    });

    it("a declared transition handler's builder gets next as its reducer declared it, on the end's snapshot before any fold, with its key; the implementation gets the transition's signal while the target still holds the instance next replaces", async () => {
      const job = defineState<{ n: number; notes: string[] }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done", {
          async: true,
          handlers: {
            first: { on: "transition", args: () => ({}), outcomes: { noted: ok<{ note: string }>() } },
            second: {
              on: "transition",
              args: (next, ctx) => ({ next, snapshot: ctx.read("job"), key: ctx.key }),
              outcomes: { passed: ok() },
            },
          },
        })
        .variant("failed")
        .build();
      defineFlow(job.idle, {
        signals: {
          start: (s) => StateResult.transition(job.done({ ...s, n: s.n + 1 }), job.running(s), job.failed(s)),
        },
      });
      defineFlow(job.done, { outcomes: { noted: (s, { note }) => ({ ...s, notes: [...s.notes, note] }) } });
      const seen: unknown[][] = [];
      const target = { job: { n: 0, notes: [] } };
      applyFlow(target, [job], (sm) => {
        // The first answers an outcome with data at once; the second still sees next unfolded.
        sm.addHandler(job.done.handlers.first, async (_args, { answer }) => answer.noted({ note: "first" }));
        sm.addHandler(job.done.handlers.second, async ({ next, snapshot, key }, { answer, signal }) => {
          seen.push([String(next), Object.is(snapshot, next), String(target.job), key, signal instanceof AbortSignal]);
          await sleep(1);
          return answer.passed();
        });
      });
      const typed = target as unknown as { job: InstanceOf<typeof job> };

      const r = dispatch(target, start());
      await vi.advanceTimersByTimeAsync(1);
      await r.done();

      expect(seen).toEqual([["job.done(n=1 notes=[])", true, "job.running(n=0 notes=[])", undefined, true]]);
      expect(typed.job.notes).toEqual(["first"]);
    });
  });

  describe("the end", () => {
    it("ok or ignored: the work's ok outcomes with data fold in call order before the end step, whose enter handlers see the fold; done() is OK; entries temp and final, with transition handler results", async () => {
      for (const last of ["passed", "skipped"] as const) {
        const job = defineState<{ n: number; notes: string[] }>()
          .name("job")
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("running")
          .variant("done", {
            async: true,
            handlers: {
              slow: { on: "transition", args: () => ({}), outcomes: { notedSlow: ok<{ note: string }>() } },
              fast: { on: "transition", args: () => ({}), outcomes: { notedFast: ok<{ note: string }>() } },
              plain: {
                on: "transition",
                args: () => ({}),
                outcomes: { passed: ok(), skipped: ignored("nothing to load") },
              },
              attach: { on: "enter", args: (s) => ({ notes: s.notes }), outcomes: { attached: ok() } },
            },
          })
          .variant("failed")
          .build();
        defineFlow(job.idle, {
          signals: { start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)) },
        });
        // A variant names each outcome of its handlers once, so each handler's outcome has a row of its own.
        defineFlow(job.done, {
          outcomes: {
            notedSlow: (s, { note }) => ({ ...s, notes: [...s.notes, note] }),
            notedFast: (s, { note }) => ({ ...s, notes: [...s.notes, note] }),
          },
        });
        const entries: StateFlowLogEntry[] = [];
        const entered: string[][] = [];
        const target = { job: { n: 0, notes: [] } };
        applyFlow(
          target,
          [job],
          (sm) => {
            // The first answers last, and still folds first: the fold follows the call order.
            sm.addHandler(job.done.handlers.slow, (_args, { answer }) =>
              answerAfter(20, () => answer.notedSlow({ note: "a" })),
            );
            sm.addHandler(job.done.handlers.fast, (_args, { answer }) =>
              answerAfter(10, () => answer.notedFast({ note: "b" })),
            );
            sm.addHandler(job.done.handlers.plain, async (_args, { answer }) => answer[last]());
            sm.addHandler(job.done.handlers.attach, ({ notes }, { answer }) => {
              entered.push([...notes]);
              return answer.attached();
            });
          },
          { logHandlers: [(entry) => entries.push(entry)] },
        );
        const typed = target as unknown as { job: InstanceOf<typeof job> };

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(20);

        expect((await r.done()).kind, last).toBe(ResultKind.OK);
        expect(typed.job.notes).toEqual(["a", "b"]);
        expect(entered).toEqual([["a", "b"]]);
        await flush();
        expect(entries.map((e) => e.transition)).toEqual(["temp", "final"]);
        expect(entries[1].handlerResults.map((line) => [line.type, line.handlerName, line.result])).toEqual([
          ["transition", "job.done.slow", "OK(notedSlow)"],
          ["transition", "job.done.fast", "OK(notedFast)"],
          ["transition", "job.done.plain", last === "passed" ? "OK(passed)" : "Ignored(skipped): nothing to load"],
          ["enter", "job.done.attach", "OK(attached)"],
        ]);
        expect(entries[1]).toMatchObject({ isAsync: true, duration: 20 });
        expect(entries[1].dispatchOrder).toBeGreaterThan(entries[0].dispatchOrder as number);
      }
    });

    /** A job whose done declares the transition handler work, which may refuse for "no route"; failed's FAILURE row,
     * when the case defines it, keeps the failure's reason. */
    const failingJob = () =>
      defineState<{ n: number; reason?: string }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done", {
          async: true,
          handlers: { work: { on: "transition", args: () => ({}), outcomes: { refused: rejected("no route") } } },
        })
        .variant("failed")
        .build();
    type FailingWork = ReturnType<typeof failingJob>["done"]["handlers"]["work"];

    // text is done()'s result, logged the work's line in the failed entry, which names a refusal's outcome, and reason
    // what FAILURE carries into failed.
    it.each<{
      what: string;
      settle: (answer: Answers<FailingWork>) => Promise<AnswerOf<FailingWork>>;
      text: string;
      logged: string;
      reason: string;
    }>([
      {
        what: "a refusal",
        settle: (answer) => answerAfter(10, answer.refused),
        text: "Rejected: no route",
        logged: "Rejected(refused): no route",
        reason: "no route",
      },
      {
        what: "a rejection",
        settle: async () => {
          await sleep(10);
          throw new Error("async boom");
        },
        text: "Error: async boom",
        logged: "Error: async boom",
        reason: "async boom",
      },
      {
        what: "a rejection with no string form",
        settle: async () => {
          await sleep(10);
          throw new ToStringThrows("boom");
        },
        text: "Error: a thrown value with no string form",
        logged: "Error: a thrown value with no string form",
        reason: "a thrown value with no string form",
      },
      {
        what: "a synchronous throw",
        settle: () => {
          throw new Error("sync boom");
        },
        text: "Error: sync boom",
        logged: "Error: sync boom",
        reason: "sync boom",
      },
    ])("a declared work that settles to $what takes the node to failed, whose FAILURE reducer, when its variant has one, gets the refusal's reason; done() gives the refusal, and the failed entry the work's handler result", async ({
      settle,
      text,
      logged,
      reason,
    }) => {
      for (const withReducer of [true, false]) {
        const label = withReducer ? "with a FAILURE reducer" : "without one";
        const job = failingJob();
        defineFlow(job.idle, {
          signals: { start: (s) => StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s)) },
        });
        if (withReducer) {
          defineFlow(job.failed, { outcomes: { [FAILURE]: (s, failure) => ({ ...s, reason: failure.reason }) } });
        }
        const target = { job: { n: 0 } };
        const entries: StateFlowLogEntry[] = [];
        applyFlow(target, [job], (sm) => sm.addHandler(job.done.handlers.work, (_args, { answer }) => settle(answer)), {
          logHandlers: [(entry) => entries.push(entry)],
        });

        const r = dispatch(target, start());
        expect(r.kind, label).toBe(ResultKind.InTransition);
        await vi.advanceTimersByTimeAsync(10);
        const outcome = await r.done();

        expect(String(outcome), label).toBe(text);
        const typed = target as unknown as { job: InstanceOf<typeof job> };
        expect(stateVar(typed.job), label).toBe(job.failed);
        expect(typed.job.reason, label).toBe(withReducer ? reason : undefined);
        await flush();
        expect(
          entries.map((e) => e.transition),
          label,
        ).toEqual(["temp", "failed"]);
        expect(entries[1].handlerResults, label).toContainEqual(
          expect.objectContaining({ type: "transition", handlerName: "job.done.work", result: logged }),
        );
      }
    });

    // A stand-in is untyped, so nothing refuses these returns before the engine does.
    it.each([
      {
        what: "no promise",
        standIn: () => HandlerResult.ok(),
        text: "StateFlowError: Transition handler 'job.done.work' returned no promise [SF052] Make the transition handler async, or return a promise of its HandlerResult.",
        reason:
          "Transition handler 'job.done.work' returned no promise [SF052] Make the transition handler async, or return a promise of its HandlerResult.",
      },
      {
        what: "a return whose then throws when it is read",
        standIn: () => ({
          // biome-ignore lint/suspicious/noThenProperty: the case is a return whose `then` throws when the engine checks whether it is a promise.
          get then() {
            throw new Error("then getter boom");
          },
        }),
        text: "Error: then getter boom",
        reason: "then getter boom",
      },
      {
        what: "a promise of a value that is no outcome",
        standIn: async () => 42,
        text: "StateFlowError: Handler 'job.done.work' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
        reason:
          "Handler 'job.done.work' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
      },
      {
        // A result of the engine's own kinds is no outcome either.
        what: "a promise of a pending result",
        standIn: async () => Verdict.pending(Promise.resolve(Verdict.ok())),
        text: "StateFlowError: Handler 'job.done.work' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
        reason:
          "Handler 'job.done.work' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
      },
      {
        // The engine reads no prototype to tell an outcome: the value is simply no outcome.
        what: "a promise of a value whose prototype throws when it is read",
        standIn: async () =>
          new Proxy(
            {},
            {
              getPrototypeOf() {
                throw new Error("proto boom");
              },
            },
          ),
        text: "StateFlowError: Handler 'job.done.work' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
        reason:
          "Handler 'job.done.work' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
      },
    ])("a stand-in work that returns $what takes the node to failed, whose FAILURE reducer, when its variant has one, gets the refusal's reason; done() gives the refusal, and the failed entry the work's handler result", async ({
      standIn,
      text,
      reason,
    }) => {
      for (const withReducer of [true, false]) {
        const label = withReducer ? "with a FAILURE reducer" : "without one";
        const job = failingJob();
        defineFlow(job.idle, {
          signals: { start: (s) => StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s)) },
        });
        if (withReducer) {
          defineFlow(job.failed, { outcomes: { [FAILURE]: (s, failure) => ({ ...s, reason: failure.reason }) } });
        }
        const target = { job: { n: 0 } };
        const entries: StateFlowLogEntry[] = [];
        applyFlow(target, [job], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
        using _standIns = replaceHandlers(target, () => standIn);

        const r = dispatch(target, start());
        expect(r.kind, label).toBe(ResultKind.InTransition);
        await vi.advanceTimersByTimeAsync(10);
        const outcome = await r.done();

        expect(String(outcome), label).toBe(text);
        const typed = target as unknown as { job: InstanceOf<typeof job> };
        expect(stateVar(typed.job), label).toBe(job.failed);
        expect(typed.job.reason, label).toBe(withReducer ? reason : undefined);
        await flush();
        expect(
          entries.map((e) => e.transition),
          label,
        ).toEqual(["temp", "failed"]);
        expect(entries[1].handlerResults, label).toContainEqual(
          expect.objectContaining({ type: "transition", handlerName: "job.done.work", result: text }),
        );
      }
    });

    // What only an added transition handler gives: a HandlerResult.error, and a value whose prototype throws while
    // the engine reads it to tell a HandlerResult.
    it.each([
      ["an Error", () => settling(10, () => HandlerResult.error(new Error("broken")))(), "Error: broken", "broken"],
      [
        "a value whose prototype throws when it is checked",
        async () =>
          new Proxy(
            {},
            {
              getPrototypeOf() {
                throw new Error("proto boom");
              },
            },
          ),
        "Error: proto boom",
        "proto boom",
      ],
    ])("an added work that settles to %s takes the node to failed, whose FAILURE reducer, when its variant has one, gets the refusal's reason; done() gives the refusal, and the failed entry the work's handler result", async (_what, settle, text, reason) => {
      for (const withReducer of [true, false]) {
        const label = withReducer ? "with a FAILURE reducer" : "without one";
        const job = defineState<{ n: number; reason?: string }>()
          .name("job")
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("running")
          .variant("done", { async: true })
          .variant("failed")
          .build();
        defineFlow(job.idle, {
          start: (s) => StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s)),
        });
        if (withReducer) {
          defineFlow(job.failed, {}, { [FAILURE]: (s, failure) => ({ ...s, reason: failure.reason }) });
        }
        const target = { job: { n: 0 } };
        const entries: StateFlowLogEntry[] = [];
        // The cases break the handler type on purpose, hence the cast.
        applyFlow(
          target,
          [job],
          (sm) => sm.addTransitionHandler(job.done, Object.defineProperty(settle, "name", { value: "work" }) as never),
          { logHandlers: [(entry) => entries.push(entry)] },
        );

        const r = dispatch(target, start());
        expect(r.kind, label).toBe(ResultKind.InTransition);
        await vi.advanceTimersByTimeAsync(10);
        const outcome = await r.done();

        expect(String(outcome), label).toBe(text);
        const typed = target as unknown as { job: InstanceOf<typeof job> };
        expect(stateVar(typed.job), label).toBe(job.failed);
        expect(typed.job.reason, label).toBe(withReducer ? reason : undefined);
        await flush();
        expect(
          entries.map((e) => e.transition),
          label,
        ).toEqual(["temp", "failed"]);
        expect(entries[1].handlerResults, label).toContainEqual(
          expect.objectContaining({ type: "transition", handlerName: "work", result: text }),
        );
      }
    });

    // A context is an adder's argument: a declared handler is named by its declaration.
    it("a context whose name cannot be read is refused when the handler is registered, before any transition", () => {
      const unnamed = {
        get [Symbol.toStringTag](): string {
          throw new Error("no name");
        },
      };
      const job = defineJob(jobShape());

      expect(() =>
        make(job, (sm) => sm.addTransitionHandler(job.done, async () => HandlerResult.ok(), unnamed)),
      ).toThrow("no name");
    });

    // Each handler that can refuse the end step after the work's ok: temp's exit, next's enter, and the update of
    // a part at a key that temp and next both hold. failed shares temp's part, which the committed job holds, so the
    // failed step updates nothing. The failed end leaves temp too, so it calls temp's exit again: a refusing exit
    // refuses there a second time, and the failed end, which commits anyway, adds that refusal to the outcome as an
    // Error (an Error over a Rejected, two Errors as one).
    it.each([
      [
        "exit",
        "Rejected",
        "Rejected(cannotLeave): end refuses",
        "StateFlowError: end refuses [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal.",
      ],
      ["exit", "throw", "Error: end boom", "AggregateError: end boom; end boom"],
      ["enter", "Rejected", "Rejected(cannotArrive): end refuses", "Rejected: end refuses"],
      ["enter", "throw", "Error: end boom", "Error: end boom"],
      ["update", "Rejected", "Rejected(cannotTouch): end refuses", "Rejected: end refuses"],
      ["update", "throw", "Error: end boom", "Error: end boom"],
    ] as const)("the end step refused by an %s handler (%s) goes to failed, whose step exits temp again", async (kind, failure, text, outcomeText) => {
      const arrive = {
        on: "enter",
        args: () => ({}),
        outcomes: { arrived: ok(), cannotArrive: rejected("end refuses") },
      } as const;
      const kept = part.items().with("k", part.a({ v: 0 }));
      const job = defineJobReducer(
        jobShape({
          running: {
            leave: { on: "exit", args: () => ({}), outcomes: { left: ok(), cannotLeave: rejected("end refuses") } },
          },
          done: { work, arrive },
          failed: { arrive },
        }),
        (job, s) =>
          StateResult.transition(
            job.done({ n: s.n + 1, parts: part.items().with("k", part.a({ v: 1 })) }),
            job.running({ n: s.n, parts: kept }),
            job.failed({ n: s.n, parts: kept }),
          ),
      );
      const calls: string[] = [];
      /** The refusing handler's answer: its Rejected outcome, `refusal()`, or a throw, as the case says. */
      const refuse = <T>(refusal: () => T): T => {
        if (failure === "throw") {
          throw new Error("end boom");
        }
        return refusal();
      };
      const entries: StateFlowLogEntry[] = [];
      const target = { job: { n: 0, parts: kept } };
      applyFlow(
        target,
        [job],
        (sm) => {
          sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.worked));
          sm.addHandler(job.running.handlers.leave, (_args, { answer }) => {
            calls.push("exit running");
            return kind === "exit" ? refuse(answer.cannotLeave) : answer.left();
          });
          sm.addHandler(job.done.handlers.arrive, (_args, { answer }) => {
            calls.push("enter done");
            return kind === "enter" ? refuse(answer.cannotArrive) : answer.arrived();
          });
          sm.addHandler(part.a.handlers.touch, (_args, { answer }) => {
            calls.push("update part");
            return kind === "update" ? refuse(answer.cannotTouch) : answer.touched();
          });
          sm.addHandler(job.failed.handlers.arrive, (_args, { answer }) => {
            calls.push("enter failed");
            return answer.arrived();
          });
          sm.addHandler(part.a.handlers.arrive, (_args, { answer }) => answer.partArrived());
          sm.addHandler(part.b.handlers.load, async (_args, { answer }) => answer.loaded());
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const t = target as unknown as Target;

      const r = dispatch(t, start());
      await vi.advanceTimersByTimeAsync(10);
      const outcome = await r.done();

      expect(String(outcome)).toBe(outcomeText);
      expect(String(t.job)).toBe("job.failed(n=0)");

      // The refused phase stops the end step; the failed end exits temp again and enters failed.
      const refusedStep = {
        exit: ["exit running"],
        update: ["exit running", "update part"],
        enter: ["exit running", "update part", "enter done"],
      }[kind];
      expect(calls).toEqual([...refusedStep, "exit running", "enter failed"]);

      // Nothing is pending: a bare dispatch would throw while a transition is.
      expect(dispatch(t, reset()).kind).toBe(ResultKind.OK);
      await flush();
      expect(entries[1]).toMatchObject({ transition: "failed", finalResult: outcomeText });
      expect(entries[1].handlerResults).toContainEqual(expect.objectContaining({ type: kind, result: text }));
    });

    it("a refused end step that exited the node, whose temp and failed are both its committed instance: the failed end gives it no call and folds no FAILURE, so the node keeps that instance and its exit stays done; the end's entry is marked failed", async () => {
      const job = jobShape({
        idle: recorded,
        done: {
          work,
          attach: {
            on: "enter",
            args: (s: JobProps) => ({ s }),
            outcomes: { cannotAttach: rejected("cannot attach") },
          },
        },
      });
      const failure = vi.fn((s: { n: number }) => s);
      defineFlow(job.idle, {
        signals: {
          start: (s, _signal, ctx) => StateResult.transition(job.done({ n: s.n + 1 }), job(ctx), job(ctx)),
        },
        outcomes: { [FAILURE]: failure },
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const t = make(
        job,
        (sm) => {
          sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.worked));
          recordOn(sm, job.idle.handlers, calls);
          sm.addHandler(job.done.handlers.attach, ({ s }, { answer }) => {
            calls.push(`enter ${String(s)}`);
            return answer.cannotAttach();
          });
        },
        entries,
      );
      const before = t.job;

      const r = dispatch(t, start());
      await vi.advanceTimersByTimeAsync(10);

      expect(String(await r.done())).toBe("Rejected: cannot attach");
      expect(t.job).toBe(before);
      expect(failure).not.toHaveBeenCalled();
      expect(calls).toEqual(["exit job.idle(n=0)", "enter job.done(n=1)"]);
      await flush();
      expect(entries.map((e) => [e.transition, e.finalResult])).toEqual([
        ["temp", "InTransition"],
        ["failed", "Rejected: cannot attach"],
      ]);
    });

    it("an ok outcome with data of the work that does not fold takes the node to failed without the end step", async () => {
      const job = defineState<{ n: number }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done", {
          async: true,
          handlers: {
            load: { on: "transition", args: () => ({}), outcomes: { loaded: ok<{ size: number }>() } },
            show: { on: "enter", args: () => ({}), outcomes: { shown: ok() } },
          },
        })
        .variant("failed")
        .build();
      defineFlow(job.idle, {
        signals: { start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)) },
      });
      defineFlow(job.done, {
        outcomes: {
          loaded: () => {
            throw new Error("reducer broke");
          },
        },
      });
      let entered = 0;
      const target = { job: { n: 0 } };
      applyFlow(target, [job], (sm) => {
        sm.addHandler(job.done.handlers.load, async (_args, { answer }) => answer.loaded({ size: 1 }));
        sm.addHandler(job.done.handlers.show, (_args, { answer }) => {
          entered += 1;
          return answer.shown();
        });
      });

      const r = dispatch(target, start());
      const outcome = await r.done();

      expect(String(outcome)).toBe("Error: reducer broke");
      expect(String(target.job)).toBe("job.failed(n=0)");
      expect(entered).toBe(0);
    });

    it("a next or a failed that holds a nested state temp does not have puts it in at the end: next's part enters with its transition handler as the work, and when that refuses, failed's part enters", async () => {
      for (const refuses of [false, true]) {
        const job = defineJobReducer(jobShape(), (job, s) =>
          StateResult.transition(
            job.done({ n: s.n + 1, parts: part.items().with("k", part.b({ v: 1 })) }),
            job.running({ n: s.n }),
            job.failed({ n: s.n, parts: part.items().with("e", part.a({ v: 9 })) }),
          ),
        );
        const calls: string[] = [];
        const t = make(job, (sm) => {
          sm.addHandler(part.b.handlers.load, async ({ key }, { answer }) => {
            calls.push(`work ${String(key)}`);
            return refuses ? answer.noPart() : answer.loaded();
          });
          sm.addHandler(part.a.handlers.arrive, ({ part: p, key }, { answer }) => {
            calls.push(`enter ${String(p)} at ${String(key)} from ${String(t.job.parts?.get(key as string))}`);
            return answer.partArrived();
          });
        });

        const outcome = await dispatch(t, start()).done();

        const parts = (t.job.parts as Parts).entries();
        if (refuses) {
          expect(String(outcome)).toBe("Rejected: no part");
          expect(stateVar(t.job)).toBe(job.failed);
          expect([...parts].map(([key, p]) => `${key}=${String(p)}`)).toEqual(["e=part.a(v=9)"]);
          expect(calls).toEqual(["work k", "enter part.a(v=9) at e from undefined"]);
        } else {
          expect(String(outcome)).toBe("OK");
          expect(stateVar(t.job)).toBe(job.done);
          expect([...parts].map(([key, p]) => `${key}=${String(p)}`)).toEqual(["k=part.b(v=1)"]);
          expect(calls).toEqual(["work k"]);
        }
      }
    });

    it("builds on what the temp step committed: folds there survive, below the declaring node and in another state; the end changes only the declaring node", async () => {
      const tag = defineState<{ label: string }>()
        .name("tag")
        .variant("blank", { initial: true })
        .variant("set", {
          handlers: {
            mark: { on: "enter", args: () => ({}), outcomes: { labeled: ok<{ label: string }>() } },
          },
        })
        .build();
      defineFlow(tag.set, { outcomes: { labeled: (t, { label }) => ({ ...t, label }) } });
      const job = defineState<{ n: number; tag: InstanceOf<typeof tag> }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done", {
          async: true,
          handlers: {
            work: { on: "transition", args: () => ({}), outcomes: { worked: ok(), refused: rejected("no") } },
          },
        })
        .variant("failed")
        .build();

      // next and temp share the new tag, which enters in the temp step. failed keeps the committed tag.
      defineFlow(job.idle, {
        signals: {
          start: (s) => {
            const tagged = { ...s, tag: tag.set({ label: "" }) };
            return StateResult.transition(job.done({ ...tagged, n: s.n + 1 }), job.running(tagged), job.failed(s));
          },
        },
      });
      const cache = defineState<{ hits: number }>()
        .name("cache")
        .signals({ start })
        .variant("cold", { initial: true })
        .variant("warm", {
          handlers: { count: { on: "enter", args: () => ({}), outcomes: { counted: ok<{ hits: number }>() } } },
        })
        .build();
      defineFlow(cache.cold, { signals: { start: (c) => cache.warm(c) } });
      defineFlow(cache.warm, { outcomes: { counted: (c, { hits }) => ({ ...c, hits }) } });
      const quiet = defineState<{ n: number }>().name("quiet").variant("x", { initial: true }).build();
      for (const succeeds of [true, false]) {
        const target = {
          job: { n: 0, tag: tag.blank({ label: "" }) },
          cache: { hits: 0 },
          quiet: { n: 0 },
        };
        applyFlow(target, [job, cache, quiet], (sm) => {
          sm.addHandler(tag.set.handlers.mark, (_args, { answer }) => answer.labeled({ label: "temp" }));
          sm.addHandler(cache.warm.handlers.count, (_args, { answer }) => answer.counted({ hits: 7 }));
          sm.addHandler(job.done.handlers.work, (_args, { answer }) =>
            answerAfter(10, () => (succeeds ? answer.worked() : answer.refused())),
          );
        });
        const typed = target as unknown as {
          job: InstanceOf<typeof job>;
          cache: InstanceOf<typeof cache>;
          quiet: InstanceOf<typeof quiet>;
        };
        const quietBefore = typed.quiet;

        const r = dispatch(target, start());
        const cacheAtTemp = typed.cache;
        expect(String(typed.job.tag)).toBe("tag.set(label=temp)");
        await vi.advanceTimersByTimeAsync(10);
        await r.done();

        expect(stateVar(typed.job)).toBe(succeeds ? job.done : job.failed);
        expect(String(typed.job.tag)).toBe(succeeds ? "tag.set(label=temp)" : "tag.blank(label=)");
        expect(typed.cache).toBe(cacheAtTemp);
        expect(typed.cache.hits).toBe(7);
        expect(typed.quiet).toBe(quietBefore);
      }
    });

    it("a parent whose parser throws after its first construction still commits a transition's end and its failed end: the engine's rebuilds run no parser", async () => {
      const job = defineWorkingJob();
      let parsed = 0;
      const strict = defineState<{ job: InstanceOf<typeof job> }>()
        .name("strict")
        .variant("x", { initial: true })
        .parser((p) => {
          parsed += 1;
          if (parsed > 1) {
            throw new Error("parsed twice");
          }
          return { ...(p as { job: InstanceOf<typeof job> }) };
        })
        .build();
      let refuse = false;
      const target = { strict: { job: job.idle({ n: 0 }) } };
      applyFlow(target, [strict], (sm) =>
        sm.addHandler(job.done.handlers.work, async (_args, { answer }) =>
          refuse ? answer.refused() : answer.worked(),
        ),
      );

      expect((await dispatch(target, start()).done()).kind).toBe(ResultKind.OK);
      expect(String(target.strict)).toBe("strict.x(job=job.done(n=1))");
      dispatch(target, reset());
      refuse = true;
      expect((await dispatch(target, start()).done()).kind).toBe(ResultKind.Rejected);

      expect(String(target.strict)).toBe("strict.x(job=job.failed(n=0))");
      expect(parsed).toBe(1);
    });

    it("temp's exit handler gets temp when the failed end commits, and failed's enter handler gets failed while the target still holds temp", async () => {
      const job = defineJob(
        jobShape({
          running: { leave: recorded.leave },
          done: { work },
          failed: { arrive: recorded.arrive },
        }),
      );
      const calls: Array<[string, unknown, unknown]> = [];
      const t = make(job, (sm) => {
        sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.refused));
        sm.addHandler(job.running.handlers.leave, ({ s }, { answer }) => {
          calls.push(["exit running", s, t.job]);
          return answer.left();
        });
        sm.addHandler(job.failed.handlers.arrive, ({ s }, { answer }) => {
          calls.push(["enter failed", s, t.job]);
          return answer.arrived();
        });
      });

      const r = dispatch(t, start());
      const temp = t.job;
      await vi.advanceTimersByTimeAsync(10);
      await r.done();

      expect(calls.map(([label]) => label)).toEqual(["exit running", "enter failed"]);
      expect(calls[0][1]).toBe(temp);
      expect(calls[0][2]).toBe(temp);
      expect(calls[1][1]).toBe(t.job);
      expect(calls[1][2]).toBe(temp);
    });

    it.each([
      { end: "the work's ok", workMs: 100, endsAt: 100, kind: ResultKind.OK },
      { end: "the timeout", workMs: 1000, endsAt: 300, kind: ResultKind.Error },
      {
        end: "an accepted abort",
        workMs: 1000,
        endsAt: 50,
        kind: ResultKind.Rejected,
        cut: (t: Target) => dispatch(t, reset(), { abort: true }),
      },
      { end: "disposeFlow", workMs: 1000, endsAt: 50, kind: ResultKind.Error, cut: (t: Target) => disposeFlow(t) },
    ])("done() after $end spans the transition: startedAt is the dispatch, finishedAt the end", async ({
      workMs,
      endsAt,
      kind,
      cut,
    }) => {
      const job = defineJob(
        jobShape({
          done: {
            work: { on: "transition", args: () => ({}), outcomes: { worked: ok(), cutOff: ignored("cut off") } },
          },
        }),
        { timeoutMs: 300 },
      );
      // An abort reducer of temp's variant.
      defineFlow(job.running, { signals: { reset: () => job.idle({ n: 0 }) } });
      const t = make(job, (sm) =>
        sm.addHandler(job.done.handlers.work, (_args, { answer, signal }) =>
          // Answers at once when aborted, so an accepted abort's wait ends at once.
          answerOrAbort(workMs, signal, answer.worked, answer.cutOff),
        ),
      );

      const t0 = Date.now();
      const r = dispatch(t, start());
      await vi.advanceTimersByTimeAsync(endsAt);
      cut?.(t);
      const outcome = await r.done();

      expect(outcome.kind).toBe(kind);
      expect([outcome.startedAt - t0, outcome.finishedAt - t0]).toEqual([0, endsAt]);
    });
  });

  describe("the end always has a failed", () => {
    // How the end fails, done()'s result, and the kind, reason and outcome that FAILURE carries into failed: the
    // outcome is the name of a declared handler's refusing outcome, and absent for any other failure.
    it.each([
      {
        what: "the work refuses",
        how: "refuse",
        text: "Rejected: no route",
        kind: "rejected",
        reason: "no route",
        outcomeName: "refused",
      },
      {
        what: "the work throws",
        how: "throw",
        text: "Error: work boom",
        kind: "error",
        reason: "work boom",
        outcomeName: undefined,
      },
      {
        what: "the work outlasts its timeout",
        how: "timeout",
        text: "TransitionAborted: job did not reach job.done within 100 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
        kind: "timeout",
        reason:
          "job did not reach job.done within 100 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
        outcomeName: undefined,
      },
      {
        what: "an ok outcome of the work with data does not fold",
        how: "fold",
        text: "Error: fold boom",
        kind: "error",
        reason: "fold boom",
        outcomeName: undefined,
      },
      {
        what: "the end step is refused",
        how: "end",
        text: "Rejected: cannot attach",
        kind: "rejected",
        reason: "cannot attach",
        outcomeName: "cannotAttach",
      },
      {
        what: "two handlers of the end step fail",
        how: "twice",
        text: "AggregateError: cannot attach; no screen",
        kind: "error",
        reason: "cannot attach; no screen",
        outcomeName: undefined,
      },
    ] as const)("$what: the node ends in the failed its reducer declared, and FAILURE gives it the failure's kind, reason and error, merged", async ({
      how,
      text,
      kind,
      reason,
      outcomeName,
    }) => {
      const job = defineState<{ n: number; reason?: string }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", {
          async: true,
          handlers: {
            work: {
              on: "transition",
              args: () => ({}),
              outcomes: { worked: ok(), loaded: ok<{ n: number }>(), refused: rejected("no route") },
            },
            attach: {
              on: "enter",
              args: () => ({}),
              outcomes: { attached: ok(), cannotAttach: rejected("cannot attach") },
            },
            show: { on: "enter", args: () => ({}), outcomes: { shown: ok() } },
          },
        })
        .variant("failed")
        .build();
      const seen: Array<{ reason?: string; error?: unknown }> = [];
      defineFlow(job.idle, {
        signals: {
          start: (s) =>
            StateResult.transition(job.done({ n: s.n + 1 }), job.running(s), job.failed(s), { timeoutMs: 100 }),
        },
      });
      defineFlow(job.done, {
        outcomes: {
          loaded: () => {
            throw new Error("fold boom");
          },
        },
      });
      defineFlow(job.failed, {
        outcomes: {
          [FAILURE]: (s, failure) => {
            seen.push(failure);
            return { ...s, reason: failure.reason };
          },
        },
      });
      const target = { job: { n: 0 } };
      applyFlow(target, [job], (sm) => {
        sm.addHandler(job.done.handlers.work, async (_args, { answer }) => {
          if (how === "refuse") {
            return answer.refused();
          }
          if (how === "throw") {
            throw new Error("work boom");
          }
          if (how === "timeout") {
            return never();
          }
          return how === "fold" ? answer.loaded({ n: 1 }) : answer.worked();
        });
        // Reached only when the work succeeded and its outcome folded.
        sm.addHandler(job.done.handlers.attach, (_args, { answer }) => {
          if (how === "twice") {
            throw new Error("cannot attach");
          }
          return answer.cannotAttach();
        });
        sm.addHandler(job.done.handlers.show, (_args, { answer }) => {
          if (how === "twice") {
            throw new Error("no screen");
          }
          return answer.shown();
        });
      });
      const typed = target as unknown as { job: InstanceOf<typeof job> };

      const r = dispatch(target, start());
      await vi.advanceTimersByTimeAsync(100);
      const outcome = await r.done();

      expect(String(outcome)).toBe(text);
      expect(stateVar(typed.job)).toBe(job.failed);
      expect(typed.job.reason).toBe(reason);
      // A Rejected carries no error: its null is an absent error in FAILURE's data. Any other error is the result's
      // own, not a copy.
      expect(seen).toEqual([{ kind, reason, error: outcome.error ?? undefined, outcome: outcomeName }]);
      expect(seen[0]?.error).toBe(outcome.error ?? undefined);
    });

    it("through a temp of the node's own variant, a failed of that variant is an update, with no exit or enter", async () => {
      const go = defineSignal("go");
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .variant("off", { initial: true })
        .variant("on", {
          async: true,
          handlers: {
            warm: { on: "transition", args: () => ({}), outcomes: { noPower: rejected("no power") } },
          },
        })
        .build();
      const job = defineState<{ n: number; lamp: InstanceOf<typeof lamp> }>()
        .name("job")
        .signals({ go })
        .variant("active", {
          initial: true,
          // Each gets the instance it runs for, so the update runs for every new one.
          handlers: {
            enter: { on: "enter", args: (s) => ({ s }), outcomes: { entered: ok() } },
            exit: { on: "exit", args: (s) => ({ s }), outcomes: { exited: ok() } },
            update: { on: "update", args: (s) => ({ s }), outcomes: { updated: ok() } },
          },
        })
        .build();
      // temp and failed change only props; the work is the lamp's entry into on.
      defineFlow(job.active, {
        signals: {
          go: (s) =>
            StateResult.transition(
              job.active({ ...s, lamp: lamp.on(s.lamp) }),
              job.active({ ...s, n: 1 }),
              job.active(s),
            ),
        },
      });
      const calls: string[] = [];
      const target = { job: { n: 0, lamp: lamp.off({ watts: 5 }) } };
      applyFlow(target, [job], (sm) => {
        sm.addHandler(lamp.on.handlers.warm, (_args, { answer }) => answerAfter(10, answer.noPower));
        sm.addHandler(job.active.handlers.enter, ({ s }, { answer }) => {
          calls.push(`enter ${String(s)}`);
          return answer.entered();
        });
        sm.addHandler(job.active.handlers.exit, ({ s }, { answer }) => {
          calls.push(`exit ${String(s)}`);
          return answer.exited();
        });
        sm.addHandler(job.active.handlers.update, ({ s }, { answer }) => {
          calls.push(`update ${String(s)}`);
          return answer.updated();
        });
      });

      const r = dispatch(target, go());
      await vi.advanceTimersByTimeAsync(10);

      expect(String(await r.done())).toBe("Rejected: no power");
      expect(String(target.job)).toBe("job.active(n=0 lamp=lamp.off(watts=5))");
      expect(calls).toEqual([
        "update job.active(n=1 lamp=lamp.off(watts=5))",
        "update job.active(n=0 lamp=lamp.off(watts=5))",
      ]);
    });
  });

  describe("transitional variants", () => {
    /** A slot holding a producer, which can be creating (transitional), active or failed; active's transition handler
     * create is its work. */
    function defineSlot() {
      const producer = defineState<{ id: string }>()
        .name("producer")
        .variant("idle", { initial: true })
        .variant("creating", { transitional: true })
        .variant("active", {
          async: true,
          handlers: { create: { on: "transition", args: () => ({}), outcomes: { created: ok() } } },
        })
        .variant("failed")
        .build();
      const slot = defineState<{ producer: InstanceOf<typeof producer> }>()
        .name("slot")
        .signals({ start })
        .variant("empty", { initial: true })
        .variant("busy")
        .build();
      return { producer, slot };
    }

    it("a reducer's answer into one, as next or as failed, at any depth, is an Error when the reducer returns, and nothing commits", () => {
      const reducers = {
        "ok's next": ({ producer, slot }: ReturnType<typeof defineSlot>) =>
          defineFlow(slot.empty, { signals: { start: (s) => slot.busy({ producer: producer.creating(s.producer) }) } }),
        "ok's failed": ({ producer, slot }: ReturnType<typeof defineSlot>) =>
          defineFlow(slot.empty, {
            signals: {
              start: (s) => StateResult.ok(slot.busy(s), slot.busy({ producer: producer.creating(s.producer) })),
            },
          }),
        "a transition's next": ({ producer, slot }: ReturnType<typeof defineSlot>) =>
          defineFlow(slot.empty, {
            signals: {
              start: (s) =>
                StateResult.transition(
                  slot.busy({ producer: producer.creating(s.producer) }),
                  slot.busy(s),
                  slot.empty(s),
                ),
            },
          }),
        "a transition's failed": ({ producer, slot }: ReturnType<typeof defineSlot>) =>
          defineFlow(slot.empty, {
            signals: {
              start: (s) =>
                StateResult.transition(
                  slot.busy({ producer: producer.active(s.producer) }),
                  slot.busy(s),
                  slot.busy({ producer: producer.creating(s.producer) }),
                ),
            },
          }),
      };
      for (const [label, define] of Object.entries(reducers)) {
        const made = defineSlot();
        define(made);
        const target = { slot: { producer: made.producer.idle({ id: "p" }) } };
        // Never runs, but the first send checks that every declared handler is set.
        applyFlow(target, [made.slot], (sm) =>
          sm.addHandler(made.producer.active.handlers.create, async (_args, { answer }) => answer.created()),
        );
        const before = target.slot;

        const r = dispatch(target, start());

        expect(r.kind, label).toBe(ResultKind.Error);
        expect(String(r.error), label).toContain("slot.producer");
        expect(String(r.error), label).toContain("transitional");
        expect(target.slot, label).toBe(before);
      }
    });

    it("as temp it commits, at the top level or inside temp; an ordinary variant may be temp too", async () => {
      const { producer, slot } = defineSlot();
      defineFlow(slot.empty, {
        signals: {
          start: (s) =>
            StateResult.transition(
              slot.busy({ producer: producer.active(s.producer) }),
              slot.busy({ producer: producer.creating(s.producer) }),
              slot.empty(s),
            ),
        },
      });
      const target = { slot: { producer: producer.idle({ id: "p" }) } };
      applyFlow(target, [slot], (sm) =>
        sm.addHandler(producer.active.handlers.create, (_args, { answer }) => answerAfter(10, answer.created)),
      );
      const typed = target as unknown as { slot: InstanceOf<typeof slot> };

      const r = dispatch(target, start());

      expect(r.kind).toBe(ResultKind.InTransition);
      // The ordinary busy is temp, and holds the transitional creating.
      expect(String(typed.slot)).toBe("slot.busy(producer=producer.creating(id=p))");
      await vi.advanceTimersByTimeAsync(10);
      expect((await r.done()).kind).toBe(ResultKind.OK);
      expect(String(typed.slot)).toBe("slot.busy(producer=producer.active(id=p))");
    });

    it("applyFlow refuses an initial snapshot that holds one", () => {
      const { producer, slot } = defineSlot();

      expect(() => applyFlow({ slot: { producer: producer.creating({ id: "p" }) } }, [slot], () => {})).toThrow(
        "slot.producer starts in a transitional variant, which commits only as the temp of a declared transition",
      );
    });
  });

  describe("an asynchronous variant is entered only as a transition's next", () => {
    /**
     * A lamp whose on is asynchronous, in a panel whose lit and done are asynchronous; the panel has no reducers.
     * lamp.on and panel.lit declare the handlers `handlers` gives.
     */
    function definePanel<L extends HandlerSpecs = NoHandlers, P extends HandlerSpecs = NoHandlers>(
      handlers: { lampOn?: L; panelLit?: P } = {},
    ) {
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .variant("off", { initial: true })
        .variant("on", { async: true, handlers: handlers.lampOn })
        .build();
      const panel = defineState<{ lamp: InstanceOf<typeof lamp> }>()
        .name("panel")
        .signals({ start, bump })
        .variant("idle", { initial: true })
        .variant("lit", { async: true, handlers: handlers.panelLit })
        .variant("busy")
        .variant("done", { async: true })
        .variant("broken")
        .build();
      return { lamp, panel };
    }
    type Panel = ReturnType<typeof definePanel>;
    type PanelTarget = { panel: InstanceOf<Panel["panel"]> };

    function makePanel({ lamp, panel }: Panel, init: (sm: StateManager) => void = () => {}): PanelTarget {
      const target = { panel: { lamp: lamp.off({ watts: 5 }) } };
      applyFlow(target, [panel], init);
      return target as unknown as PanelTarget;
    }

    it("an ok answer that enters one, at the top level or by a nested state, is an Error naming the path and the variant; the mark decides, whatever handlers are declared, set or stood in for", () => {
      const answers: Array<[string, (made: Panel) => void]> = [
        ["panel enters panel.lit", ({ panel }) => defineFlow(panel.idle, { signals: { start: (p) => panel.lit(p) } })],
        [
          "panel.lamp enters lamp.on",
          ({ lamp, panel }) =>
            defineFlow(panel.idle, { signals: { start: (p) => panel.busy({ lamp: lamp.on(p.lamp) }) } }),
        ],
      ];
      for (const [entered, define] of answers) {
        for (const setting of ["none declared", "declared and set", "stood in for", "set and stood in for"] as const) {
          const declared = definePanel({
            lampOn: { warm: { on: "transition", args: () => ({}), outcomes: { warmed: ok() } } },
            panelLit: { light: { on: "transition", args: () => ({}), outcomes: { lit: ok() } } },
          });
          const made = setting === "none declared" ? definePanel() : declared;
          define(made);
          const t = makePanel(made, (sm) => {
            if (setting === "declared and set" || setting === "set and stood in for") {
              sm.addHandler(declared.panel.lit.handlers.light, async (_args, { answer }) => answer.lit());
              sm.addHandler(declared.lamp.on.handlers.warm, async (_args, { answer }) => answer.warmed());
            }
          });
          // The stand-in never runs: the reducer's answer is an Error before any handler is called.
          using _standIns = setting.endsWith("stood in for") ? replaceHandlers(t, () => () => undefined) : undefined;
          const before = t.panel;

          const r = dispatch(t, start());

          const label = `${entered}, ${setting}`;
          expect(r.kind, label).toBe(ResultKind.Error);
          expect(r.error?.message, label).toBe(
            `${entered}, whose entry is asynchronous; declare a transition [SF024] Return StateResult.transition(next, temp, failed) to enter it.`,
          );
          expect(t.panel, label).toBe(before);
        }
      }
    });

    it("an ok answer that enters one two levels down is an Error naming that path", () => {
      const { lamp, panel } = definePanel();
      const rack = defineState<{ panel: InstanceOf<typeof panel> }>()
        .name("rack")
        .signals({ start })
        .variant("x", { initial: true })
        .build();
      defineFlow(rack.x, {
        signals: { start: (r) => rack.x({ panel: panel.busy({ lamp: lamp.on(r.panel.lamp) }) }) },
      });
      const target = { rack: { panel: panel.idle({ lamp: lamp.off({ watts: 5 }) }) } };
      applyFlow(target, [rack], () => {});
      const before = target.rack;

      const r = dispatch(target, start());

      expect(r.kind).toBe(ResultKind.Error);
      expect(r.error?.message).toBe(
        "rack.panel.lamp enters lamp.on, whose entry is asynchronous; declare a transition [SF024] Return StateResult.transition(next, temp, failed) to enter it.",
      );
      expect(target.rack).toBe(before);
    });

    it("an initial snapshot that holds one at any depth is an Error naming the path and the variant", () => {
      const { lamp, panel } = definePanel();
      const rack = defineState<{ panel: InstanceOf<typeof panel> }>()
        .name("rack")
        .variant("x", { initial: true })
        .build();

      expect(() => applyFlow({ panel: { lamp: lamp.on({ watts: 5 }) } }, [panel], () => {})).toThrow(
        "panel.lamp starts in lamp.on, whose entry is asynchronous; declare a transition into it",
      );
      expect(() =>
        applyFlow({ rack: { panel: panel.idle({ lamp: lamp.on({ watts: 5 }) }) } }, [rack], () => {}),
      ).toThrow("rack.panel.lamp starts in lamp.on, whose entry is asynchronous; declare a transition into it");
    });

    it("a temp that enters one, and a failed instance that would enter one, at the top level or by a nested state, are Errors when the reducer returns", () => {
      // Each case: its reducers, the signal it sends, and the message. A case with startFirst sends start before: a
      // transition into a variant that declares no transition handler has no work, so it commits at once and puts the
      // node where the case starts.
      type Case = { reducers: (made: Panel) => void; startFirst?: true; send: "start" | "bump"; message: string };
      const cases: Record<string, Case> = {
        "a temp": {
          reducers: ({ panel }) =>
            defineFlow(panel.idle, {
              signals: { start: (p) => StateResult.transition(panel.done(p), panel.lit(p), panel.idle(p)) },
            }),
          send: "start",
          message:
            "panel enters panel.lit, whose entry is asynchronous; declare a transition [SF024] Return StateResult.transition(next, temp, failed) to enter it.",
        },
        "a temp, nested": {
          reducers: ({ lamp, panel }) =>
            defineFlow(panel.idle, {
              signals: {
                start: (p) =>
                  StateResult.transition(panel.done(p), panel.busy({ lamp: lamp.on(p.lamp) }), panel.idle(p)),
              },
            }),
          send: "start",
          message:
            "panel.lamp enters lamp.on, whose entry is asynchronous; declare a transition [SF024] Return StateResult.transition(next, temp, failed) to enter it.",
        },
        "an ok answer's failed": {
          reducers: ({ panel }) =>
            defineFlow(panel.idle, { signals: { start: (p) => StateResult.ok(panel.busy(p), panel.lit(p)) } }),
          send: "start",
          message:
            "panel enters panel.lit, whose entry is asynchronous, in the failed step; declare a transition [SF025] Declare a failed whose variants are synchronous.",
        },
        "an ok answer's failed, nested": {
          reducers: ({ lamp, panel }) =>
            defineFlow(panel.idle, {
              signals: { start: (p) => StateResult.ok(panel.busy(p), panel.broken({ lamp: lamp.on(p.lamp) })) },
            }),
          send: "start",
          message:
            "panel.lamp enters lamp.on, whose entry is asynchronous, in the failed step; declare a transition [SF025] Declare a failed whose variants are synchronous.",
        },
        // From lit to a new instance of lit: for the failed step of a refused temp step that is an update, but the
        // failed end comes from busy, and enters lit with no transition handler running.
        "a transition's failed that enters an asynchronous variant from temp": {
          reducers: ({ panel }) => {
            defineFlow(panel.idle, {
              signals: { start: (p) => StateResult.transition(panel.lit(p), panel.busy(p), panel.idle(p)) },
            });
            defineFlow(panel.lit, {
              signals: { bump: (p) => StateResult.transition(panel.done(p), panel.busy(p), panel.lit(p)) },
            });
          },
          startFirst: true,
          send: "bump",
          message:
            "panel enters panel.lit, whose entry is asynchronous, at the failed end of the transition; declare a transition [SF025] Declare a failed whose variants are synchronous.",
        },
        // The lamp on, then a temp that turns it off and a failed that keeps the lamp's instance: the failed step of a
        // refused temp step keeps it with no call, but the failed end comes from temp's lamp, which is off.
        "a transition's failed, nested": {
          reducers: ({ lamp, panel }) => {
            defineFlow(panel.idle, {
              signals: {
                start: (p) =>
                  StateResult.transition(panel.busy({ lamp: lamp.on(p.lamp) }), panel.busy(p), panel.idle(p)),
              },
            });
            defineFlow(panel.busy, {
              signals: {
                bump: (p) =>
                  StateResult.transition(panel.done(p), panel.busy({ lamp: lamp.off(p.lamp) }), panel.busy(p)),
              },
            });
          },
          startFirst: true,
          send: "bump",
          message:
            "panel.lamp enters lamp.on, whose entry is asynchronous, at the failed end of the transition; declare a transition [SF025] Declare a failed whose variants are synchronous.",
        },
      };
      for (const [label, { reducers, startFirst, send, message }] of Object.entries(cases)) {
        const made = definePanel();
        reducers(made);
        const t = makePanel(made);
        if (startFirst) {
          expect(dispatch(t, start()).kind, label).toBe(ResultKind.OK);
        }
        const before = t.panel;

        const r = dispatch(t, send === "start" ? start() : bump());

        expect(r.kind, label).toBe(ResultKind.Error);
        expect(r.error?.message, label).toBe(message);
        expect(t.panel, label).toBe(before);
      }
    });

    // The adder's and the mock's check: a declared transition handler off an asynchronous variant does not compile
    // (see the fixture of declared-transitions.spec.ts).
    it("addTransitionHandler and a transition mock on a variant not declared asynchronous throw, a transitional one included", () => {
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .variant("off", { initial: true })
        .variant("warming", { transitional: true })
        .variant("on", { async: true })
        .build();
      for (const variant of [lamp.warming, lamp.off]) {
        const message = `${String(variant)} is not asynchronous: only a variant declared with { async: true } has transition handlers`;

        // Cast, as plain JavaScript would pass it: the variant's type refuses it too.
        expect(() =>
          applyFlow({ lamp: { watts: 5 } }, [lamp], (sm) =>
            sm.addTransitionHandler(variant as never, async () => HandlerResult.ok()),
          ),
        ).toThrow(message);
        expect(() => mockHandlers(variant, { transition: async () => HandlerResult.ok() } as never)).toThrow(message);
        // Its other kinds take handlers and mocks.
        using _enter = mockHandlers(variant, { enter: () => HandlerResult.ok() });
      }
    });

    it("a transition whose end enters no asynchronous variant has no work and commits next at once, with the handlers on", () => {
      const made = definePanel();
      const { panel } = made;
      defineFlow(panel.idle, {
        signals: { start: (p) => StateResult.transition(panel.broken(p), panel.busy(p), panel.idle(p)) },
      });
      const t = makePanel(made);

      expect(dispatch(t, start()).kind).toBe(ResultKind.OK);
      expect(stateVar(t.panel)).toBe(panel.broken);
    });

    it("a transition whose end enters an asynchronous variant that declares no transition handler has no work and commits next at once, with the handlers on", () => {
      const made = definePanel();
      const { panel } = made;
      defineFlow(panel.idle, {
        signals: { start: (p) => StateResult.transition(panel.done(p), panel.busy(p), panel.idle(p)) },
      });
      const t = makePanel(made);

      expect(dispatch(t, start()).kind).toBe(ResultKind.OK);
      expect(stateVar(t.panel)).toBe(panel.done);
    });
  });

  describe("entry is a change of variant", () => {
    it("a transition to the node's own variant with its own instance as temp is an update without work; through a temp of another variant the node exits and enters again, with work", async () => {
      const go = defineSignal("go");
      for (const through of [false, true]) {
        const track = defineState<{ id: number }>()
          .name("track")
          .signals({ start, go })
          .variant("idle", { initial: true })
          .variant("active", {
            async: true,
            // The update gets the instance it runs for, so it runs for every new one.
            handlers: {
              work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } },
              update: { on: "update", args: (s) => ({ s }), outcomes: { updated: ok() } },
              exit: { on: "exit", args: () => ({}), outcomes: { exited: ok() } },
              enter: { on: "enter", args: () => ({}), outcomes: { entered: ok() } },
            },
          })
          .variant("switching")
          .variant("failed")
          .build();
        defineFlow(track.idle, {
          signals: { start: (s) => StateResult.transition(track.active(s), track.switching(s), track.failed(s)) },
        });
        defineFlow(track.active, {
          signals: {
            go: (s, _signal, ctx) =>
              StateResult.transition(
                track.active({ id: s.id + 1 }),
                through ? track.switching(s) : track(ctx),
                track.failed(s),
              ),
          },
        });
        const calls: string[] = [];
        const target = { track: { id: 0 } };
        applyFlow(target, [track], (sm) => {
          sm.addHandler(track.active.handlers.work, async (_args, { answer }) => {
            calls.push("work");
            return answer.worked();
          });
          sm.addHandler(track.active.handlers.update, (_args, { answer }) => {
            calls.push("update active");
            return answer.updated();
          });
          sm.addHandler(track.active.handlers.exit, (_args, { answer }) => {
            calls.push("exit active");
            return answer.exited();
          });
          sm.addHandler(track.active.handlers.enter, (_args, { answer }) => {
            calls.push("enter active");
            return answer.entered();
          });
        });
        await dispatch(target, start()).done();
        calls.length = 0;

        const r = dispatch(target, go());

        if (through) {
          expect(r.kind).toBe(ResultKind.InTransition);
          expect((await r.done()).kind).toBe(ResultKind.OK);
          expect(calls).toEqual(["exit active", "work", "enter active"]);
        } else {
          expect(r.kind).toBe(ResultKind.OK);
          expect(calls).toEqual(["update active"]);
        }
        expect(String(target.track)).toBe("track.active(id=1)");
      }
    });
  });

  describe("the lock and the log", () => {
    it("a lock() caller waits until the end commits, and the holder's dispose waits too; so does sync()", async () => {
      const job = defineWorkingJob();
      const t = make(job, (sm) =>
        sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(100, answer.worked)),
      );
      const holder = await lock(t);
      expect(holder(start()).kind).toBe(ResultKind.InTransition);

      let disposed = false;
      const disposing = holder[Symbol.asyncDispose]().then(() => {
        disposed = true;
      });
      let synced = false;
      const syncing = sync(t).then(() => {
        synced = true;
      });
      let seenByNext: string | null = null;
      const next = lock(t).then(async (send) => {
        seenByNext = String(t.job);
        await send[Symbol.asyncDispose]();
      });

      await vi.advanceTimersByTimeAsync(99);
      expect([disposed, synced, seenByNext]).toEqual([false, false, null]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([disposing, syncing, next]);
      expect(seenByNext).toBe("job.done(n=1)");
    });

    it("both commits deliver a FlowChange: prev to temp, then temp to next", async () => {
      const job = defineWorkingJob();
      const t = make(job, (sm) =>
        sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.worked)),
      );
      const changes: FlowChange[] = [];
      using _subscriber = subscribeFlow(t, (c) => changes.push(c));

      const r = dispatch(t, start());
      await vi.advanceTimersByTimeAsync(10);
      await r.done();
      // The end committed inside a fake-timer tick, where a 0 ms timer is due 1 ms later.
      await vi.advanceTimersByTimeAsync(1);

      expect(changes.map((c) => `${c.prevVariant}->${c.nextVariant}`)).toEqual(["idle->running", "running->done"]);
      expect(changes.map((c) => c.signal)).toEqual(["start{}", "start{}"]);
    });
  });

  describe("refusals", () => {
    it("declarations the reducers or the plan refuse are Errors that commit nothing: a pending result, another state's instances, an invalid timeoutMs", () => {
      const other = defineState<{ n: number }>()
        .name("other")
        .signals({ start })
        .variant("a", { initial: true })
        .variant("b")
        .variant("c")
        .build();
      const cases: Array<[string, (job: JobDef, s: { n: number }) => StateResult]> = [
        // A pending result is the engine's, not a reducer's, and its type is no StateResult, hence the cast.
        ["returned no StateResult, instance or props", () => Verdict.pending(Promise.resolve(Verdict.ok())) as never],
        [
          "not an instance of job",
          () => StateResult.transition(other.a({ n: 1 }), other.b({ n: 0 }), other.c({ n: 0 })),
        ],
        ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648].map(
          (timeoutMs): [string, (job: JobDef, s: { n: number }) => StateResult] => [
            "timeoutMs",
            (job, s) => StateResult.transition(job.done({ n: 1 }), job.running(s), job.failed(s), { timeoutMs }),
          ],
        ),
      ];
      for (const [message, reducer] of cases) {
        const job = defineJobReducer(jobShape({ done: { work } }), reducer);
        let worked = 0;
        const t = make(job, (sm) =>
          sm.addHandler(job.done.handlers.work, async (_args, { answer }) => {
            worked += 1;
            return answer.worked();
          }),
        );

        const r = dispatch(t, start());

        expect(r.kind, message).toBe(ResultKind.Error);
        expect(String(r.error), message).toContain(message);
        expect(String(t.job), message).toBe("job.idle(n=0)");
        expect(worked, message).toBe(0);
      }
    });

    it("two states of one flow that declare a transition for the same signal both commit their temps in one step, and each reaches its own end", async () => {
      const job = defineWorkingJob();
      const aux = defineState<{ n: number }>()
        .name("aux")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("busy")
        .variant("on")
        .build();
      defineFlow(aux.off, { signals: { start: (s) => StateResult.transition(aux.on(s), aux.busy(s), aux.off(s)) } });
      const both = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(both, [job, aux], (sm) =>
        sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.worked)),
      );

      const r = dispatch(both, start());

      // aux.on has no work, so aux reaches it inside the send; job waits for its work.
      expect(r.kind).toBe(ResultKind.InTransition);
      expect(String(both.job)).toBe("job.running(n=0)");
      expect(String(both.aux)).toBe("aux.on(n=0)");
      await vi.advanceTimersByTimeAsync(10);
      expect((await r.done()).kind).toBe(ResultKind.OK);
      expect(String(both.job)).toBe("job.done(n=1)");
    });

    // A stand-in is untyped, so nothing refuses these returns before the engine does.
    it("a stand-in that returns a reducer's StateResult, or an enter stand-in that returns a promise, is an Error that refuses the dispatch", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        /** A lamp whose one declared handler, `h`, is off's exit or on's enter; start switches it on. */
        const defineLamp = (kind: "exit" | "enter") => {
          const h = { on: kind, args: () => ({}), outcomes: { done: ok() } };
          const lamp = defineState<{ n: number }>()
            .name("lamp")
            .signals({ start })
            .variant("off", { initial: true, handlers: kind === "exit" ? { h } : {} })
            .variant("on", { handlers: kind === "enter" ? { h } : {} })
            .variant("broken")
            .build();
          defineFlow(lamp.off, { signals: { start: (s) => lamp.on(s) } });
          return lamp;
        };
        type Lamp = ReturnType<typeof defineLamp>;
        const cases: ["exit" | "enter", (lamp: Lamp) => () => unknown, string][] = [
          [
            "exit",
            (lamp) => () => StateResult.transition(lamp.on({ n: 1 }), lamp.broken({ n: 1 }), lamp.off({ n: 1 })),
            "StateFlowError: Handler 'lamp.off.h' did not answer with one of its outcomes [SF053] Answer through the factories the implementation gets, answer.<outcome>(); an added handler returns a HandlerResult.",
          ],
          [
            "enter",
            () => async () => {
              throw new Error("rejected later");
            },
            "StateFlowError: Handler 'lamp.on.h' returned a promise; enter, exit, update and call handlers are synchronous [SF050] Answer synchronously; put the waiting in a transition or background handler.",
          ],
        ];
        for (const [type, standIn, text] of cases) {
          const lamp = defineLamp(type);
          const entries: StateFlowLogEntry[] = [];
          const target = { lamp: { n: 0 } };
          applyFlow(target, [lamp], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
          using _standIns = replaceHandlers(target, () => standIn(lamp));

          const r = dispatch(target, start());

          expect(r.kind).toBe(ResultKind.Error);
          expect(String(r)).toBe(text);
          expect(String(target.lamp)).toBe("lamp.off(n=0)");
          await flush();
          expect(entries[0].handlerResults).toEqual([expect.objectContaining({ type, result: text })]);
        }
        // Real timers would let an unhandled rejection surface on the next macrotask; run one.
        vi.useRealTimers();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  // An observer's compare has no counterpart among declared events, so these cases are written with an observer.
  describe("an observer compare that throws", () => {
    it("during the temp commit: temp commits and the transition runs to its end; the temp entry logs the throw as that observer's result, and console.error reports it", async () => {
      const job = defineWorkingJob();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const entries: StateFlowLogEntry[] = [];
      const t = make(
        job,
        (sm) => sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(10, answer.worked)),
        entries,
      );
      const thrown = new Error("compare boom");
      using _observer = observe(
        t,
        [job.running],
        function seen() {},
        () => {
          throw thrown;
        },
      );

      const r = dispatch(t, start());

      expect(r.kind).toBe(ResultKind.InTransition);
      expect(String(t.job)).toBe("job.running(n=0)");
      expect(error).toHaveBeenCalledWith("[SF/Object] the compare of observer seen on job.running threw:", thrown);
      await vi.advanceTimersByTimeAsync(10);
      expect((await r.done()).kind).toBe(ResultKind.OK);
      expect(String(t.job)).toBe("job.done(n=1)");
      await flush();
      expect(entries.map((e) => [e.transition, e.finalResult])).toEqual([
        ["temp", "InTransition"],
        ["final", "OK"],
      ]);
      expect(entries[0].observers).toEqual([
        { stateName: "job", observerName: "seen", needObserve: false, error: "Error: compare boom" },
      ]);
    });

    it("during the end step's commit after the work: next commits, done() is OK, the end's entry logs the throw, console.error reports it, and the work's signal never aborts", async () => {
      const job = defineWorkingJob();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      let workSignal: AbortSignal | undefined;
      const entries: StateFlowLogEntry[] = [];
      const t: Target = make(
        job,
        (sm) =>
          sm.addHandler(job.done.handlers.work, async (_args, { answer, signal }) => {
            workSignal = signal;
            await sleep(100);
            return answer.worked();
          }),
        entries,
      );
      const thrown = new Error("compare boom");
      using _observer = observe(
        t,
        [job.done],
        function seen() {},
        () => {
          throw thrown;
        },
      );

      const r = dispatch(t, start());
      await vi.advanceTimersByTimeAsync(100);

      expect((await r.done()).kind).toBe(ResultKind.OK);
      expect(String(t.job)).toBe("job.done(n=1)");
      expect(error).toHaveBeenCalledWith("[SF/Object] the compare of observer seen on job.done threw:", thrown);
      expect(workSignal?.aborted).toBe(false);
      await flush();
      expect(entries[1]).toMatchObject({ transition: "final", finalResult: "OK" });
      expect(entries[1].observers).toEqual([
        { stateName: "job", observerName: "seen", needObserve: false, error: "Error: compare boom" },
      ]);
    });

    it("during the failed end's commit (here the timeout's): failed commits, done() is the timeout's Error, the failed end's entry logs the throw, console.error reports it, and the queued sends settle", async () => {
      const job = defineWorkingJob({ timeoutMs: 100 });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const entries: StateFlowLogEntry[] = [];
      const t = make(
        job,
        (sm) => sm.addHandler(job.done.handlers.work, (_args, { answer }) => answerAfter(1000, answer.worked)),
        entries,
      );
      const thrown = new Error("compare boom");
      using _observer = observe(
        t,
        [job.failed],
        function seen() {},
        () => {
          throw thrown;
        },
      );
      const holder = await lock(t);
      const r = holder(start());
      // Only failed and done take reset: OK shows that failed committed.
      const queued = holder(reset());

      await vi.advanceTimersByTimeAsync(100);

      expect((await r.done()).error).toMatchObject({ kind: "timeout" });
      expect(error).toHaveBeenCalledWith("[SF/Object] the compare of observer seen on job.failed threw:", thrown);
      expect((await queued.done()).kind).toBe(ResultKind.OK);
      expect(String(t.job)).toBe("job.idle(n=0)");
      await holder[Symbol.asyncDispose]();
      expect(entries[1]).toMatchObject({
        transition: "failed",
        finalResult:
          "TransitionAborted: job did not reach job.done within 100 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
      });
      expect(entries[1].observers).toEqual([
        { stateName: "job", observerName: "seen", needObserve: false, error: "Error: compare boom" },
      ]);
    });
  });

  describe("a string form that throws while a step is logged", () => {
    /** A job whose string form throws for n = 13, so a step into such an instance throws while its changes are
     * logged, before its commit; done's transition handler work is its whole work. */
    const brittleShape = () =>
      defineState<{ n: number }>()
        .name("job")
        .signals({ start, bump })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done", { async: true, handlers: { work } })
        .variant("failed")
        .stringRepr((s) => {
          if (s.n === 13) {
            throw new Error("no string form for 13");
          }
          return `n=${s.n}`;
        })
        .build();

    it("in the temp step: the throw leaves the dispatch, nothing commits, and no transition starts", async () => {
      const job = brittleShape();
      defineFlow(job.idle, {
        signals: { start: (s) => StateResult.transition(job.done({ n: 1 }), job.running({ n: 13 }), job.failed(s)) },
      });
      const entries: StateFlowLogEntry[] = [];
      let worked = 0;
      const target = { job: { n: 0 } };
      applyFlow(
        target,
        [job],
        (sm) =>
          sm.addHandler(job.done.handlers.work, async (_args, { answer }) => {
            worked += 1;
            return answer.worked();
          }),
        { logHandlers: [(entry) => entries.push(entry)] },
      );

      expect(() => dispatch(target, start())).toThrow("no string form for 13");

      expect(String(target.job)).toBe("job.idle(n=0)");
      expect(worked).toBe(0);
      // A started transition would have armed its timer, and would make a bare dispatch throw.
      expect(vi.getTimerCount()).toBe(0);
      await flush();
      expect(entries[0]).toMatchObject({ transition: "temp", finalResult: "Error: no string form for 13" });
    });

    it("in the end step: next does not commit, failed does, done() is the Error, and the work's signal aborts as failed", async () => {
      const job = brittleShape();
      defineFlow(job.idle, {
        signals: { start: (s) => StateResult.transition(job.done({ n: 13 }), job.running(s), job.failed(s)) },
      });
      let workSignal: AbortSignal | undefined;
      const target = { job: { n: 0 } };
      applyFlow(target, [job], (sm) =>
        sm.addHandler(job.done.handlers.work, async (_args, { answer, signal }) => {
          workSignal = signal;
          return answer.worked();
        }),
      );

      const outcome = await dispatch(target, start()).done();

      expect(outcome.kind).toBe(ResultKind.Error);
      expect(outcome.error?.message).toBe("no string form for 13");
      expect(String(target.job)).toBe("job.failed(n=0)");
      expect(workSignal?.reason).toMatchObject({
        kind: "failed",
        message:
          "failed: no string form for 13 [SF034] Read the refusal in the message; stop the work and release what it acquired.",
      });
    });

    it("in the failed end: nothing commits, done() resolves to the Error, the holder's lock is released and the queued sends settle", async () => {
      const job = brittleShape();
      defineFlow(job.idle, {
        signals: {
          start: (s) =>
            StateResult.transition(job.done({ n: 1 }), job.running(s), job.failed({ n: 13 }), { timeoutMs: 100 }),
        },
      });
      defineFlow(job.running, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
      const target = { job: { n: 0 } };
      applyFlow(target, [job], (sm) => sm.addHandler(job.done.handlers.work, () => never()));
      const holder = await lock(target);
      const r = holder(start());
      const queued = holder(bump());

      await vi.advanceTimersByTimeAsync(100);

      const final = await r.done();
      expect(final.kind).toBe(ResultKind.Error);
      expect(final.error?.message).toBe("no string form for 13");
      // failed did not commit: the job is in running, where the failed end started, and running takes bump.
      expect((await queued.done()).kind).toBe(ResultKind.OK);
      expect(String(target.job)).toBe("job.running(n=1)");
      await holder[Symbol.asyncDispose]();
      const next = await lock(target);
      await next[Symbol.asyncDispose]();
    });
  });
});
