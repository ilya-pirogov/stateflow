import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyFlow, dispatch } from "../flow";
import { ignored, ok, rejected } from "../outcomes";
import { ResultKind, StateResult } from "../result";
import { defineSignal } from "../signal";
import { defineFlow, defineState } from "../state";

/**
 * `expect()` checks at the call a result whose kind is not InTransition, and `done()` checks the final result:
 * an end or a fold of another kind makes done() throw, and no unhandled rejection is left behind (an assertion parked
 * on a side promise that done() never reads would leave one and let the end pass).
 */
describe("expect() on async dispatch transitions", () => {
  // Capture unhandled rejections during the test body, restore afterwards.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });

  afterEach(async () => {
    // Let any orphaned microtask rejection surface before we assert/restore.
    await new Promise((r) => setTimeout(r, 0));
    process.off("unhandledRejection", onUnhandled);
  });

  type Ctx = { test: { n: number } };

  /**
   * A target whose `go` declares loaded through loading, with failed; loaded's transition handler work, the whole work,
   * answers `outcome`: worked, refused ("nope"), skipped (ignored) or expected (a refusal the caller expects).
   */
  function makeContext(outcome: "worked" | "refused" | "skipped" | "expected"): {
    context: Ctx;
    signals: { go: () => any };
  } {
    const signals = {
      go: defineSignal("go"),
    };

    const testState = defineState<{ n: number }>()
      .name("test")
      .signals(signals)
      .variant("idle", { initial: true })
      .variant("loading")
      .variant("loaded", {
        async: true,
        handlers: {
          work: {
            on: "transition",
            args: () => ({}),
            outcomes: {
              worked: ok(),
              refused: rejected("nope"),
              skipped: ignored("skipped"),
              expected: rejected("expected"),
            },
          },
        },
      })
      .variant("failed")
      .build();

    const context: Ctx = { test: { n: 0 } };

    defineFlow(testState.idle, {
      signals: {
        go: () =>
          StateResult.transition(testState.loaded({ n: 1 }), testState.loading({ n: 1 }), testState.failed({ n: 1 }), {
            timeoutMs: 200,
          }),
      },
    });

    applyFlow(context, [testState], (sm) => {
      sm.addHandler(testState.loaded.handlers.work, async (_args, { answer }) => answer[outcome]());
    });

    return { context, signals };
  }

  it("expect(OK).done() on a declared transition whose work rejects REJECTS once and leaks no unhandledRejection", async () => {
    const { context, signals } = makeContext("refused");

    // Pending first: otherwise a synchronous Error would also make expect(OK) throw inside the try below.
    const r = dispatch(context, signals.go());
    expect(r.kind).toBe(ResultKind.InTransition);

    let threw = false;
    let finalKind: ResultKind | null = null;
    try {
      const final = await r.expect(ResultKind.OK).done();
      finalKind = final.kind;
    } catch {
      threw = true;
    }

    // settle any leaked microtasks
    await new Promise((r) => setTimeout(r, 0));

    expect(threw).toBe(true);
    expect(finalKind).toBeNull();
    expect(unhandled).toHaveLength(0);
  });

  it("expect(OK).done() on a declared transition whose work resolves OK resolves OK", async () => {
    const { context, signals } = makeContext("worked");

    const final = await dispatch(context, signals.go()).expect(ResultKind.OK).done();

    expect(final.kind).toBe(ResultKind.OK);
    await new Promise((r) => setTimeout(r, 0));
    expect(unhandled).toHaveLength(0);
  });

  it("expect(OK, Ignored).done() multi-kind accepts a work resolving Ignored, which reaches next", async () => {
    const { context, signals } = makeContext("skipped");

    const final = await dispatch(context, signals.go()).expect(ResultKind.OK, ResultKind.Ignored).done();

    expect(final.in(ResultKind.OK, ResultKind.Ignored)).toBe(true);
    expect(String(context.test)).toBe("test.loaded(n=1)");
    await new Promise((r) => setTimeout(r, 0));
    expect(unhandled).toHaveLength(0);
  });

  it("expect(OK, Rejected).done() multi-kind accepts a work resolving Rejected (no throw)", async () => {
    const { context, signals } = makeContext("expected");

    const final = await dispatch(context, signals.go()).expect(ResultKind.OK, ResultKind.Rejected).done();

    expect(final.kind).toBe(ResultKind.Rejected);
    await new Promise((r) => setTimeout(r, 0));
    expect(unhandled).toHaveLength(0);
  });

  it("sync: expect(OK) on a synchronous Rejected result still throws synchronously", () => {
    const result = StateResult.rejected("sync reject");
    expect(() => result.expect(ResultKind.OK)).toThrow();
  });

  /** A target whose `go` enters busy, whose background handler `run` answers `outcome`; busy's row of refused
   * refuses, and its row of broken throws. */
  function makeJob(outcome: "finished" | "refused" | "broken") {
    const go = defineSignal("go");
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ go })
      .variant("idle", { initial: true })
      .variant("busy", {
        handlers: {
          run: {
            on: "background",
            args: () => ({}),
            outcomes: { finished: ok(), refused: rejected(), broken: ok() },
          },
        },
      })
      .variant("done")
      .build();
    defineFlow(job.idle, { signals: { go: (j) => job.busy(j) } });
    defineFlow(job.busy, {
      outcomes: {
        finished: (j) => job.done(j),
        refused: () => StateResult.rejected("not now"),
        broken: () => {
          throw new Error("the row broke");
        },
      },
    });
    defineFlow(job.done, {});
    const context = { job: { n: 0 } };
    applyFlow(context, [job], (sm) =>
      sm.addHandler(job.busy.handlers.run, async (_args, { answer }) => answer[outcome]()),
    );
    return { context, go };
  }

  it("expect(OK) on a send whose step started a background handler is checked at done(), on the merge with its fold: a fold its row refuses makes done() throw, though the send itself is OK, and leaks no unhandledRejection", async () => {
    const { context, go } = makeJob("refused");

    const sent = dispatch(context, go());
    expect(sent.kind).toBe(ResultKind.OK);
    const expected = sent.expect(ResultKind.OK);

    await expect(expected.done()).rejects.toThrow("not now");
    await new Promise((r) => setTimeout(r, 0));
    expect(unhandled).toHaveLength(0);
  });

  it("the final result of a send whose step started a background handler is Rejected when its fold refuses and OK when it finishes: expect() on done()'s result checks that kind", async () => {
    const refused = makeJob("refused");
    const finished = makeJob("finished");

    const rejectedFinal = (await dispatch(refused.context, refused.go()).done()).expect(ResultKind.Rejected);
    const okFinal = await dispatch(finished.context, finished.go()).expect(ResultKind.OK).done();

    expect(rejectedFinal.kind).toBe(ResultKind.Rejected);
    expect(okFinal.kind).toBe(ResultKind.OK);
    expect(String(finished.context.job)).toBe("job.done(n=0)");
  });

  it("a send that waits for background handlers only is checked by its own kind at the call: expect(OK) returns it, expect(Rejected) throws SF066 at once", () => {
    const { context, go } = makeJob("finished");

    const sent = dispatch(context, go());

    expect(sent.expect(ResultKind.OK)).toBe(sent);
    expect(() => sent.expect(ResultKind.Rejected)).toThrow(expect.objectContaining({ code: "SF066" }));
  });

  it("a send that waits for background handlers only is checked again at done(), against the final result: a fold whose row throws makes done() throw SF066 with the row's error as its cause", async () => {
    const { context, go } = makeJob("broken");

    const sent = dispatch(context, go()).expect(ResultKind.OK);

    await expect(sent.done()).rejects.toThrow(
      expect.objectContaining({ code: "SF066", cause: expect.objectContaining({ message: "the row broke" }) }),
    );
  });

  it("a send that waits for background handlers only, with expect(OK) and no done(), leaves no unhandled rejection when the final result is not OK", async () => {
    const { context, go } = makeJob("refused");

    dispatch(context, go()).expect(ResultKind.OK);
    // The background handler answers and its fold runs within this turn.
    await new Promise((r) => setTimeout(r, 0));

    expect(unhandled).toHaveLength(0);
  });

  it("an InTransition result is checked only at done(): expect(OK) returns it at the call, and done() throws SF066 on a Rejected end", async () => {
    const { context, signals } = makeContext("refused");

    const pending = dispatch(context, signals.go());

    expect(pending.kind).toBe(ResultKind.InTransition);
    expect(pending.expect(ResultKind.OK)).toBe(pending);
    await expect(pending.done()).rejects.toThrow(expect.objectContaining({ code: "SF066" }));
  });

  it("a result that does not wait is checked at the call: expect(Ignored) returns it, expect(OK) throws SF066 at once", async () => {
    const { context, go } = makeJob("finished");
    await dispatch(context, go()).done();

    // The variant job.done takes no go, so this send is Ignored and starts nothing.
    const ignoredSend = dispatch(context, go());

    expect(ignoredSend.expect(ResultKind.Ignored)).toBe(ignoredSend);
    expect(() => ignoredSend.expect(ResultKind.OK)).toThrow(expect.objectContaining({ code: "SF066" }));
  });
});
