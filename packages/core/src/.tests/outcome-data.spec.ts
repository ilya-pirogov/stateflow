import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowChange,
  type HandlerRef,
  type InstanceOf,
  type Items,
  isIn,
  listen,
  lock,
  ok,
  type ReducerContext,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  subscribeFlow,
} from "..";

/**
 * Outcomes with data: an enter or update handler declared in a variant's defineFlow answers an ok outcome with data, and
 * after the enter phase the row on the outcome's declaration folds its data into the instance entered or updated, which
 * is what commits. Every definition with reducers is made inside its test, because defineFlow binds once per variant.
 */
describe("outcomes with data", () => {
  const load = defineSignal("load");
  const stop = defineSignal("stop");

  // Log entries are delivered after the dispatch returns; events and subscribers on a 0 ms timer.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  type Manifest = { url: string };
  type DriverProps = { url: string; manifest: Manifest | null; seen: string[] };

  /** A hand-written parser of loaded's data: an object whose manifest has a string `url`, which it trims. */
  const parseLoaded = (data: unknown): { manifest: Manifest } => {
    const url = (data as { manifest?: { url?: unknown } } | null)?.manifest?.url;
    if (typeof url !== "string") {
      throw new TypeError("a manifest needs a url");
    }
    return { manifest: { url: url.trim() } };
  };

  /** A driver: idle (initial), active and failed. */
  const defineDriver = () =>
    defineState<DriverProps>()
      .name("driver")
      .signals({ load, stop })
      .variant("idle", { initial: true })
      .variant("active")
      .variant("failed")
      .build();
  type Driver = ReturnType<typeof defineDriver>;

  /** The rows of active's outcomes with data, by default putting the manifest and appending each note. */
  type DriverFolds = {
    loaded: (s: DriverProps, data: { manifest: Manifest }, ctx: ReducerContext) => DriverProps;
    noted: (s: DriverProps, data: { note: string }) => DriverProps;
  };
  const driverFolds: DriverFolds = {
    loaded: (s, data) => ({ ...s, manifest: data.manifest }),
    noted: (s, { note }) => ({ ...s, seen: [...s.seen, note] }),
  };

  /**
   * active's flow: stop moves it to idle, and it declares two enter handlers: fetch, which answers loaded with a
   * manifest or fetched without data, and check, which answers checked, noted with a note, or refusedCheck. `folds` are
   * the rows of loaded and noted.
   */
  function defineActive(driver: Driver, folds: DriverFolds = driverFolds) {
    return defineFlow(driver.active, {
      signals: { stop: (s) => driver.idle({ ...s, manifest: null }) },
      handlers: {
        fetch: {
          on: "enter",
          args: (d) => ({ url: d.url }),
          outcomes: { loaded: ok<{ manifest: Manifest }>().row(folds.loaded), fetched: ok() },
        },
        check: {
          on: "enter",
          args: () => ({}),
          outcomes: { checked: ok(), noted: ok<{ note: string }>().row(folds.noted), refusedCheck: rejected("no") },
        },
      },
    });
  }
  type DriverRefs = ReturnType<typeof defineActive>;

  /** idle -> active on load, and active's flow with its default rows; returns active's refs. */
  function defineDriverFlow(driver: Driver): DriverRefs {
    defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
    return defineActive(driver);
  }

  type DriverTarget = { driver: InstanceOf<Driver> };

  /**
   * `setup`, then each of `defaults`, through a copy of `sm` whose addHandler registers a handler only the first time
   * it is given one, so each default stands in for a handler `setup` left unregistered: the target's first send needs
   * every declared handler, and a second addHandler of one handler throws. The copy's `implementation: never` accepts
   * any handler's implementation.
   */
  function withDefaults(
    setup: (sm: StateManager) => void,
    ...defaults: Array<(sm: StateManager) => void>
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
      for (const register of defaults) {
        register(once);
      }
    };
  }

  /** The driver's defaults: fetch answers fetched, check answers checked. */
  const driverDefaults =
    ({ fetch, check }: DriverRefs) =>
    (sm: StateManager): void => {
      sm.addHandler(fetch, (_args, { answer }) => answer.fetched());
      sm.addHandler(check, (_args, { answer }) => answer.checked());
    };

  function makeDriver(
    driver: Driver,
    refs: DriverRefs,
    setup: (sm: StateManager) => void,
    entries: StateFlowLogEntry[] = [],
  ) {
    const target = { driver: { url: "", manifest: null, seen: [] } };
    applyFlow(target, [driver], withDefaults(setup, driverDefaults(refs)), {
      logHandlers: [(entry) => entries.push(entry)],
    });
    return target as unknown as DriverTarget;
  }

  describe("the handlers group", () => {
    it("defineFlow returns a ref per declared handler, frozen; a flow that declares none returns an empty one", () => {
      const driver = defineDriver();
      const idle = defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      const active = defineActive(driver);

      expect(Object.keys(active)).toEqual(["fetch", "check"]);
      expect(Object.isFrozen(active)).toBe(true);
      expect(Object.keys(idle)).toEqual([]);
      expect(Object.isFrozen(idle)).toBe(true);
    });

    it("an enter handler that throws while it builds its answer is an entry failure: the dispatch is an Error and nothing commits", () => {
      const driver = defineDriver();
      const refs = defineDriverFlow(driver);
      const target = makeDriver(driver, refs, (sm) => {
        // The implementation parses what the world gave it before it answers, so its parser's throw is its own.
        sm.addHandler(refs.fetch, (_args, { answer }) => answer.loaded(parseLoaded({ manifest: { url: 1 } })));
      });
      const before = target.driver;

      const result = dispatch(target, load());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe("a manifest needs a url");
      expect(target.driver).toBe(before);
    });
  });

  describe("the fold", () => {
    it("a row gets the entered instance as the signal reducer declared it, the outcome's data and ctx, and its return commits", () => {
      const driver = defineDriver();
      defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      const args: unknown[][] = [];
      const refs = defineActive(driver, {
        loaded: (s, data, ctx) => {
          args.push([String(s), data, ctx.parent, ctx.key]);
          return { ...s, manifest: data.manifest };
        },
        noted: (s) => s,
      });
      const target = makeDriver(driver, refs, (sm) => {
        // The parser trims the url, so the row's data shows it gets what the answer carried.
        sm.addHandler(refs.fetch, ({ url }, { answer }) =>
          answer.loaded(parseLoaded({ manifest: { url: ` ${url} ` } })),
        );
      });

      expect(dispatch(target, load()).kind).toBe(ResultKind.OK);

      expect(args).toEqual([
        ["driver.active(url=u manifest=N seen=[])", { manifest: { url: "u" } }, undefined, undefined],
      ]);
      expect(target.driver.manifest).toEqual({ url: "u" });
    });

    it("outcomes fold in the order of the handlers' declaration, each on the last fold; an ok outcome without data folds nothing", () => {
      const notes = defineState<DriverProps>()
        .name("driver")
        .signals({ load })
        .variant("idle", { initial: true })
        .variant("active")
        .build();
      defineFlow(notes.idle, { signals: { load: (s) => notes.active({ ...s, url: "u" }) } });
      const notesActive = defineFlow(notes.active, {
        handlers: {
          first: {
            on: "enter",
            args: () => ({}),
            outcomes: { noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, seen: [...s.seen, note] })) },
          },
          plain: { on: "enter", args: () => ({}), outcomes: { passed: ok() } },
          second: {
            on: "enter",
            args: () => ({}),
            outcomes: { noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, seen: [...s.seen, note] })) },
          },
        },
      });
      const target = { driver: { url: "", manifest: null, seen: [] } };
      applyFlow(target, [notes], (sm) => {
        // Registered in the reverse of their declaration, so the folds show which order counts.
        sm.addHandler(notesActive.second, (_args, { answer }) => answer.noted({ note: "second" }));
        sm.addHandler(notesActive.plain, (_args, { answer }) => answer.passed());
        sm.addHandler(notesActive.first, (_args, { answer }) => answer.noted({ note: "first" }));
      });

      dispatch(target, load());

      expect((target as unknown as { driver: InstanceOf<typeof notes> }).driver.seen).toEqual(["first", "second"]);

      // With only outcomes without data, the instance the reducer declared is the one that commits.
      const plain = defineDriver();
      let declared: unknown;
      defineFlow(plain.idle, {
        signals: {
          load: (s) => {
            declared = plain.active({ ...s, url: "u" });
            return declared as InstanceOf<Driver>;
          },
        },
      });
      const plainRefs = defineActive(plain, { loaded: (s) => s, noted: (s) => s });
      const plainTarget = makeDriver(plain, plainRefs, () => {});

      dispatch(plainTarget, load());

      expect(plainTarget.driver).toBe(declared);
    });

    it("outcomes of several entered nodes fold in the order of the enter calls (ctx.parent and def(ctx) read the target as folded so far)", () => {
      const add = defineSignal("add");
      const cell = defineState<{ id: string; n: number }>()
        .name("cell")
        .variant("empty", { initial: true })
        .variant("full")
        .build();
      const grid = defineState<{ cells: Items<typeof cell> }>()
        .name("grid")
        .holds({ cells: cell })
        .signals({ add })
        .variant("open", { initial: true })
        .build();
      defineFlow(grid.open, {
        signals: {
          add: (g) => ({
            cells: g.cells.with("a", cell.full({ id: "a", n: 0 })).with("b", cell.full({ id: "b", n: 0 })),
          }),
        },
      });
      const counter = defineState<{ total: number }>()
        .name("counter")
        .signals({ add })
        .variant("zero", { initial: true })
        .variant("counted")
        .build();
      defineFlow(counter.zero, { signals: { add: (c) => counter.counted(c) } });
      const reads: unknown[] = [];
      // b's row reads a through ctx.parent, folded first; counter's row reads the grid through grid(ctx).
      const { fill } = defineFlow(cell.full, {
        handlers: {
          fill: {
            on: "enter",
            args: (_c, ctx) => ({ key: ctx.key }),
            outcomes: {
              filled: ok<{ n: number }>().row((c, { n }, ctx: ReducerContext) => {
                const parent = ctx.parent as InstanceOf<typeof grid>;
                reads.push(`${c.id} sees a=${parent.cells.get("a")?.n}`);
                return { ...c, n };
              }),
            },
          },
        },
      });
      const { sum } = defineFlow(counter.counted, {
        handlers: {
          sum: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              summed: ok<{ total: number }>().row((c, { total }, ctx) => {
                const cells = [...grid(ctx).cells.values()];
                reads.push(`counter sees ${cells.map((x) => x.n).join(",")}`);
                return { ...c, total };
              }),
            },
          },
        },
      });
      const target = { grid: { cells: cell.items() }, counter: { total: 0 } };
      applyFlow(target, [grid, counter], (sm) => {
        sm.addHandler(fill, ({ key }, { answer }) => answer.filled({ n: key === "a" ? 1 : 2 }));
        sm.addHandler(sum, (_args, { answer }) => answer.summed({ total: 3 }));
      });
      const typed = target as unknown as { grid: InstanceOf<typeof grid>; counter: InstanceOf<typeof counter> };

      expect(dispatch(target, add()).kind).toBe(ResultKind.OK);

      expect(reads).toEqual(["a sees a=0", "b sees a=1", "counter sees 1,2"]);
      expect([...typed.grid.cells.values()].map((x) => x.n)).toEqual([1, 2]);
      expect(typed.counter.total).toBe(3);
    });

    it("a row of an Items element reads the element's key as ctx.key", () => {
      const add = defineSignal("add");
      const cell = defineState<{ n: number }>().name("cell").variant("full", { initial: true }).build();
      const keys: unknown[] = [];
      const { fill } = defineFlow(cell.full, {
        handlers: {
          fill: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              filled: ok<{ n: number }>().row((c, { n }, ctx) => {
                keys.push(ctx.key);
                return { ...c, n };
              }),
            },
          },
        },
      });
      const grid = defineState<{ cells: Items<typeof cell> }>()
        .name("grid")
        .holds({ cells: cell })
        .signals({ add })
        .variant("open", { initial: true })
        .build();
      defineFlow(grid.open, { signals: { add: (g) => ({ cells: g.cells.with("k", cell.full({ n: 0 })) }) } });
      const target = { grid: { cells: cell.items() } };
      applyFlow(target, [grid], (sm) => {
        sm.addHandler(fill, (_args, { answer }) => answer.filled({ n: 5 }));
      });

      dispatch(target, add());

      expect(keys).toEqual(["k"]);
    });

    it("the enter phase sees the instance as the reducer declared it; the commit, commit handlers, events and subscribers see it folded", async () => {
      // The driver's shape, with a commit handler on active and an event that tells the manifest active holds.
      const driver = defineState<DriverProps>()
        .name("driver")
        .signals({ load, stop })
        .variant("idle", { initial: true })
        .variant("active")
        .variant("failed")
        .events({ activeManifest: (_before, after) => (isIn(after, "active") ? after.manifest?.url : undefined) })
        .build();
      defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      const driverActive = defineFlow(driver.active, {
        handlers: {
          fetch: {
            on: "enter",
            args: (d, ctx) => ({
              url: d.manifest?.url,
              snapshot: (ctx.read("driver") as unknown as DriverProps).manifest?.url,
            }),
            outcomes: { loaded: ok<{ manifest: Manifest }>().row((s, data) => ({ ...s, manifest: data.manifest })) },
          },
          check: { on: "enter", args: (d) => ({ url: d.manifest?.url }), outcomes: { checked: ok() } },
          announce: {
            on: "commit",
            args: (d, ctx) => ({
              url: d.manifest?.url,
              snapshot: (ctx.read("driver") as unknown as DriverProps).manifest?.url,
            }),
            outcomes: { announced: ok() },
          },
        },
      });
      const seen: string[] = [];
      const target = { driver: { url: "", manifest: null, seen: [] } };
      applyFlow(target, [driver], (sm) => {
        sm.addHandler(driverActive.fetch, ({ url, snapshot }, { answer }) => {
          seen.push(`enter 1: ${url} / snapshot ${snapshot}`);
          return answer.loaded({ manifest: { url: "m" } });
        });
        sm.addHandler(driverActive.check, ({ url }, { answer }) => {
          seen.push(`enter 2: ${url}`);
          return answer.checked();
        });
        sm.addHandler(driverActive.announce, ({ url, snapshot }, { answer }) => {
          seen.push(`commit: ${url} / snapshot ${snapshot}`);
          return answer.announced();
        });
      });
      const typed = target as unknown as { driver: InstanceOf<typeof driver> };
      using _listener = listen(target, driver.events.activeManifest, (url) => {
        seen.push(`event: ${url}`);
      });
      const changes: FlowChange[] = [];
      using _sub = subscribeFlow(target, (change) => changes.push(change));

      dispatch(target, load());
      await tick();

      expect(seen).toEqual([
        "enter 1: undefined / snapshot undefined",
        "enter 2: undefined",
        "commit: m / snapshot m",
        "event: m",
      ]);
      expect(typed.driver.manifest).toEqual({ url: "m" });
      expect(changes.map((change) => change.next)).toEqual([typed.driver]);
    });

    it("the entry's stateChanges show the fold, as finalStates do; a refused step's show its attempt", async () => {
      const driver = defineDriver();
      const refs = defineDriverFlow(driver);
      const entries: StateFlowLogEntry[] = [];
      let refuse = false;
      const target = makeDriver(
        driver,
        refs,
        (sm) => {
          sm.addHandler(refs.fetch, (_args, { answer }) => answer.loaded({ manifest: { url: "m" } }));
          sm.addHandler(refs.check, (_args, { answer }) => (refuse ? answer.refusedCheck() : answer.checked()));
        },
        entries,
      );

      dispatch(target, load());
      dispatch(target, stop());
      refuse = true;
      dispatch(target, load());
      await tick();

      expect(entries[0].stateChanges).toEqual([
        {
          stateName: "driver",
          oldState: "driver.idle(url= manifest=N seen=[])",
          newState: "driver.active(url=u manifest.url=m seen=[])",
        },
      ]);
      expect(entries[0].finalStates).toEqual({ driver: "driver.active(url=u manifest.url=m seen=[])" });
      expect(entries[0].handlerResults.map((line) => line.result)).toEqual(["OK(loaded)", "OK(checked)"]);
      // Refused: the attempt, as the reducer declared it, before any fold.
      expect(entries[2].stateChanges).toEqual([
        {
          stateName: "driver",
          oldState: "driver.idle(url=u manifest=N seen=[])",
          newState: "driver.active(url=u manifest=N seen=[])",
        },
      ]);
    });

    it("an update handler's outcome with data folds into the new instance in the same step: the update handler sees it unfolded, the events and the entry see it folded", async () => {
      // The driver's shape, whose active declares an update handler that notes the url, and an event that tells the
      // notes of every new instance of active.
      const driver = defineState<DriverProps>()
        .name("driver")
        .signals({ load, stop })
        .variant("idle", { initial: true })
        .variant("active")
        .variant("failed")
        .events({
          notes: (before, after) =>
            isIn(before, "active") && isIn(after, "active") && before !== after ? after.seen.join(" ") : undefined,
        })
        .build();
      defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      // On active, load updates: a new instance of the same variant.
      const { track } = defineFlow(driver.active, {
        signals: { load: (s) => ({ ...s, url: `${s.url}!` }) },
        handlers: {
          track: {
            on: "update",
            args: (d) => ({ url: d.url }),
            outcomes: { noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, seen: [...s.seen, note] })) },
          },
        },
      });
      const seen: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { driver: { url: "", manifest: null, seen: [] } };
      const typed = target as unknown as { driver: InstanceOf<typeof driver> };
      applyFlow(
        target,
        [driver],
        (sm) => {
          // The handler reads the notes from the target, which holds the instance before the step until it commits.
          // track's builder reads only the url: one that read the notes, which noted appends to, would change with
          // every fold, so the step would never settle (the next case).
          sm.addHandler(track, ({ url }, { answer }) => {
            seen.push(`update ${typed.driver.url} -> ${url}, seen [${typed.driver.seen.join(" ")}]`);
            return answer.noted({ note: url });
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      dispatch(target, load());
      using _listener = listen(target, driver.events.notes, (notes) => {
        seen.push(`event: seen [${notes}]`);
      });

      expect(dispatch(target, load()).kind).toBe(ResultKind.OK);
      await tick();

      expect(seen).toEqual(["update u -> u!, seen []", "event: seen [u!]"]);
      expect(typed.driver.seen).toEqual(["u!"]);
      // The second load's entry: one step, whose update handler's result names the outcome it answered.
      expect(entries).toHaveLength(2);
      expect(entries[1].handlerResults.map((line) => `${line.type} ${line.result}`)).toEqual(["update OK(noted)"]);
      expect(entries[1].stateChanges).toEqual([
        {
          stateName: "driver",
          oldState: "driver.active(url=u manifest=N seen=[])",
          newState: "driver.active(url=u! manifest=N seen=u!)",
        },
      ]);
      expect(entries[1].finalStates).toEqual({ driver: "driver.active(url=u! manifest=N seen=u!)" });
    });

    it("an update handler whose builder reads the list its row appends to runs again on every fold, so its step is refused after 100 rounds (SF104) and nothing commits", () => {
      const driver = defineState<DriverProps>()
        .name("driver")
        .signals({ load, stop })
        .variant("idle", { initial: true })
        .variant("active")
        .variant("failed")
        .build();
      defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      const { track } = defineFlow(driver.active, {
        signals: { load: (s) => ({ ...s, url: `${s.url}!` }) },
        handlers: {
          track: {
            on: "update",
            args: (d) => ({ url: d.url, seen: d.seen }),
            outcomes: { noted: ok<{ note: string }>().row((s, { note }) => ({ ...s, seen: [...s.seen, note] })) },
          },
        },
      });
      let calls = 0;
      const target = { driver: { url: "", manifest: null, seen: [] } };
      applyFlow(target, [driver], (sm) => {
        sm.addHandler(track, ({ url }, { answer }) => {
          calls++;
          return answer.noted({ note: url });
        });
      });
      dispatch(target, load());
      const before = target.driver;

      expect(dispatch(target, load()).code).toBe("SF104");
      expect(calls).toBe(100);
      expect(target.driver).toBe(before);
    });

    it("a transition handler's outcome with data folds before the transition's end step: the end's enter and commit handlers and the events see it", async () => {
      // The driver's shape with an asynchronous active, entered through a transition.
      const driver = defineState<DriverProps>()
        .name("driver")
        .signals({ load, stop })
        .variant("idle", { initial: true })
        .variant("active", { async: true })
        .variant("failed")
        .events({ activeManifest: (_before, after) => (isIn(after, "active") ? after.manifest?.url : undefined) })
        .build();
      defineFlow(driver.idle, {
        signals: {
          load: (s, _signal, ctx) =>
            StateResult.transition(driver.active({ ...s, url: "u" }), driver(ctx), driver.failed(s)),
        },
      });
      const driverActive = defineFlow(driver.active, {
        signals: { stop: (s) => driver.idle({ ...s, manifest: null }) },
        handlers: {
          fetch: {
            on: "transition",
            args: (d) => ({ url: d.manifest?.url }),
            outcomes: { loaded: ok<{ manifest: Manifest }>().row((s, data) => ({ ...s, manifest: data.manifest })) },
          },
          check: { on: "enter", args: (d) => ({ url: d.manifest?.url }), outcomes: { checked: ok() } },
          announce: { on: "commit", args: (d) => ({ url: d.manifest?.url }), outcomes: { announced: ok() } },
        },
      });
      const seen: string[] = [];
      const target = { driver: { url: "", manifest: null, seen: [] } } as unknown as {
        driver: InstanceOf<typeof driver>;
      };
      applyFlow(target, [driver], (sm) => {
        sm.addHandler(driverActive.fetch, async ({ url }, { answer }) => {
          seen.push(`work: ${url}`);
          return answer.loaded(parseLoaded({ manifest: { url: " m " } }));
        });
        sm.addHandler(driverActive.check, ({ url }, { answer }) => {
          seen.push(`enter: ${url}`);
          return answer.checked();
        });
        sm.addHandler(driverActive.announce, ({ url }, { answer }) => {
          seen.push(`commit: ${url}`);
          return answer.announced();
        });
      });
      using _listener = listen(target, driver.events.activeManifest, (url) => {
        seen.push(`event: ${url}`);
      });

      expect((await dispatch(target, load()).done()).kind).toBe(ResultKind.OK);
      await tick();

      expect(seen).toEqual(["work: undefined", "enter: m", "commit: m", "event: m"]);
      expect(target.driver.manifest).toEqual({ url: "m" });
    });

    it("a fold in a declared transition's temp step stays in the other states after the end", async () => {
      const job = defineState<{ n: number }>()
        .name("job")
        .signals({ load })
        .variant("idle", { initial: true })
        .variant("running")
        .variant("done")
        .variant("failed")
        .build();
      defineFlow(job.idle, {
        signals: { load: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)) },
      });
      const driver = defineDriver();
      const refs = defineDriverFlow(driver);
      const target = { job: { n: 0 }, driver: { url: "", manifest: null, seen: [] } };
      applyFlow(
        target,
        [job, driver],
        withDefaults((sm) => {
          sm.addHandler(refs.fetch, (_args, { answer }) => answer.loaded({ manifest: { url: "m" } }));
        }, driverDefaults(refs)),
      );
      const typed = target as unknown as { job: InstanceOf<typeof job>; driver: InstanceOf<Driver> };

      await using send = await lock(target);
      await send(load()).done();

      expect(String(typed.job)).toBe("job.done(n=0)");
      expect(typed.driver.manifest).toEqual({ url: "m" });
    });
  });

  describe("entry failures", () => {
    it.each([
      [
        "a row returning another variant",
        (driver: Driver) => (s: DriverProps) => driver.failed(s),
        "driver: the row loaded of driver.active returned driver.failed(url=u manifest=N seen=[]), not an instance of driver.active [SF061] Return an instance of the reducer's own state, made by one of its variants.",
      ],
      [
        "a row that throws",
        () => () => {
          throw new Error("reducer broke");
        },
        "reducer broke",
      ],
      [
        "a row returning neither props nor an instance",
        () => () => undefined,
        "driver: the row loaded of driver.active returned undefined, not an instance of driver.active [SF061] Return an instance of the reducer's own state, made by one of its variants.",
      ],
    ])("%s is an entry failure: an Error, and nothing commits", (_what, rowOf, message) => {
      const driver = defineDriver();
      defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      // Rows that break the type on purpose, hence the cast.
      const refs = defineActive(driver, { ...driverFolds, loaded: rowOf(driver) as never });
      const target = makeDriver(driver, refs, (sm) => {
        sm.addHandler(refs.fetch, (_args, { answer }) => answer.loaded({ manifest: { url: "m" } }));
        // Each case fails on loaded before noted's row runs, since fetch is declared before check.
        sm.addHandler(refs.check, (_args, { answer }) => answer.noted({ note: "x" }));
      });
      const before = target.driver;

      const result = dispatch(target, load());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(message);
      expect(target.driver).toBe(before);
    });

    // Only a variant whose options declare its handlers can leave an outcome with data without a row: a row in
    // defineFlow is on the outcome's declaration.
    it("a name without a row is an entry failure: an Error, and nothing commits", () => {
      const driver = defineState<DriverProps>()
        .name("driver")
        .signals({ load })
        .variant("idle", { initial: true })
        .variant("active", {
          handlers: {
            fetch: { on: "enter", args: () => ({}), outcomes: { loaded: ok<{ manifest: Manifest }>() } },
            check: { on: "enter", args: () => ({}), outcomes: { noted: ok<{ note: string }>() } },
          },
        })
        .build();
      defineFlow(driver.idle, { signals: { load: (s) => driver.active({ ...s, url: "u" }) } });
      // The rows' type requires noted's row, so only JavaScript or a cast gets here.
      defineFlow(driver.active, { outcomes: { loaded: (s: DriverProps) => s } as never });
      const target = { driver: { url: "", manifest: null, seen: [] } };
      applyFlow(target, [driver], (sm) => {
        sm.addHandler(driver.active.handlers.fetch, (_args, { answer }) => answer.loaded({ manifest: { url: "m" } }));
        sm.addHandler(driver.active.handlers.check, (_args, { answer }) => answer.noted({ note: "x" }));
      });
      const before = target.driver;

      const result = dispatch(target, load());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "driver: driver.active has no row for noted [SF062] Add the row under outcomes in the variant's defineFlow.",
      );
      expect(target.driver).toBe(before);
    });

    // A row found by its outcome's name is the variant options' form only: a row in defineFlow is on its declaration.
    it.each([
      "constructor",
      "toString",
    ])("an outcome named %s finds no row in a variant that has none of that name", (name) => {
      const go = defineSignal("go");
      const s = defineState<{ n: number }>()
        .name("s")
        .signals({ go })
        .variant("idle", { initial: true })
        .variant("active", {
          handlers: { report: { on: "enter", args: () => ({}), outcomes: { [name]: ok<{ n: number }>() } } },
        })
        .build();
      defineFlow(s.idle, { signals: { go: (x) => s.active(x) } });
      // No row for the outcome; the rows' type requires one, so only JavaScript or a cast gets here.
      defineFlow(s.active, { outcomes: {} } as never);
      const target = { s: { n: 0 } };
      applyFlow(target, [s], (sm) => {
        sm.addHandler(s.active.handlers.report, (_args, { answer }) => answer[name]({ n: 5 }));
      });
      const before = target.s;

      const result = dispatch(target, go());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        `s: s.active has no row for ${name} [SF062] Add the row under outcomes in the variant's defineFlow.`,
      );
      expect(target.s).toBe(before);
    });

    it("a fold that changes a nested state is an entry failure", () => {
      const add = defineSignal("add");
      const badge = defineState<{ n: number }>().name("badge").variant("on", { initial: true }).build();
      const member = defineState<{ badge: InstanceOf<typeof badge>; joined: boolean }>()
        .name("member")
        .holds({ badge })
        .variant("waiting", { initial: true })
        .variant("active")
        .build();
      const { join } = defineFlow(member.active, {
        handlers: {
          join: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              joined: ok<{ joined: boolean }>().row((m, { joined }) => ({ ...m, joined, badge: badge.on({ n: 9 }) })),
            },
          },
        },
      });
      const room = defineState<{ member: InstanceOf<typeof member> }>()
        .name("room")
        .holds({ member })
        .signals({ add })
        .variant("open", { initial: true })
        .build();
      defineFlow(room.open, { signals: { add: (r) => ({ member: member.active(r.member) }) } });
      const target = { room: { member: member.waiting({ badge: badge.on({ n: 1 }), joined: false }) } };
      applyFlow(target, [room], (sm) => {
        sm.addHandler(join, (_args, { answer }) => answer.joined({ joined: true }));
      });
      const before = target.room;

      const result = dispatch(target, add());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "room.member: the row joined of member.active changed a nested state; nested states change only through a step [SF063] Keep the nested states as they are; change them with a signal their own reducers take.",
      );
      expect(target.room).toBe(before);
    });

    it("with failed declared, an entry failure takes the node to its failed, and the result is the Error", () => {
      const driver = defineDriver();
      defineFlow(driver.idle, {
        signals: { load: (s) => StateResult.ok(driver.active({ ...s, url: "u" }), driver.failed(s)) },
      });
      const refs = defineActive(driver, {
        loaded: () => {
          throw new Error("reducer broke");
        },
        noted: (s) => s,
      });
      const target = makeDriver(driver, refs, (sm) => {
        sm.addHandler(refs.fetch, (_args, { answer }) => answer.loaded({ manifest: { url: "m" } }));
      });

      const result = dispatch(target, load());

      expect(result.error?.message).toBe("reducer broke");
      expect(String(target.driver)).toBe("driver.failed(url= manifest=N seen=[])");
    });
  });

  it("a state without signals takes its rows on its handlers' outcomes alone", () => {
    const open = defineSignal("open");
    const transport = defineState<{ socket: string | null }>()
      .name("transport")
      .variant("closed", { initial: true })
      .variant("connected")
      .build();
    const { connect } = defineFlow(transport.connected, {
      handlers: {
        connect: {
          on: "enter",
          args: () => ({}),
          outcomes: { opened: ok<{ socket: string }>().row((t, { socket }) => ({ ...t, socket })) },
        },
      },
    });
    const media = defineState<{ transport: InstanceOf<typeof transport> }>()
      .name("media")
      .holds({ transport })
      .signals({ open })
      .variant("idle", { initial: true })
      .variant("active")
      .build();
    defineFlow(media.idle, {
      signals: { open: () => media.active({ transport: transport.connected({ socket: null }) }) },
    });
    const target = { media: { transport: transport.closed({ socket: null }) } };
    applyFlow(target, [media], (sm) => {
      sm.addHandler(connect, (_args, { answer }) => answer.opened({ socket: "ws" }));
    });
    const typed = target as unknown as { media: InstanceOf<typeof media> };

    expect(dispatch(target, open()).kind).toBe(ResultKind.OK);

    expect(String(typed.media)).toBe("media.active(transport=transport.connected(socket=ws))");
  });
});
