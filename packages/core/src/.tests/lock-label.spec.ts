import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  consoleLogHandler,
  defineFlow,
  defineSignal,
  defineState,
  lock,
  ok,
  setConsoleLogSilenced,
} from "..";
import type { StateFlowLogEntry } from "../logger";
import { StateResult } from "../result";

/**
 * `lock(target, label)` — an optional label adds one outer console-group level so all the
 * signals dispatched inside a single critical section read as one unit:
 *
 *   ▼ player play request
 *       ▶ [SF/player] play - OK
 *       ▶ [SF/driver] activate - OK
 *
 * Because StateFlow emits each entry asynchronously (`collector.finish().then(emit)`), a naive
 * `console.group()` around the lock body cannot nest the per-signal logs. So a labeled lock
 * BUFFERS its entries and flushes them together — inside one `console.group(label)` /
 * `console.groupEnd()` — when the lock releases. An unlabeled lock is unchanged (immediate emit).
 */
describe("lock(target, label) — grouped logging", () => {
  const signals = {
    go: defineSignal("go"),
    finish: defineSignal("finish"),
    load: defineSignal("load"),
  };

  const s = defineState<{ n: number }>()
    .name("lbl")
    .signals(signals)
    .variant("idle", { initial: true })
    .variant("active")
    .variant("loading")
    .variant("loaded", { async: true })
    .variant("failed")
    .build();

  defineFlow(s.idle, {
    signals: {
      go: (state) => s.active({ n: state.n + 1 }),
      // A declared transition: loading commits at once, and loaded when the transition handler `fetch` of loaded
      // answers fetched.
      load: (state) => StateResult.transition(s.loaded(state), s.loading(state), s.failed(state), { timeoutMs: 1000 }),
    },
  });
  defineFlow(s.active, {
    signals: {
      go: (state) => ({ n: state.n + 1 }),
      finish: (state) => s.idle(state),
    },
  });
  defineFlow(s.loading, {});
  const lblLoaded = defineFlow(s.loaded, {
    handlers: { fetch: { on: "transition", args: () => ({}), outcomes: { fetched: ok() } } },
  });

  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  let app: { lbl: { n: number } };
  let entries: StateFlowLogEntry[];
  let timeline: string[];
  let groupSpy: ReturnType<typeof vi.spyOn>;
  let groupEndSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    app = { lbl: { n: 0 } };
    entries = [];
    timeline = [];

    // This suite asserts the console grouping itself, so opt back into console output
    // (StateFlow silences it by default under vitest).
    setConsoleLogSilenced(false);

    groupSpy = vi.spyOn(console, "group").mockImplementation((...args: unknown[]) => {
      timeline.push(`group:${String(args[0])}`);
    });
    groupEndSpy = vi.spyOn(console, "groupEnd").mockImplementation(() => {
      timeline.push("groupEnd");
    });

    // The console handler's own output: one collapsed group per entry, closed by a groupEnd. The label's group belongs
    // to that handler's output, so it is among the handlers of the flows this suite groups.
    vi.spyOn(console, "groupCollapsed").mockImplementation(() => {
      timeline.push("collapsed");
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});

    const handler = (entry: StateFlowLogEntry): void => {
      entries.push(entry);
      timeline.push(`entry:${entry.signal.split("{")[0]}`);
    };

    applyFlow(
      app,
      [s],
      (sm) => {
        sm.implement(lblLoaded.fetch, async (_args, { answer }) => {
          await Promise.resolve();
          return answer.fetched();
        });
      },
      { logHandlers: [handler, consoleLogHandler] },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setConsoleLogSilenced(null);
  });

  it("buffers entries during the lock and flushes them inside console.group(label) on release", async () => {
    {
      await using send = await lock(app, "play request");
      await send(signals.go()).done();

      // Still inside the lock: nothing emitted yet, no group opened.
      expect(entries).toHaveLength(0);
      expect(groupSpy).not.toHaveBeenCalled();
    }

    // Released: one outer group opened with the label, the entry emitted inside, group closed.
    expect(groupSpy).toHaveBeenCalledTimes(1);
    expect(groupSpy).toHaveBeenCalledWith("play request");
    // Two closes: the entry's own collapsed group, then the label's.
    expect(groupEndSpy).toHaveBeenCalledTimes(2);
    expect(entries).toHaveLength(1);
    expect(entries[0].groupLabel).toBe("play request");
  });

  it("nests entries BETWEEN group() and groupEnd() in dispatch order", async () => {
    {
      await using send = await lock(app, "multi");
      await send(signals.go()).done();
      await send(signals.go()).done();
      await send(signals.finish()).done();
    }

    // The whole timeline proves correct nesting: open → per signal, the entry and its collapsed group (in order) →
    // close.
    expect(timeline).toEqual([
      "group:multi",
      ...["entry:go", "collapsed", "groupEnd"],
      ...["entry:go", "collapsed", "groupEnd"],
      ...["entry:finish", "collapsed", "groupEnd"],
      "groupEnd",
    ]);
    expect(entries.every((e) => e.groupLabel === "multi")).toBe(true);
  });

  it("includes both entries of a declared transition in the group", async () => {
    {
      await using send = await lock(app, "load request");
      await send(signals.load()).done();
    }

    expect(groupSpy).toHaveBeenCalledWith("load request");
    expect(timeline).toEqual([
      "group:load request",
      ...["entry:load", "collapsed", "groupEnd"],
      ...["entry:load", "collapsed", "groupEnd"],
      "groupEnd",
    ]);
    expect(entries.map((e) => [e.transition, e.isAsync, e.groupLabel])).toEqual([
      ["temp", false, "load request"],
      ["final", true, "load request"],
    ]);
  });

  it("opens no console group when the labeled lock dispatched nothing", async () => {
    {
      await using send = await lock(app, "empty");
      void send;
    }

    expect(groupSpy).not.toHaveBeenCalled();
    expect(groupEndSpy).not.toHaveBeenCalled();
    expect(entries).toHaveLength(0);
  });

  it("opens no console group when the console handler is not among the flow's handlers", async () => {
    const elsewhere = { lbl: { n: 0 } };
    const delivered: StateFlowLogEntry[] = [];
    applyFlow(
      elsewhere,
      [s],
      (sm) => {
        sm.implement(lblLoaded.fetch, async (_args, { answer }) => answer.fetched());
      },
      { logHandlers: [(entry) => delivered.push(entry)] },
    );

    {
      await using send = await lock(elsewhere, "logged elsewhere");
      await send(signals.go()).done();
    }

    expect(groupSpy).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].groupLabel).toBe("logged elsewhere");
  });

  it("leaves unlabeled lock() unchanged: immediate emit, no grouping, no groupLabel", async () => {
    {
      await using send = await lock(app);
      await send(signals.go()).done();
    }
    await tick();

    expect(groupSpy).not.toHaveBeenCalled();
    expect(entries).toHaveLength(1);
    expect(entries[0].groupLabel).toBeUndefined();
  });

  /**
   * A lock's release decides the declared events of what committed under the lock, and writes them to an entry of its
   * own, of kind release, once the label's group has closed.
   */
  describe("the release's entry of declared events", () => {
    const counter = defineState<{ n: number }>()
      .name("counter")
      .signals(signals)
      .variant("idle", { initial: true })
      // Decides nothing at n = 2, so a release after two sends decides no event.
      .events({ counted: (before, after) => (before?.n !== after?.n && after?.n !== 2 ? after?.n : undefined) })
      .build();
    defineFlow(counter.idle, { signals: { go: (state) => ({ n: state.n + 1 }) } });

    let counting: { counter: { n: number } };

    beforeEach(() => {
      counting = { counter: { n: 0 } };
      const handler = (entry: StateFlowLogEntry): void => {
        entries.push(entry);
        timeline.push(`entry:${entry.signal.split("{")[0]}`);
      };
      applyFlow(counting, [counter], () => {}, { logHandlers: [handler, consoleLogHandler] });
    });

    it("comes after the labeled group closes, outside it, with no groupLabel", async () => {
      {
        await using send = await lock(counting, "count");
        send(signals.go());
      }
      await tick();

      expect(timeline).toEqual([
        "group:count",
        ...["entry:go", "collapsed", "groupEnd"],
        "groupEnd",
        ...["entry:release", "collapsed", "groupEnd"],
      ]);
      expect(entries[1]).toMatchObject({
        messageKind: "release",
        events: [{ event: "counter.counted", stateName: "counter" }],
      });
      expect(entries[1].groupLabel).toBeUndefined();
    });

    it("is not written when the release decided no event", async () => {
      {
        await using send = await lock(counting, "count twice");
        send(signals.go());
        send(signals.go());
      }
      await tick();

      expect(timeline).toEqual([
        "group:count twice",
        ...["entry:go", "collapsed", "groupEnd"],
        ...["entry:go", "collapsed", "groupEnd"],
        "groupEnd",
      ]);
    });

    it("is not written when only muted sends committed, and the label opens no group", async () => {
      {
        await using send = await lock(counting, "count quietly");
        send(signals.go(), { mute: true });
      }
      await tick();

      expect(timeline).toEqual([]);
      expect(entries).toEqual([]);
    });
  });
});
