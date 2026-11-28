import { afterEach, describe, expect, it } from "vitest";

import {
  type Answers,
  addFlowTap,
  addGlobalLogHandler,
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  FAILURE,
  type FailureData,
  type HandlerRef,
  ok,
  type Result,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateInstance,
  type StateManager,
  StateResult,
} from "..";

/**
 * A declared rejected outcome may carry plain data (`rejected<{ final: boolean }>("refused")`, answered as
 * `answer.no({ final: true })`). The failed end's FAILURE reducer receives it as `data` beside the kind, the reason and
 * the outcome's name, and a tap is told it on the handler's result, so a recording of the session can feed it back. A
 * refusal without data gives the reducer no data key, and its result and log entry carry the reason alone.
 */
describe("the data of a handler's refusal", () => {
  const load = defineSignal("load");
  const open = defineSignal("open");

  /** What the refusals here carry. */
  type Refusal = { final?: boolean; code?: number; detail?: { status: number } };

  type Props = { tries: number; retry: boolean | null; failure: FailureData | null };
  const job = defineState<Props>()
    .name("job")
    .signals({ load, open })
    .variant("idle", { initial: true })
    .variant("loading", { transitional: true })
    .variant("loaded", {
      async: true,
      handlers: {
        fetch: {
          on: "transition",
          args: () => ({}),
          outcomes: { fetched: ok(), no: rejected<Refusal>("refused"), gone: rejected<Refusal>("gone for good") },
        },
      },
    })
    .variant("opened", {
      handlers: {
        check: {
          on: "enter",
          args: () => ({}),
          outcomes: {
            passed: ok(),
            no: rejected<Refusal>("refused"),
            first: rejected<Refusal>("first"),
            bare: rejected("refused without data"),
          },
        },
        recheck: { on: "enter", args: () => ({}), outcomes: { fine: ok(), second: rejected<Refusal>("second") } },
      },
    })
    .variant("failed")
    .build();
  defineFlow(job.idle, {
    signals: {
      load: (s) => StateResult.transition(job.loaded(s), job.loading(s), job.failed({ ...s, tries: s.tries + 1 })),
      open: (s) => StateResult.ok(job.opened(s), job.failed({ ...s, tries: s.tries + 1 })),
    },
  });
  // An abort of the load: open sent while it loads.
  defineFlow(job.loading, { signals: { open: (s) => job.opened(s) } });
  // The failed end decides from the data alone: whether the refusal is for good.
  defineFlow(job.failed, {
    outcomes: { [FAILURE]: (s, failure) => ({ ...s, retry: failure.data?.final !== true, failure }) },
  });

  type Target = { job: StateInstance<Props> };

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

  /** A target of the job's flow with the handlers `setup` registers, and every other one answering an outcome that
   * refuses nothing. */
  function make(setup: (sm: StateManager) => void): Target {
    const target = { job: { tries: 0, retry: null, failure: null } };
    applyFlow(
      target,
      [job],
      withDefaults(setup, (sm) => {
        sm.addHandler(job.loaded.handlers.fetch, async (_args, { answer }) => answer.fetched());
        sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.passed());
        sm.addHandler(job.opened.handlers.recheck, (_args, { answer }) => answer.fine());
      }),
    );
    return target as unknown as Target;
  }

  const removals: Array<() => void> = [];
  afterEach(() => {
    for (const remove of removals.splice(0)) {
      remove();
    }
  });

  it("a transition handler's refusal with data reaches the failed end's reducer, which decides from the data alone", async () => {
    const final = make((sm) =>
      sm.addHandler(job.loaded.handlers.fetch, async (_args, { answer }) => answer.no({ final: true })),
    );
    const again = make((sm) =>
      sm.addHandler(job.loaded.handlers.fetch, async (_args, { answer }) => answer.no({ final: false })),
    );

    await dispatch(final, load()).done();
    await dispatch(again, load()).done();

    expect(final.job.retry).toBe(false);
    expect(again.job.retry).toBe(true);
    expect(final.job.failure).toEqual({
      kind: "rejected",
      reason: "refused",
      error: undefined,
      outcome: "no",
      data: { final: true },
    });
  });

  it("an enter handler's refusal of a failed step carries its data the same way, and the dispatch's result holds it", () => {
    const target = make((sm) =>
      sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.no({ final: true })),
    );

    const result = dispatch(target, open());

    expect(target.job.retry).toBe(false);
    expect(result.data).toEqual({ final: true });
  });

  it("a refused abort's step carries its data to the aborted transition's failed, as kind aborted", async () => {
    const target = make((sm) => {
      // A fetch that stops when it is aborted.
      sm.addHandler(
        job.loaded.handlers.fetch,
        (_args, { answer, signal }) =>
          new Promise((resolve) => signal.addEventListener("abort", () => resolve(answer.fetched()))),
      );
      sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.no({ final: true }));
    });

    dispatch(target, load());
    await dispatch(target, open(), { abort: true }).done();

    expect(target.job.failure).toEqual({
      kind: "aborted",
      reason: "refused",
      error: undefined,
      outcome: "no",
      data: { final: true },
    });
  });

  it("of two refusals that merge, the earlier keeps its data; an Error that wins carries none", () => {
    const twoRejected = make((sm) => {
      sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.first({ final: true }));
      sm.addHandler(job.opened.handlers.recheck, (_args, { answer }) => answer.second({ final: false }));
    });
    const errorWins = make((sm) => {
      sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.first({ final: true }));
      sm.addHandler(job.opened.handlers.recheck, () => {
        throw new Error("boom");
      });
    });

    const merged = dispatch(twoRejected, open());
    dispatch(errorWins, open());

    expect(merged.data).toEqual({ final: true });
    expect(twoRejected.job.failure?.data).toEqual({ final: true });
    expect(errorWins.job.failure?.kind).toBe("error");
    expect(errorWins.job.failure).not.toHaveProperty("data");
  });

  it("the failed end gets a frozen copy, as a signal gets its payload, so props that keep it leave the handler's object alone", () => {
    const given = { final: true };
    const target = make((sm) => sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.no(given)));

    dispatch(target, open());
    given.final = false;

    expect(target.job.failure?.data).toEqual({ final: true });
    expect(Object.isFrozen(given)).toBe(false);
  });

  it("what the data holds deeper stays the handler's object, neither copied nor frozen, as in a signal's payload", () => {
    const given = { detail: { status: 404 } };
    const target = make((sm) => sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.no(given)));

    dispatch(target, open());
    given.detail.status = 410;

    expect(target.job.failure?.data?.detail).toBe(given.detail);
    expect(Object.isFrozen(given.detail)).toBe(false);
    expect(target.job.failure?.data).toEqual({ detail: { status: 410 } });
  });

  it("onCommit keeps the data of the refusal it is called on", () => {
    const target = make((sm) =>
      sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.no({ final: true }).onCommit(() => {})),
    );

    dispatch(target, open());

    expect(target.job.failure?.data).toEqual({ final: true });
  });

  it("a refusal without data carries none: no data key for the reducer, no data on the result, and a text and log entry of the reason alone", async () => {
    const entries: StateFlowLogEntry[] = [];
    removals.push(addGlobalLogHandler((entry) => entries.push(entry)));
    const target = make((sm) => sm.addHandler(job.opened.handlers.check, (_args, { answer }) => answer.bare()));

    const result = dispatch(target, open());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(Object.keys(target.job.failure ?? {})).toEqual(["kind", "reason", "error", "outcome"]);
    expect(result.data).toBeUndefined();
    expect(String(result)).toBe("Rejected: refused without data");
    expect(entries.map((entry) => [entry.finalResult, entry.finalResultData])).toEqual([
      ["Rejected: refused without data", { kind: "Rejected", message: "refused without data", code: null, errors: [] }],
    ]);
  });

  it("a tap is told the data on the handler's result; an outcome rebuilt from the recorded plain data reaches the same state", async () => {
    // What a recorder keeps of each transition handler's outcome: its name, kind, message and data, as a file holds them.
    const recorded: string[] = [];
    removals.push(
      addFlowTap({
        dispatched: () => {},
        handled: (_target, kind, _call, result: Result) => {
          if (kind === "transition") {
            recorded.push(
              JSON.stringify({
                name: result.outcomeName,
                kind: result.kind,
                message: result.message,
                data: result.data,
              }),
            );
          }
        },
        ended: () => {},
      }),
    );
    const live = make((sm) =>
      sm.addHandler(job.loaded.handlers.fetch, async (_args, { answer }) => answer.gone({ final: true, code: 410 })),
    );
    await dispatch(live, load()).done();

    expect(recorded).toEqual([
      JSON.stringify({
        name: "gone",
        kind: ResultKind.Rejected,
        message: "gone for good",
        data: { final: true, code: 410 },
      }),
    ]);

    // The replay answers the outcome the recording names, with the recorded data.
    const record: { name: keyof Answers<typeof job.loaded.handlers.fetch>; data: Refusal } = JSON.parse(recorded[0]);
    const replayed = make((sm) =>
      sm.addHandler(job.loaded.handlers.fetch, async (_args, { answer }) => answer[record.name](record.data)),
    );
    await dispatch(replayed, load()).done();

    expect(String(replayed.job)).toBe(String(live.job));
    expect(replayed.job).toEqual(live.job);
  });
});
