import { describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  isIn,
  listen,
  StateFlowError,
  type StateFlowLogEntry,
  settled,
  stateVar,
  watch,
} from "..";

/**
 * Events declared on a state (`.events()`): with no lock held, each is decided at once after a commit, on the states
 * of the last delivery point and the committed ones, reaches its listeners on a later turn, and is listed in the
 * commit's entry. Then what only the older API has: an event a StateManager defines, emitted through the target, and a
 * watch.
 */
describe("events and watches", () => {
  const signals = { bump: defineSignal("bump"), go: defineSignal("go"), back: defineSignal("back") };

  describe("declared events", () => {
    it("an event reaches its listener on a later turn after a commit its builder gives a payload for; before is the last delivery point's instance, the initial one first; the entry lists the event it decided, and nothing for one that gave none", async () => {
      const counter = defineState<{ n: number }>()
        .name("counter")
        .signals(signals)
        .variant("idle", { initial: true })
        .variant("active")
        .events({
          grew: (before, after) =>
            before !== undefined && after !== undefined && after.n > before.n ? after.n : undefined,
        })
        .build();
      defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }), go: (s) => counter.active(s) } });
      const entries: StateFlowLogEntry[] = [];
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
      const heard: number[] = [];
      listen(target, counter.events.grew, (n) => heard.push(n));

      dispatch(target, signals.bump());
      expect(heard).toEqual([]);
      await settled(target);
      expect(heard).toEqual([1]);
      expect(entries[0]?.events).toEqual([{ event: "counter.grew", stateName: "counter" }]);

      dispatch(target, signals.go());
      await settled(target);
      expect(heard).toEqual([1]);
      expect(entries[1]?.events).toEqual([]);
    });

    it("an event on a variant's entry needs no data of the state: its builder gives a constant, which the listener hears once per entry", async () => {
      const counter = defineState<{ n: number }>()
        .name("counter")
        .signals(signals)
        .variant("idle", { initial: true })
        .variant("active")
        .events({ activated: (before, after) => (isIn(after, "active") && !isIn(before, "active") ? true : undefined) })
        .build();
      defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }), go: (s) => counter.active(s) } });
      defineFlow(counter.active, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {});
      const heard: boolean[] = [];
      listen(target, counter.events.activated, (payload) => heard.push(payload));

      dispatch(target, signals.bump());
      dispatch(target, signals.go());
      dispatch(target, signals.bump());
      await settled(target);
      expect(heard).toEqual([true]);
    });

    it("a state's events are decided and delivered in declaration order after one commit", async () => {
      const counter = defineState<{ n: number }>()
        .name("counter")
        .signals(signals)
        .variant("idle", { initial: true })
        .events({
          first: (before, after) => (before?.n !== after?.n ? "first" : undefined),
          second: (before, after) => (before?.n !== after?.n ? "second" : undefined),
        })
        .build();
      defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {});
      const heard: string[] = [];
      listen(target, counter.events.second, (name) => heard.push(name));
      listen(target, counter.events.first, (name) => heard.push(name));

      dispatch(target, signals.bump());
      await settled(target);
      expect(heard).toEqual(["first", "second"]);
    });

    it("a throwing builder is listed with its throw in the entry, reported on console.error, and delivers nothing; the commit stands", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const counter = defineState<{ n: number }>()
          .name("counter")
          .signals(signals)
          .variant("idle", { initial: true })
          .events({
            broken: () => {
              throw new Error("no");
            },
          })
          .build();
        defineFlow(counter.idle, { signals: { bump: (s) => ({ n: s.n + 1 }) } });
        const entries: StateFlowLogEntry[] = [];
        const target = { counter: { n: 0 } };
        applyFlow(target, [counter], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
        const heard: unknown[] = [];
        listen(target, counter.events.broken, (payload) => heard.push(payload));

        dispatch(target, signals.bump());
        await settled(target);
        expect(target.counter.n).toBe(1);
        expect(heard).toEqual([]);
        expect(entries[0]?.events).toEqual([
          { event: "counter.broken", stateName: "counter", error: expect.stringContaining("no") },
        ]);
        expect(error).toHaveBeenCalledWith(
          "[SF/Object] the builder of counter.broken on counter threw:",
          expect.any(Error),
        );
      } finally {
        error.mockRestore();
      }
    });
  });

  describe("events a StateManager defines, and watches", () => {
    const cnt = defineState<{ n: number }>()
      .name("cnt")
      .signals(signals)
      .variant("idle", { initial: true })
      .variant("active")
      .build();
    const aux = defineState<{ m: number }>().name("aux").signals(signals).variant("only", { initial: true }).build();
    defineFlow(cnt.idle, { signals: { bump: (s) => ({ n: s.n + 1 }), go: (s) => cnt.active(s) } });
    defineFlow(cnt.active, { signals: { bump: (s) => ({ n: s.n + 1 }), back: (s) => cnt.idle(s) } });
    defineFlow(aux.only, { signals: { bump: (s) => ({ m: s.m + 1 }) } });

    /** A target that records what it emits. */
    class Target {
      cnt = { n: 0 };
      aux = { m: 0 };
      readonly emitted: unknown[][] = [];
      emit(...args: unknown[]): void {
        this.emitted.push(args);
      }
    }
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    function flow(initializer: Parameters<typeof applyFlow<[typeof cnt, typeof aux]>>[2]): {
      target: Target;
      entries: StateFlowLogEntry[];
    } {
      const target = new Target();
      const entries: StateFlowLogEntry[] = [];
      applyFlow(target, [cnt, aux], initializer, { logHandlers: [(entry) => entries.push(entry)] });
      return { target, entries };
    }

    it("an event fires on a later turn after the commit its predicate accepts, with its payload; prev is the previous commit's states, the initial ones first; the entry records an event that fires under observers with the changed states, and nothing for one that does not", async () => {
      const { target, entries } = flow((sm) => {
        sm.defineEvent(
          "grew",
          (cur, prev) => cur.cnt.n > prev.cnt.n,
          (cur) => cur.cnt.n,
        );
      });

      dispatch(target, signals.bump());
      expect(target.emitted).toEqual([]);
      await tick();
      expect(target.emitted).toEqual([["grew", 1]]);
      expect(entries[0]?.observers).toEqual([{ observerName: "event:grew", stateName: "cnt,aux", needObserve: true }]);

      dispatch(target, signals.go());
      await tick();
      expect(target.emitted).toEqual([["grew", 1]]);
      expect(entries[1]?.observers).toEqual([]);
    });

    it("an event on a variant's entry needs no payload: the emit carries the name alone", async () => {
      const { target } = flow((sm) => {
        sm.defineEvent(
          "activated",
          (cur, prev) => stateVar(cur.cnt) !== stateVar(prev.cnt) && stateVar(cur.cnt) === cnt.active,
        );
      });
      dispatch(target, signals.bump());
      dispatch(target, signals.go());
      dispatch(target, signals.bump());
      await tick();
      expect(target.emitted).toEqual([["activated"]]);
    });

    it("events fire in definition order after one commit", async () => {
      const { target } = flow((sm) => {
        sm.defineEvent("first", (cur, prev) => cur.cnt.n !== prev.cnt.n);
        sm.defineEvent("second", (cur, prev) => cur.aux.m !== prev.aux.m);
      });
      dispatch(target, signals.bump());
      await tick();
      expect(target.emitted).toEqual([["first"], ["second"]]);
    });

    it("a throwing predicate is the entry's observer error and emits nothing; the commit stands", async () => {
      const { target, entries } = flow((sm) => {
        sm.defineEvent("broken", () => {
          throw new Error("no");
        });
      });
      dispatch(target, signals.bump());
      await tick();
      expect(target.cnt.n).toBe(1);
      expect(target.emitted).toEqual([]);
      expect(entries[0]?.observers).toEqual([
        {
          observerName: "event:broken",
          stateName: "cnt,aux",
          needObserve: false,
          error: expect.stringContaining("no"),
        },
      ]);
    });

    it("applyFlow refuses an event on a target without emit", () => {
      const target = { cnt: { n: 0 }, aux: { m: 0 } };
      expect(() =>
        applyFlow(target, [cnt, aux], (sm) => {
          sm.defineEvent("grew", (cur, prev) => cur.cnt.n > prev.cnt.n);
        }),
      ).toThrow(StateFlowError);
      expect(() =>
        applyFlow({ cnt: { n: 0 }, aux: { m: 0 } }, [cnt, aux], (sm) => {
          sm.defineEvent("grew", (cur, prev) => cur.cnt.n > prev.cnt.n);
        }),
      ).toThrow("emit");
    });

    it("a watch runs its callback with the two snapshots when its predicate accepts a commit, its disposer stops it, and a disposed flow refuses a new one", async () => {
      const { target, entries } = flow(() => {});
      const seen: Array<[number, number]> = [];
      const w = watch(
        target,
        (cur, prev) => cur.cnt.n !== prev.cnt.n,
        (cur, prev) => seen.push([cur.cnt.n, prev.cnt.n]),
      );

      dispatch(target, signals.bump());
      dispatch(target, signals.go());
      await tick();
      expect(seen).toEqual([[1, 0]]);
      expect(entries[0]?.observers[0]).toMatchObject({
        observerName: expect.stringMatching(/^watch:/),
        needObserve: true,
      });

      w[Symbol.dispose]();
      dispatch(target, signals.bump());
      await tick();
      expect(seen).toEqual([[1, 0]]);

      disposeFlow(target);
      expect(() =>
        watch(
          target,
          () => true,
          () => {},
        ),
      ).toThrow("is disposed");
    });
  });
});
