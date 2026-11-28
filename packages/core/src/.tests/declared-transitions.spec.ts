import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  FAILURE,
  type FailureData,
  type Items,
  ignored,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  stateVar,
  type TransitionAborted,
} from "..";

/**
 * Declared transition handlers: a handler `on: "transition"` of an asynchronous variant is part of the work of a
 * declared transition whose end enters that variant. Its ok outcome with data folds into its node at the transition's
 * end, by the variant's row of its name, and every other state with a row of that name takes it in that end step; a
 * rejected outcome ends the transition in its failed, whose FAILURE gets its name and its data; an ignored outcome, or
 * an ok one without data, folds nothing. Every case runs with one transition and with two in one dispatch: the jobs of
 * a desk, one per key, each declare a transition to ready when start reaches them. Definitions are made inside each
 * test, because defineFlow binds once per variant.
 */
describe("declared transition handlers", () => {
  const start = defineSignal("start");
  const stop = defineSignal("stop");

  /** One transition in the dispatch, and two. */
  const TRANSITIONS = [["a"], ["a", "b"]] as const;

  type JobProps = { url: string; size: number | null };

  /**
   * A desk of jobs and a panel. Start takes a job from idle through loading, transitional, to ready, asynchronous, or
   * to failed, within 100 ms; stop, as an abort, takes loading back to idle. ready declares the transition handlers
   * load and probe, and show, an enter handler of its end step; its row folds load's loaded. The panel takes loaded,
   * and records in `taken` any skipped or refused that reached it. `failures` collects what failed's FAILURE row gets.
   */
  function defineDesk(failures: FailureData[] = [], taken: string[] = []) {
    const job = defineState<JobProps>()
      .name("job")
      .signals({ start, stop })
      .variant("idle", { initial: true })
      .variant("loading", { transitional: true })
      .variant("ready", {
        async: true,
        handlers: {
          load: {
            on: "transition",
            args: (j, ctx) => ({
              url: j.url,
              key: ctx.key as string,
              entered: String(stateVar(j)),
              // The node as its parent holds it in the snapshot the builder reads.
              inParent: String(
                stateVar((ctx.parent as unknown as { jobs: { get(key: unknown): object } }).jobs.get(ctx.key)),
              ),
            }),
            outcomes: {
              loaded: ok<{ size: number }>(),
              cached: ok("from the cache"),
              skipped: ignored("nothing new"),
              refused: rejected<{ status: number }>("busy"),
            },
          },
          probe: { on: "transition", args: () => ({}), outcomes: { probed: ok(), lost: rejected() } },
          show: {
            on: "enter",
            args: (j, ctx) => ({ size: j.size, key: ctx.key as string }),
            outcomes: { shown: ok(), blocked: rejected() },
          },
        },
      })
      .variant("failed")
      .build();
    defineFlow(job.idle, {
      signals: {
        start: (j) => StateResult.transition(job.ready(j), job.loading(j), job.failed(j), { timeoutMs: 100 }),
      },
    });
    defineFlow(job.loading, { signals: { stop: (j) => job.idle(j) } });
    defineFlow(job.ready, { outcomes: { loaded: (j, { size }) => ({ ...j, size }) } });
    defineFlow(job.failed, {
      outcomes: {
        [FAILURE]: (j, failure) => {
          failures.push(failure);
          return j;
        },
      },
    });
    const desk = defineState<{ jobs: Items<typeof job> }>()
      .name("desk")
      .holds({ jobs: job })
      .signals({ start, stop })
      .variant("open", { initial: true })
      .build();
    defineFlow(desk.open, {});
    const panel = defineState<{ sizes: number[] }>()
      .name("panel")
      .signals({ start, stop })
      .variant("shown", { initial: true })
      .build();
    defineFlow(panel.shown, {
      outcomes: {
        loaded: (p, { size }: { size: number }) => ({ ...p, sizes: [...p.sizes, size] }),
        skipped: (p) => {
          taken.push("skipped");
          return p;
        },
        refused: (p) => {
          taken.push("refused");
          return p;
        },
      },
    });
    return { job, desk, panel };
  }
  type Desk = ReturnType<typeof defineDesk>;

  /** A target with one idle job per key, its log entries, and readers of its jobs' variants and sizes. */
  function applyDesk({ job, desk, panel }: Desk, keys: readonly string[], setup: (sm: StateManager) => void) {
    const jobs = keys.reduce((items, key) => items.with(key, job.idle({ url: `/${key}`, size: null })), job.items());
    const entries: StateFlowLogEntry[] = [];
    const target = { desk: { jobs }, panel: { sizes: [] as number[] } };
    applyFlow(target, [desk, panel], setup, { logHandlers: [(entry) => entries.push(entry)] });
    const variants = () => keys.map((key) => String(stateVar(target.desk.jobs.get(key) as object)));
    const sizes = () => keys.map((key) => target.desk.jobs.get(key)?.size);
    return { target, entries, variants, sizes };
  }

  /** Job a answers after 10 ms, job b after 20 ms. */
  const delay = (key: string): number => (key === "a" ? 10 : 20);
  const sizeOf = (key: string): number => (key === "a" ? 1 : 2);

  /** A promise of `answer()` after `ms`, rejected with the signal's reason when `signal` aborts first. */
  function answerAfter<T>(ms: number, signal: AbortSignal, answer: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => resolve(answer()), ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });
  }

  // Log entries are delivered on a microtask after the step.
  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("the work", () => {
    it("a declared transition handler runs as part of the work of a transition whose end enters its variant, with the arguments its builder makes on the end's target, where its parent holds the node in that variant, and the transition's signal, which the variant's other transition handlers, called after it in the order of the declaration, share", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const calls: unknown[] = [];
        const signals: AbortSignal[] = [];
        const { target } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, async (args, { answer, signal }) => {
            calls.push(["declared", args]);
            signals.push(signal);
            return answer.cached();
          });
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer, signal }) => {
            calls.push(["probe"]);
            signals.push(signal);
            return answer.probed();
          });
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());

        expect(r.kind, String(keys)).toBe(ResultKind.InTransition);
        expect(calls, String(keys)).toEqual(
          keys.flatMap((key) => [
            ["declared", { url: `/${key}`, key, entered: "job.ready", inParent: "job.ready" }],
            ["probe"],
          ]),
        );
        // The handlers of one transition share its signal; each transition has its own.
        expect(signals[0], String(keys)).toBe(signals[1]);
        expect(new Set(signals).size, String(keys)).toBe(keys.length);
        expect((await r.done()).kind, String(keys)).toBe(ResultKind.OK);
      }
    });
  });

  describe("an ok outcome", () => {
    it("with data, it folds into its node at its transition's end by the variant's row of its name, so the end step's enter handlers see it, and every other state with a row of its name takes it in that end step", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const shown: unknown[] = [];
        const { target, entries, sizes } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, ({ key }, { answer, signal }) =>
            answerAfter(delay(key), signal, () => answer.loaded({ size: sizeOf(key) })),
          );
          sm.addHandler(flow.job.ready.handlers.show, (args, { answer }) => {
            shown.push(args);
            return answer.shown();
          });
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(20);

        expect((await r.done()).kind, String(keys)).toBe(ResultKind.OK);
        expect(sizes(), String(keys)).toEqual(keys.map(sizeOf));
        expect(shown, String(keys)).toEqual(keys.map((key) => ({ size: sizeOf(key), key })));
        expect(target.panel.sizes, String(keys)).toEqual(keys.map(sizeOf));
        await flush();
        expect(
          entries
            .filter((entry) => entry.transition === "final")
            .map((entry) => entry.stateChanges.map((c) => c.stateName)),
          String(keys),
        ).toEqual(keys.map((key) => ["desk", `desk.jobs[${key}]`, "panel"]));
      }
    });

    it("without data, and an ignored outcome, fold nothing and reach no other state: each node commits its next as its reducer declared it", async () => {
      for (const keys of TRANSITIONS) {
        for (const answered of ["cached", "skipped"] as const) {
          const taken: string[] = [];
          const flow = defineDesk([], taken);
          const { target, entries, variants, sizes } = applyDesk(flow, keys, (sm) => {
            sm.addHandler(flow.job.ready.handlers.load, async (_args, { answer }) =>
              answered === "cached" ? answer.cached() : answer.skipped(),
            );
            sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
            sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
          });

          expect((await dispatch(target, start()).done()).kind, `${keys} ${answered}`).toBe(ResultKind.OK);

          expect(variants(), `${keys} ${answered}`).toEqual(keys.map(() => "job.ready"));
          expect(sizes(), `${keys} ${answered}`).toEqual(keys.map(() => null));
          expect([target.panel.sizes, taken], `${keys} ${answered}`).toEqual([[], []]);
          await flush();
          expect(
            entries.flatMap((entry) => entry.handlerResults.map(({ result }) => result)),
            `${keys} ${answered}`,
          ).toEqual(
            keys.flatMap(() => [
              answered === "cached" ? "OK(cached): from the cache" : "Ignored(skipped): nothing new",
              "OK(probed)",
              "OK(shown)",
            ]),
          );
        }
      }
    });
  });

  describe("a rejected outcome", () => {
    it("ends its own transition at once in its failed, whose FAILURE row gets kind rejected, the outcome's name, its reason and its data, and reaches no other state; another transition of the dispatch goes on to its next", async () => {
      for (const keys of TRANSITIONS) {
        const failures: FailureData[] = [];
        const taken: string[] = [];
        const flow = defineDesk(failures, taken);
        const signals: Record<string, AbortSignal> = {};
        const { target, variants } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, ({ key }, { answer, signal }) => {
            signals[key] = signal;
            return key === "a"
              ? answerAfter(5, signal, () => answer.refused({ status: 503 }))
              : answerAfter(20, signal, () => answer.loaded({ size: 2 }));
          });
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(5);

        expect(variants(), String(keys)).toEqual(["job.failed", "job.loading"].slice(0, keys.length));
        expect((signals.a.reason as TransitionAborted).kind, String(keys)).toBe("failed");
        expect(failures, String(keys)).toEqual([
          { kind: "rejected", reason: "busy", error: undefined, outcome: "refused", data: { status: 503 } },
        ]);
        await vi.advanceTimersByTimeAsync(15);
        expect(variants(), String(keys)).toEqual(["job.failed", "job.ready"].slice(0, keys.length));
        const done = await r.done();
        expect([done.kind, done.message], String(keys)).toEqual([ResultKind.Rejected, "busy"]);
        expect([target.panel.sizes, taken], String(keys)).toEqual([keys.length === 2 ? [2] : [], []]);
      }
    });

    it("an implementation that returns no promise (SF052), or whose promise rejects, ends its transition in its failed with an Error, of kind error in FAILURE", async () => {
      for (const keys of TRANSITIONS) {
        for (const fault of ["no promise", "rejects"] as const) {
          const failures: FailureData[] = [];
          const flow = defineDesk(failures);
          const { target, variants } = applyDesk(flow, keys, (sm) => {
            sm.addHandler(flow.job.ready.handlers.load, ({ key }, { answer }) => {
              if (key === "b") {
                return Promise.resolve(answer.cached());
              }
              // The type refuses an outcome given at once; the cast stands for code the compiler does not check.
              return fault === "no promise" ? (answer.cached() as never) : Promise.reject(new Error("no network"));
            });
            sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
            sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
          });

          const outcome = await dispatch(target, start()).done();

          expect(variants(), `${keys} ${fault}`).toEqual(["job.failed", "job.ready"].slice(0, keys.length));
          expect(outcome.kind, `${keys} ${fault}`).toBe(ResultKind.Error);
          expect(outcome.code, `${keys} ${fault}`).toBe(fault === "no promise" ? "SF052" : null);
          expect(
            failures.map(({ kind, outcome }) => [kind, outcome]),
            `${keys} ${fault}`,
          ).toEqual([["error", undefined]]);
        }
      }
    });
  });

  describe("the records of done()", () => {
    it("each end reports its declared transition handlers' outcomes before those of its end step's handlers, the ends in the order of their nodes, whichever ended first", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const { target } = applyDesk(flow, keys, (sm) => {
          // b answers first.
          sm.addHandler(flow.job.ready.handlers.load, ({ key }, { answer, signal }) =>
            key === "a"
              ? answerAfter(20, signal, () => answer.loaded({ size: 1 }))
              : answerAfter(10, signal, () => answer.cached()),
          );
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(20);
        const done = await r.done();

        const loads = [
          { kind: "ok", name: "loaded", reason: undefined, data: { size: 1 } },
          { kind: "ok", name: "cached", reason: "from the cache", data: undefined },
        ];
        const records = keys.flatMap((key, i) => [
          { handler: "job.ready.load", path: `desk.jobs[${key}]`, ...loads[i] },
          {
            handler: "job.ready.probe",
            path: `desk.jobs[${key}]`,
            kind: "ok",
            name: "probed",
            reason: undefined,
            data: undefined,
          },
          {
            handler: "job.ready.show",
            path: `desk.jobs[${key}]`,
            kind: "ok",
            name: "shown",
            reason: undefined,
            data: undefined,
          },
        ]);
        expect(done.outcomes, String(keys)).toEqual(records);
      }
    });

    it("on a timeout, each declared handler of the transition gives a record of kind error carrying the TransitionAborted of kind timeout, an answered one too", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const { target, variants } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, async (_args, { answer }) => answer.cached());
          sm.addHandler(flow.job.ready.handlers.probe, (_args, { answer, signal }) =>
            answerAfter(1000, signal, () => answer.probed()),
          );
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(100);
        const done = await r.done();

        expect(variants(), String(keys)).toEqual(keys.map(() => "job.failed"));
        expect(done.code, String(keys)).toBe("SF035");
        expect(
          done.outcomes.map(({ handler, kind, data }) => [handler, kind, (data as TransitionAborted).kind]),
          String(keys),
        ).toEqual(
          keys.flatMap(() => [
            ["job.ready.load", "error", "timeout"],
            ["job.ready.probe", "error", "timeout"],
          ]),
        );
      }
    });

    it("when a refusal ends the transition, a declared handler still unsettled gives a record of kind error carrying the TransitionAborted of kind failed its signal aborts with", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const signals: AbortSignal[] = [];
        const { target } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, (_args, { answer, signal }) =>
            answerAfter(5, signal, () => answer.refused({ status: 500 })),
          );
          sm.addHandler(flow.job.ready.handlers.probe, (_args, { answer, signal }) => {
            signals.push(signal);
            return answerAfter(1000, signal, () => answer.probed());
          });
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(5);
        const done = await r.done();

        expect(
          done.outcomes.map(({ handler, kind, name }) => [handler, kind, name]),
          String(keys),
        ).toEqual(
          keys.flatMap(() => [
            ["job.ready.load", "rejected", "refused"],
            ["job.ready.probe", "error", "error"],
          ]),
        );
        expect(
          done.outcomesOf(flow.job.ready.handlers.probe).map(({ data }) => data),
          String(keys),
        ).toEqual(signals.map((signal) => signal.reason));
        expect((signals[0].reason as TransitionAborted).kind, String(keys)).toBe("failed");
      }
    });

    it("when a refusal ends the transition, a declared handler that answered gives its own outcome's record, as an enter handler does in a refused step, though its data folds nowhere", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const { target, sizes } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, async (_args, { answer }) => answer.loaded({ size: 7 }));
          sm.addHandler(flow.job.ready.handlers.probe, (_args, { answer, signal }) =>
            answerAfter(5, signal, () => answer.lost()),
          );
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(5);
        const done = await r.done();

        expect(sizes(), String(keys)).toEqual(keys.map(() => null));
        expect(
          done.outcomes.map(({ handler, kind, name, data }) => [handler, kind, name, data]),
          String(keys),
        ).toEqual(
          keys.flatMap(() => [
            ["job.ready.load", "ok", "loaded", { size: 7 }],
            ["job.ready.probe", "rejected", "lost", undefined],
          ]),
        );
      }
    });

    it("an accepted abort gives each declared handler of every transition it ends a record of kind error carrying the TransitionAborted of kind aborted", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const { target, variants } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, (_args, { answer, signal }) =>
            answerAfter(1000, signal, () => answer.cached()),
          );
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        const aborted = dispatch(target, stop(), { abort: true });
        await flush();
        expect((await aborted.done()).kind, String(keys)).toBe(ResultKind.OK);
        const done = await r.done();

        expect(variants(), String(keys)).toEqual(keys.map(() => "job.idle"));
        expect(done.code, String(keys)).toBe("SF040");
        expect(
          done.outcomes.map(({ handler, kind, data }) => [handler, kind, (data as TransitionAborted).kind]),
          String(keys),
        ).toEqual(
          keys.flatMap(() => [
            ["job.ready.load", "error", "aborted"],
            ["job.ready.probe", "error", "aborted"],
          ]),
        );
      }
    });
  });

  describe("commit delegates", () => {
    it("an outcome's delegates run when its transition's end step commits, before those of the end step's own handlers; an end step that is refused drops them", async () => {
      for (const keys of TRANSITIONS) {
        const flow = defineDesk();
        const ran: string[] = [];
        const { target, variants } = applyDesk(flow, keys, (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, async ({ key }, { answer }) =>
            answer.cached().onCommit(() => ran.push(`load ${key}`)),
          );
          // b's end step is refused, so it goes to its failed and its delegates are dropped.
          sm.addHandler(flow.job.ready.handlers.show, ({ key }, { answer }) =>
            key === "b" ? answer.blocked() : answer.shown().onCommit(() => ran.push(`show ${key}`)),
          );
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
        });

        await dispatch(target, start()).done();

        expect(variants(), String(keys)).toEqual(["job.ready", "job.failed"].slice(0, keys.length));
        expect(ran, String(keys)).toEqual(["load a", "show a"]);
      }
    });
  });

  describe("an end prepared when it runs", () => {
    it("a sibling's end that commits between the start of a transition and its end stays: the later end folds its outcome into what committed last, whichever ends first", async () => {
      for (const first of ["a", "b"] as const) {
        const flow = defineDesk();
        const { target, variants, sizes } = applyDesk(flow, ["a", "b"], (sm) => {
          sm.addHandler(flow.job.ready.handlers.load, ({ key }, { answer, signal }) =>
            answerAfter(key === first ? 10 : 20, signal, () => answer.loaded({ size: sizeOf(key) })),
          );
          sm.addHandler(flow.job.ready.handlers.probe, async (_args, { answer }) => answer.probed());
          sm.addHandler(flow.job.ready.handlers.show, (_args, { answer }) => answer.shown());
        });

        const r = dispatch(target, start());
        await vi.advanceTimersByTimeAsync(10);

        expect(variants(), first).toEqual(first === "a" ? ["job.ready", "job.loading"] : ["job.loading", "job.ready"]);
        await vi.advanceTimersByTimeAsync(10);
        expect((await r.done()).kind, first).toBe(ResultKind.OK);
        expect(variants(), first).toEqual(["job.ready", "job.ready"]);
        expect(sizes(), first).toEqual([1, 2]);
        expect(target.panel.sizes, first).toEqual(first === "a" ? [1, 2] : [2, 1]);
      }
    });
  });

  describe("declaration", () => {
    it("the compile fixture fails exactly on its marked lines: a transition handler off a variant declared { async: true }, and an implementation that answers at once", () => {
      const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
      const file = join(repo, "src/.tests/fixtures/transition-typing.ts");
      const config = ts.readConfigFile(join(repo, "tsconfig.json"), ts.sys.readFile);
      const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, repo);
      const program = ts.createProgram([file], options);
      const source = program.getSourceFile(file);
      if (source === undefined) {
        throw new Error(`the compiler did not read ${file}`);
      }
      const diagnosed = new Map<number, string>();
      for (const diagnostic of ts.getPreEmitDiagnostics(program, source)) {
        const line = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
        diagnosed.set(line, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      }
      const marked = source.text.split("\n").flatMap((text, i) => (/\/\/ EXPECT ERROR\s*$/.test(text) ? [i + 1] : []));

      // The messages of unmarked lines show in the failure, so a wrong typing is readable from it.
      expect([...diagnosed].filter(([line]) => !marked.includes(line))).toEqual([]);
      expect([...diagnosed.keys()].sort((a, b) => a - b)).toEqual(marked);
      expect(marked.length).toBeGreaterThan(0);
    }, 60_000); // A program over the package's sources takes the compiler a few seconds.
  });
});
