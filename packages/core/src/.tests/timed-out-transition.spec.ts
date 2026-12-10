import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addFlowTap,
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FailureData,
  type InstanceOf,
  ok,
  ResultKind,
  StateResult,
  stateVar,
  TransitionAborted,
  timedOut,
} from "..";

/**
 * A transition handler's `timedOut(ms)` bounds the transition. Past `ms` from the start of the work, a handler that has
 * not answered gets that outcome from the engine: it is the handler's record, the transition ends at its failed end
 * with a failure of kind timeout that names the outcome and the handler, the work's signal aborts with a
 * TransitionAborted of kind timeout, and the late answer is dropped. Each handler has exactly one bound: its own
 * timedOut where it declares one, the transition's timeoutMs (default 500 ms) where it declares none.
 */
describe("a transition bounded by its handlers' timedOut", () => {
  const go = defineSignal("go");
  const stop = defineSignal("stop");

  type Conn = { closed: boolean } & Disposable;
  type LinkProps = { conn: DisposableBox<Conn> | null };

  /** A resource whose disposal is seen. */
  const conn = (): Conn => {
    const c = { closed: false, [Symbol.dispose]: () => (c.closed = true) };
    return c;
  };

  /**
   * A link that go takes from idle through opening, transitional, to open, asynchronous, or to failed; stop, as an
   * abort, takes opening back to idle. open's transition handlers are dial, bounded by `dialMs` and answering a
   * connection, and probe, bounded by `probeMs`. `failures` collects what failed's `failure` row gets.
   */
  function defineLink(dialMs: number, probeMs: number, failures: FailureData[] = []) {
    const link = defineState<LinkProps>()
      .name("link")
      .signals({ go, stop })
      .variant("idle", { initial: true })
      .variant("opening", { transitional: true })
      .variant("open", { async: true })
      .variant("failed")
      .build();
    defineFlow(link.idle, {
      signals: { go: (l) => StateResult.transition(link.open(l), link.opening(l), link.failed(l)) },
    });
    defineFlow(link.opening, { signals: { stop: (l) => link.idle(l) } });
    const linkOpen = defineFlow(link.open, {
      handlers: {
        dial: {
          on: "transition",
          args: () => ({}),
          outcomes: {
            dialed: ok<{ conn: DisposableBox<Conn> }>().row((l, { conn }) => ({ ...l, conn })),
            noAnswer: timedOut(dialMs),
          },
        },
        probe: { on: "transition", args: () => ({}), outcomes: { probed: ok(), silent: timedOut(probeMs) } },
      },
    });
    defineFlow(link.failed, {
      failure: (l, failure) => {
        failures.push(failure);
        return l;
      },
    });
    return { link, linkOpen };
  }

  /** A promise of `answer()` after `ms` that does not listen to any signal, as a handler that ignores its abort. */
  const answerAt = <T>(ms: number, answer: () => T): Promise<T> =>
    new Promise((resolve) => setTimeout(() => resolve(answer()), ms));

  /** A target of `link`, with dial answering after `dialAt` ms and probe after `probeAt`; the signals they got. */
  function applyLink({ link, linkOpen }: ReturnType<typeof defineLink>, dialAt: number, probeAt: number) {
    const target = { link: link.idle({ conn: null }) };
    const signals: AbortSignal[] = [];
    const conns: Conn[] = [];
    applyFlow(target, [link], (sm) => {
      sm.implement(linkOpen.dial, (_args, { answer, signal }) => {
        signals.push(signal);
        return answerAt(dialAt, () => {
          const c = conn();
          conns.push(c);
          return answer.dialed({ conn: DisposableBox.of<Conn>(c) });
        });
      });
      sm.implement(linkOpen.probe, (_args, { answer }) => answerAt(probeAt, answer.probed));
    });
    return { target, signals, conns, variant: () => String(stateVar(target.link)) };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a work that answers within its handlers' bounds reaches the next state, and no other deadline runs: the default 500 ms does not apply", async () => {
    const flow = defineLink(800, 900);
    const { target, variant } = applyLink(flow, 600, 700);

    const r = dispatch(target, go());
    await vi.advanceTimersByTimeAsync(700);

    expect(variant()).toBe("link.open");
    const done = await r.done();
    expect(done.kind).toBe(ResultKind.OK);
    expect(done.outcomes.map(({ handler, name }) => `${handler}:${name}`)).toEqual([
      "link.open.dial:dialed",
      "link.open.probe:probed",
    ]);
  });

  it("a handler late past its timedOut ends the transition at its failed end: the failure names the outcome and the handler with kind timeout, the record is that outcome, the signal aborts with kind timeout, and the late answer is dropped and its box disposed", async () => {
    const failures: FailureData[] = [];
    const flow = defineLink(50, 100, failures);
    const { target, signals, conns, variant } = applyLink(flow, 80, 10);

    const r = dispatch(target, go());
    await vi.advanceTimersByTimeAsync(50);

    expect(variant()).toBe("link.failed");
    expect(failures).toEqual([
      { kind: "timeout", reason: "noAnswer", error: undefined, outcome: "noAnswer", handler: "link.open.dial" },
    ]);
    const reason = signals[0]?.reason as TransitionAborted;
    expect(reason).toBeInstanceOf(TransitionAborted);
    // A StateFlowError's message goes on with its code and its fix.
    expect([reason.kind, reason.code, reason.message.split(" [")[0]]).toEqual([
      "timeout",
      "SF035",
      "link did not reach link.open within 50 ms",
    ]);
    const done = await r.done();
    // As for a handler's refusal: a Rejected with the outcome's message.
    expect([done.kind, done.message]).toEqual([ResultKind.Rejected, "noAnswer"]);
    expect(done.outcomes.map(({ handler, kind, name }) => [handler, kind, name])).toEqual([
      ["link.open.dial", "rejected", "noAnswer"],
      ["link.open.probe", "ok", "probed"],
    ]);

    await vi.advanceTimersByTimeAsync(30);
    expect(variant()).toBe("link.failed");
    expect(target.link.conn).toBeNull();
    expect(conns.map((c) => c.closed)).toEqual([true]);
  });

  it("the taps are told the timedOut as the work's handled before its end, which lists no unsettled work; the late answer is told after it", async () => {
    const flow = defineLink(50, 100);
    const { target } = applyLink(flow, 80, 10);
    const told: string[] = [];
    const leave = addFlowTap({
      dispatched() {},
      handled(_t, kind, call, result) {
        told.push(`${kind} ${call.name} ${result.outcomeName}`);
      },
      ended(_t, step) {
        told.push(`ended ${step.transition} unsettled ${step.unsettled.length}`);
      },
    });

    dispatch(target, go());
    await vi.advanceTimersByTimeAsync(80);
    leave();

    expect(told).toEqual([
      "ended temp unsettled 0",
      "transition link probed",
      "transition link noAnswer",
      "ended failed unsettled 0",
      "transition link dialed",
    ]);
  });

  it("each handler runs against its own bound: the shorter one late ends the transition at its bound, naming that handler", async () => {
    const failures: FailureData[] = [];
    const flow = defineLink(200, 20, failures);
    const { target, variant } = applyLink(flow, 10, 40);

    dispatch(target, go());
    await vi.advanceTimersByTimeAsync(19);
    expect(variant()).toBe("link.opening");
    await vi.advanceTimersByTimeAsync(1);

    expect(variant()).toBe("link.failed");
    expect(failures.map(({ kind, outcome, handler }) => [kind, outcome, handler])).toEqual([
      ["timeout", "silent", "link.open.probe"],
    ]);
  });

  it("a handler that answered no longer bounds the work: the other one's longer bound runs on", async () => {
    const flow = defineLink(20, 200);
    const { target, variant } = applyLink(flow, 10, 150);

    dispatch(target, go());
    await vi.advanceTimersByTimeAsync(150);

    expect(variant()).toBe("link.open");
  });

  /**
   * A work that mixes the two bounds: room lit's light declares no timedOut, the transition's default timeoutMs of
   * 500 ms bounds it; the nested door's swing declares timedOut(`swingMs`). `failures` collects what failed's `failure`
   * row gets. Light answers after `lightAt` ms and swing after `swingAt`.
   */
  function applyMixedRoom(swingMs: number, lightAt: number, swingAt: number) {
    const failures: FailureData[] = [];
    const door = defineState<{ n: number }>()
      .name("door")
      .variant("shut", { initial: true })
      .variant("open", { async: true })
      .build();
    const doorOpen = defineFlow(door.open, {
      handlers: { swing: { on: "transition", args: () => ({}), outcomes: { swung: ok(), stuck: timedOut(swingMs) } } },
    });
    const room = defineState<{ door: InstanceOf<typeof door> }>()
      .name("room")
      .holds({ door })
      .signals({ go })
      .variant("dark", { initial: true })
      .variant("lit", { async: true })
      .variant("failed")
      .build();
    defineFlow(room.dark, {
      signals: {
        go: (r) => StateResult.transition(room.lit({ door: door.open(r.door) }), room.dark(r), room.failed(r)),
      },
    });
    const roomLit = defineFlow(room.lit, {
      handlers: { light: { on: "transition", args: () => ({}), outcomes: { on: ok() } } },
    });
    defineFlow(room.failed, {
      failure: (r, failure) => {
        failures.push(failure);
        return r;
      },
    });
    const target = { room: room.dark({ door: door.shut({ n: 0 }) }) };
    applyFlow(target, [room], (sm) => {
      sm.implement(roomLit.light, (_args, { answer }) => answerAt(lightAt, answer.on));
      sm.implement(doorOpen.swing, (_args, { answer }) => answerAt(swingAt, answer.swung));
    });
    return { target, failures, variant: () => String(stateVar(target.room)) };
  }

  it("in a mixed work, a handler with no timedOut late past the transition's timeoutMs, default 500 ms, ends it as the timeoutMs does: SF035, kind timeout, no outcome", async () => {
    const { target, failures, variant } = applyMixedRoom(1000, 800, 10);

    const r = dispatch(target, go());
    await vi.advanceTimersByTimeAsync(499);
    expect(variant()).toBe("room.dark");
    await vi.advanceTimersByTimeAsync(1);

    expect(variant()).toBe("room.failed");
    expect(failures.map(({ kind, outcome, handler }) => [kind, outcome, handler])).toEqual([
      ["timeout", undefined, undefined],
    ]);
    const done = await r.done();
    expect([done.kind, done.code, done.error?.message.split(" [")[0]]).toEqual([
      ResultKind.Error,
      "SF035",
      "room did not reach room.lit within 500 ms",
    ]);
  });

  it("in a mixed work, a handler late past its own timedOut ends the transition with that outcome", async () => {
    const { target, failures, variant } = applyMixedRoom(30, 10, 100);

    const r = dispatch(target, go());
    await vi.advanceTimersByTimeAsync(30);

    expect(variant()).toBe("room.failed");
    expect(failures.map(({ kind, outcome, handler }) => [kind, outcome, handler])).toEqual([
      ["timeout", "stuck", "door.open.swing"],
    ]);
    expect((await r.done()).message).toBe("stuck");
  });

  it("an accepted abort waits for the work until the last deadline of a handler that has not answered", async () => {
    const flow = defineLink(50, 200);
    const { target, variant } = applyLink(flow, 1000, 1000);

    dispatch(target, go());
    const aborted = dispatch(target, stop(), { abort: true });
    let settled = false;
    aborted.done().then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(199);
    expect([variant(), settled]).toEqual(["link.opening", false]);
    await vi.advanceTimersByTimeAsync(1);

    expect([variant(), settled]).toEqual(["link.idle", true]);
    expect((await aborted.done()).kind).toBe(ResultKind.OK);
  });

  it("an accepted abort's wait ends once every handler that is still within its bound has answered", async () => {
    const flow = defineLink(50, 200);
    const { target, variant } = applyLink(flow, 1000, 120);

    dispatch(target, go());
    const aborted = dispatch(target, stop(), { abort: true });
    // dial passes its deadline at 50 ms; probe answers at 120 ms, before its own.
    await vi.advanceTimersByTimeAsync(120);

    expect(variant()).toBe("link.idle");
    expect((await aborted.done()).kind).toBe(ResultKind.OK);
  });
});
