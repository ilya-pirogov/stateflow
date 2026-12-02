import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  FAILURE,
  type FailureData,
  type HandlerRef,
  type InstanceOf,
  type Items,
  isIn,
  listen,
  lock,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
} from "..";

/**
 * An outcome with data reaches the whole flow. When a handler answers one, the node whose handler answered it folds
 * it; then, in the same step, every node of another state whose variant takes it under `takes` answers it, on the
 * snapshot the step started from, and the answers commit with the step as a signal's answers do. The handlers of the
 * nodes those answers change run in a further round of the same step, and an outcome answered in that round reaches
 * the other states in turn. A row under `takes` gets its data typed from the handlers `from` returns. Definitions are
 * made inside each test, because defineFlow binds once per variant.
 */
describe("an outcome with data reaches every state that takes it", () => {
  const load = defineSignal("load");
  const push = defineSignal("push");

  // Log entries are delivered after the dispatch returns; events on a 0 ms timer.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  type Manifest = { url: string; tracks: string[] };
  type Loaded = { manifest: Manifest };
  const manifest: Manifest = { url: "u", tracks: ["video", "audio"] };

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

  /** A driver whose load waits for a manifest: active is asynchronous, and its transition handler fetch answers
   * loaded. Returns the state and fetch's ref. */
  function defineDriver() {
    const driver = defineState<{ manifest: Manifest | null }>()
      .name("driver")
      .signals({ load })
      .variant("idle", { initial: true })
      .variant("loading", { transitional: true })
      .variant("active", { async: true })
      .variant("failed")
      .build();
    defineFlow(driver.idle, {
      signals: { load: (d) => StateResult.transition(driver.active(d), driver.loading(d), driver.failed(d)) },
    });
    const { fetch } = defineFlow(driver.active, {
      handlers: {
        fetch: {
          on: "transition",
          args: () => ({}),
          outcomes: { loaded: ok<Loaded>().row((d, data) => ({ ...d, manifest: data.manifest })) },
        },
      },
    });
    return { driver, fetch };
  }

  /** A state of the track list, which takes load too. */
  function defineTracks() {
    return defineState<{ list: string[] }>()
      .name("tracks")
      .signals({ load })
      .variant("none", { initial: true })
      .variant("listed")
      .variant("fetching", { async: true })
      .variant("pending", { transitional: true })
      .build();
  }

  describe("in a transition's end", () => {
    it("the work's outcome folds into its node and, in the same end step, into another state, whose row reads the snapshot the step started from", async () => {
      // The driver and the tracks, with handlers of the end step: an enter handler of active, an exit handler of none
      // and an enter handler of listed.
      const driver = defineState<{ manifest: Manifest | null }>()
        .name("driver")
        .signals({ load })
        .variant("idle", { initial: true })
        .variant("loading", { transitional: true })
        .variant("active", { async: true })
        .variant("failed")
        .build();
      defineFlow(driver.idle, {
        signals: { load: (d) => StateResult.transition(driver.active(d), driver.loading(d), driver.failed(d)) },
      });
      const driverActive = defineFlow(driver.active, {
        handlers: {
          fetch: {
            on: "transition",
            args: () => ({}),
            outcomes: { loaded: ok<Loaded>().row((d, data) => ({ ...d, manifest: data.manifest })) },
          },
          show: { on: "enter", args: () => ({}), outcomes: { shown: ok() } },
        },
      });
      const tracks = defineState<{ list: string[] }>()
        .name("tracks")
        .signals({ load })
        .variant("none", { initial: true })
        .variant("listed")
        .build();
      const read: string[] = [];
      const tracksNone = defineFlow(tracks.none, {
        handlers: { leave: { on: "exit", args: () => ({}), outcomes: { left: ok() } } },
        takes: [
          {
            from: () => [driverActive.fetch],
            rows: {
              loaded: (t, data, ctx) => {
                read.push(`${String(t)} sees ${String(driver(ctx))}`);
                return tracks.listed({ list: data.manifest.tracks });
              },
            },
          },
        ],
      });
      const tracksListed = defineFlow(tracks.listed, {
        handlers: { list: { on: "enter", args: (t) => ({ list: t.list }), outcomes: { listedAll: ok() } } },
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { driver: { manifest: null }, tracks: { list: [] } };
      applyFlow(
        target,
        [driver, tracks],
        (sm) => {
          sm.addHandler(driverActive.fetch, async (_args, { answer }) => answer.loaded({ manifest }));
          sm.addHandler(driverActive.show, (_args, { answer }) => {
            calls.push("enter driver.active");
            return answer.shown();
          });
          sm.addHandler(tracksNone.leave, (_args, { answer }) => {
            calls.push("exit tracks.none");
            return answer.left();
          });
          sm.addHandler(tracksListed.list, ({ list }, { answer }) => {
            calls.push(`enter tracks.listed with ${list.join(",")}`);
            return answer.listedAll();
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const typed = target as unknown as { driver: InstanceOf<typeof driver>; tracks: InstanceOf<typeof tracks> };

      expect((await dispatch(target, load()).done()).kind).toBe(ResultKind.OK);
      await tick();

      expect(typed.driver.manifest).toBe(manifest);
      expect(String(typed.tracks)).toBe("tracks.listed(list=[video audio])");
      // The row ran on tracks as it stood before the end step, and its ctx read the driver there: the temp.
      expect(read).toEqual(["tracks.none(list=[]) sees driver.loading(manifest=N)"]);
      // The end step runs the handlers of both changes, in the order of a step: exits, then enters.
      expect(calls).toEqual(["exit tracks.none", "enter driver.active", "enter tracks.listed with video,audio"]);
      // The temp's entry, then the end's, which lists both changes.
      expect(entries.map((entry) => entry.transition)).toEqual(["temp", "final"]);
      expect(entries[1].stateChanges).toEqual([
        {
          stateName: "driver",
          oldState: "driver.loading(manifest=N)",
          newState: "driver.active(manifest={url=u tracks=[video audio]})",
        },
        { stateName: "tracks", oldState: "tracks.none(list=[])", newState: "tracks.listed(list=[video audio])" },
      ]);
      expect(entries[1].finalResult).toBe("OK");
    });

    it("a node of another state that does not take the outcome is left as it was, and none of its handlers runs", async () => {
      const { driver, fetch } = defineDriver();
      const tracks = defineTracks();
      defineFlow(tracks.none, {
        takes: [{ from: () => [fetch], rows: { loaded: (_t, data) => tracks.listed({ list: data.manifest.tracks }) } }],
      });
      // A third state: its variant has a row of its own outcome, and takes none.
      const volume = defineState<{ level: number }>().name("volume").variant("set", { initial: true }).build();
      const { measure } = defineFlow(volume.set, {
        handlers: {
          measure: {
            on: "update",
            args: (v) => ({ v }),
            outcomes: { measured: ok<{ level: number }>().row((v, { level }) => ({ ...v, level })) },
          },
        },
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { driver: { manifest: null }, tracks: { list: [] }, volume: { level: 3 } };
      applyFlow(
        target,
        [driver, tracks, volume],
        (sm) => {
          sm.addHandler(fetch, async (_args, { answer }) => answer.loaded({ manifest }));
          sm.addHandler(measure, (_args, { answer }) => {
            calls.push("update volume.set");
            return answer.measured({ level: 0 });
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const before = target.volume;

      await dispatch(target, load()).done();
      await tick();

      expect(target.volume).toBe(before);
      expect(calls).toEqual([]);
      expect(entries[1].stateChanges.map((change) => change.stateName)).toEqual(["driver", "tracks"]);
    });

    it("a state above the transition's node takes the work's outcome too: its answer keeps that node, and the end's change lands in it", async () => {
      const go = defineSignal("go");
      const job = defineState<{ n: number }>()
        .name("job")
        .signals({ go })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(job.idle, {
        signals: { go: (j) => StateResult.transition(job.done(j), job.running(j), job.failed(j)) },
      });
      const { count } = defineFlow(job.done, {
        handlers: {
          count: {
            on: "transition",
            args: () => ({}),
            outcomes: { counted: ok<{ n: number }>().row((j, { n }) => ({ ...j, n })) },
          },
        },
      });
      const house = defineState<{ job: InstanceOf<typeof job>; jobs: number }>()
        .name("house")
        .holds({ job })
        .signals({ go })
        .variant("quiet", { initial: true })
        .variant("busy")
        .build();
      defineFlow(house.quiet, {
        takes: [{ from: () => [count], rows: { counted: (h, { n }) => house.busy({ ...h, jobs: n }) } }],
      });
      const target = { house: { job: job.idle({ n: 0 }), jobs: 0 } };
      applyFlow(target, [house], (sm) => {
        sm.addHandler(count, async (_args, { answer }) => answer.counted({ n: 3 }));
      });
      const typed = target as unknown as { house: InstanceOf<typeof house> };

      expect((await dispatch(target, go()).done()).kind).toBe(ResultKind.OK);

      // The house answered on the snapshot the end started from, where its job is the transitional temp, and kept the
      // job: that is no decision of the house's, so the end's done, with the outcome folded, stands in its answer.
      expect(String(typed.house)).toBe("house.busy(job=job.done(n=3) jobs=3)");
    });

    it("an answer that refuses refuses the end: the driver goes to its failed, and another state is left as it was", async () => {
      const { driver, fetch } = defineDriver();
      const tracks = defineTracks();
      defineFlow(tracks.none, {
        takes: [{ from: () => [fetch], rows: { loaded: () => StateResult.rejected("no tracks wanted") } }],
      });
      const target = { driver: { manifest: null }, tracks: { list: [] } };
      applyFlow(target, [driver, tracks], (sm) => {
        sm.addHandler(fetch, async (_args, { answer }) => answer.loaded({ manifest }));
      });
      const before = target.tracks;
      const typed = target as unknown as { driver: InstanceOf<typeof driver> };

      const outcome = await dispatch(target, load()).done();

      expect(outcome.kind).toBe(ResultKind.Rejected);
      expect(outcome.message).toBe("no tracks wanted");
      expect(String(typed.driver)).toBe("driver.failed(manifest=N)");
      expect(target.tracks).toBe(before);
    });
  });

  describe("from an enter handler", () => {
    type DoorProps = { at: number };

    /** What jammed does with its handler note's noted, by default nothing, and with a failed step, by default no row. */
    type JammedRows = {
      noted?: (d: DoorProps) => DoorProps;
      failure?: (d: DoorProps, failure: FailureData) => DoorProps;
    };

    /**
     * A door that opens on push; each test writes closed's flow. open declares the enter handler swing, which answers
     * opened with the time it opened, swung without data, or stuck; jammed the enter handlers note and noteLater, which
     * answer noted and notedLater with a note, or quiet and quietLater without data. Returns the state and the refs of
     * open's and jammed's handlers.
     */
    function defineDoor(jammed: JammedRows = {}) {
      const door = defineState<DoorProps>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .variant("jammed")
        .build();
      const doorOpen = defineFlow(door.open, {
        handlers: {
          swing: {
            on: "enter",
            args: (d) => ({ at: d.at }),
            outcomes: {
              opened: ok<{ at: number }>().row((d, { at }) => ({ ...d, at })),
              swung: ok(),
              stuck: rejected("stuck"),
            },
          },
        },
      });
      const doorJammed = defineFlow(door.jammed, {
        handlers: {
          note: {
            on: "enter",
            args: () => ({}),
            outcomes: { noted: ok<{ note: string }>().row(jammed.noted ?? ((d) => d)), quiet: ok() },
          },
          noteLater: {
            on: "enter",
            args: () => ({}),
            outcomes: { notedLater: ok<{ note: string }>().row((d) => d), quietLater: ok() },
          },
        },
        failure: jammed.failure,
      });
      return { door, doorOpen, doorJammed };
    }
    type Door = ReturnType<typeof defineDoor>;

    /** Every handler of the door answering an outcome that changes nothing. */
    const doorDefaults =
      (doorOpen: Door["doorOpen"], doorJammed: Door["doorJammed"]) =>
      (sm: StateManager): void => {
        sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.swung());
        sm.addHandler(doorJammed.note, (_args, { answer }) => answer.quiet());
        sm.addHandler(doorJammed.noteLater, (_args, { answer }) => answer.quietLater());
      };

    /** The exit handler of a light's off, which each test declares in off's flow beside what off takes. */
    const leave = { on: "exit", args: () => ({}), outcomes: { left: ok() } } as const;
    type LightOff = { readonly leave: HandlerRef<"light.off.leave", typeof leave> };

    /**
     * A light that takes push too; each test writes off's flow, with `leave`. on declares the enter handler shine,
     * which answers lit with the time it lit, whose row keeps the light as it is, shone without data, or noPower, and
     * the commit handler announce. Its event entered tells each instance of on a step commits. Returns the state and
     * the refs of on's handlers.
     */
    function defineLight() {
      const light = defineState<{ since: number }>()
        .name("light")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .variant("dim")
        .events({ entered: (before, after) => (isIn(after, "on") && after !== before ? String(after) : undefined) })
        .build();
      const lightOn = defineFlow(light.on, {
        handlers: {
          shine: {
            on: "enter",
            args: (l, ctx) => ({ since: l.since, door: String(ctx.read("door")) }),
            outcomes: { lit: ok<{ since: number }>().row((l) => l), shone: ok(), noPower: rejected("no power") },
          },
          announce: { on: "commit", args: (l) => ({ since: l.since }), outcomes: { lightAnnounced: ok() } },
        },
      });
      return { light, lightOn };
    }
    type Light = ReturnType<typeof defineLight>;

    /** Every handler of the light, its off's `leave` included, answering an outcome that changes nothing. */
    const lightDefaults =
      (lightOn: Light["lightOn"], lightOff: LightOff) =>
      (sm: StateManager): void => {
        sm.addHandler(lightOff.leave, (_args, { answer }) => answer.left());
        sm.addHandler(lightOn.shine, (_args, { answer }) => answer.shone());
        sm.addHandler(lightOn.announce, (_args, { answer }) => answer.lightAnnounced());
      };

    it("the other state's handlers run in a further round of the same step, after the enter phase, and one commit holds both changes", async () => {
      // The door's shape, with a commit handler on open and an event that tells each instance of open a step commits.
      const door = defineState<{ at: number }>()
        .name("door")
        .signals({ push })
        .variant("closed", { initial: true })
        .variant("open")
        .events({ entered: (before, after) => (isIn(after, "open") && after !== before ? String(after) : undefined) })
        .build();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const doorOpen = defineFlow(door.open, {
        handlers: {
          swing: {
            on: "enter",
            args: (d, ctx) => ({ at: d.at, light: String(ctx.read("light")) }),
            outcomes: { opened: ok<{ at: number }>().row((d, { at }) => ({ ...d, at })) },
          },
          announce: { on: "commit", args: (d) => ({ at: d.at }), outcomes: { doorAnnounced: ok() } },
        },
      });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (_l, { at }) => light.on({ since: at }) } }],
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        (sm) => {
          sm.addHandler(doorOpen.swing, ({ at, light: lightThen }, { answer }) => {
            calls.push(`enter door.open at ${at}, light ${lightThen}`);
            return answer.opened({ at: 5 });
          });
          sm.addHandler(lightOff.leave, (_args, { answer }) => {
            calls.push("exit light.off");
            return answer.left();
          });
          // A later round's handlers get arguments built on the target with the outcomes folded.
          sm.addHandler(lightOn.shine, ({ since, door: doorThen }, { answer }) => {
            calls.push(`enter light.on since ${since}, door ${doorThen}`);
            return answer.shone();
          });
          sm.addHandler(doorOpen.announce, ({ at }, { answer }) => {
            calls.push(`commit door.open at ${at}`);
            return answer.doorAnnounced();
          });
          sm.addHandler(lightOn.announce, ({ since }, { answer }) => {
            calls.push(`commit light.on since ${since}`);
            return answer.lightAnnounced();
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const typed = target as unknown as { door: InstanceOf<typeof door>; light: InstanceOf<typeof light> };
      const told: string[] = [];
      using _doorEntered = listen(target, door.events.entered, (entered, { path }) => {
        told.push(`${path}: ${entered}`);
      });
      using _lightEntered = listen(target, light.events.entered, (entered, { path }) => {
        told.push(`${path}: ${entered}`);
      });

      expect(dispatch(target, push()).kind).toBe(ResultKind.OK);
      await tick();

      expect(calls).toEqual([
        "enter door.open at 0, light light.off(since=0)",
        "exit light.off",
        "enter light.on since 5, door door.open(at=5)",
        "commit door.open at 5",
        "commit light.on since 5",
      ]);
      expect(String(typed.door)).toBe("door.open(at=5)");
      expect(String(typed.light)).toBe("light.on(since=5)");
      expect(told).toEqual(["door: door.open(at=5)", "light: light.on(since=5)"]);
      expect(entries).toHaveLength(1);
      expect(entries[0].stateChanges).toEqual([
        { stateName: "door", oldState: "door.closed(at=0)", newState: "door.open(at=5)" },
        { stateName: "light", oldState: "light.off(since=0)", newState: "light.on(since=5)" },
      ]);
    });

    it("an outcome a later round's handler answers reaches the other states in turn, until nothing more takes one", async () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (_l, { at }) => light.on({ since: at }) } }],
      });
      const fan = defineState<{ speed: number }>()
        .name("fan")
        .signals({ push })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(fan.off, {
        takes: [{ from: () => [lightOn.shine], rows: { lit: (_f, { since }) => fan.on({ speed: since * 2 }) } }],
      });
      const { spin } = defineFlow(fan.on, {
        handlers: { spin: { on: "enter", args: () => ({}), outcomes: { spun: ok() } } },
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { door: { at: 0 }, light: { since: 0 }, fan: { speed: 0 } };
      applyFlow(
        target,
        [door, light, fan],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => {
              calls.push("enter door.open");
              return answer.opened({ at: 5 });
            });
            sm.addHandler(lightOn.shine, ({ since }, { answer }) => {
              calls.push("enter light.on");
              return answer.lit({ since });
            });
            sm.addHandler(spin, (_args, { answer }) => {
              calls.push("enter fan.on");
              return answer.spun();
            });
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
        { logHandlers: [(entry) => entries.push(entry)] },
      );

      expect(dispatch(target, push()).kind).toBe(ResultKind.OK);
      await tick();

      expect(calls).toEqual(["enter door.open", "enter light.on", "enter fan.on"]);
      expect(String(target.fan)).toBe("fan.on(speed=10)");
      expect(entries).toHaveLength(1);
      expect(entries[0].stateChanges.map((change) => change.stateName)).toEqual(["door", "light", "fan"]);
    });

    it("an answer for a node a round already changed is an Error, so the rounds end", () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      const { light, lightOn } = defineLight();
      defineFlow(door.closed, {
        signals: { push: (d) => door.open(d) },
        takes: [{ from: () => [lightOn.shine], rows: { lit: (d) => d } }],
      });
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (_l, { at }) => light.on({ since: at }) } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
            sm.addHandler(lightOn.shine, ({ since }, { answer }) => answer.lit({ since }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = { door: target.door, light: target.light };

      const result = dispatch(target, push());

      // light's lit reaches door, which this step opened: door.closed, as it stood before the step, has a row for it.
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "door: the row lit of door.closed answered for door, which this step changes already; two answers would decide one state [SF030] Let one of the two decide that node: drop the row's change or the step's.",
      );
      expect({ door: target.door, light: target.light }).toEqual(before);
    });

    it.each([
      ["Rejected", () => StateResult.rejected("not now"), ResultKind.Rejected, "not now"],
      [
        "Error",
        () => {
          throw new Error("light broke");
        },
        ResultKind.Error,
        "light broke",
      ],
    ])("an answer that is %s refuses the step as a signal's would: nothing commits, and the entry shows the attempt", async (_kind, answer, kind, message) => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: answer } }],
      });
      const entries: StateFlowLogEntry[] = [];
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const before = { door: target.door, light: target.light };

      const result = dispatch(target, push());
      await tick();

      expect(result.kind).toBe(kind);
      expect(result.message ?? result.error?.message).toBe(message);
      expect({ door: target.door, light: target.light }).toEqual(before);
      expect(entries[0].stateChanges).toEqual([
        { stateName: "door", oldState: "door.closed(at=0)", newState: "door.open(at=0)" },
      ]);
    });

    it("a refusing answer takes a node whose reducer declared a failed there, as a handler's refusal does", () => {
      const { door, doorOpen, doorJammed } = defineDoor({
        failure: (d, { reason }) => ({ ...d, at: reason?.length ?? -1 }),
      });
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: () => StateResult.rejected("busy") } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = target.light;

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.Rejected);
      expect(String(target.door)).toBe("door.jammed(at=4)");
      expect(target.light).toBe(before);
    });

    it("a later round's handler that refuses refuses the step: nothing commits, the entry shows the attempt of that round, and a declared failed follows", async () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (_l, { at }) => light.on({ since: at }) } }],
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
            sm.addHandler(lightOff.leave, (_args, { answer }) => {
              calls.push("exit light.off");
              return answer.left();
            });
            sm.addHandler(lightOn.shine, (_args, { answer }) => answer.noPower());
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const before = target.light;

      const result = dispatch(target, push());
      await tick();

      expect(result.kind).toBe(ResultKind.Rejected);
      expect(result.message).toBe("no power");
      // The door goes to the failed its reducer declared; the light stays as it was, and what its exit did stays done.
      expect(String(target.door)).toBe("door.jammed(at=0)");
      expect(target.light).toBe(before);
      expect(calls).toEqual(["exit light.off"]);
      // One entry: the attempt of the round that was refused, with the door's outcome folded, then the step into
      // failed.
      expect(entries).toHaveLength(1);
      expect(entries[0].stateChanges).toEqual([
        { stateName: "door", oldState: "door.closed(at=0)", newState: "door.open(at=5)" },
        { stateName: "light", oldState: "light.off(since=0)", newState: "light.on(since=5)" },
        { stateName: "door", oldState: "door.closed(at=0)", newState: "door.jammed(at=0)" },
      ]);
    });

    it("an Ignored answers nothing: the step commits, and the node is left as it was", () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: () => StateResult.ignored("light stays off") } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = target.light;

      expect(dispatch(target, push()).kind).toBe(ResultKind.OK);

      expect(String(target.door)).toBe("door.open(at=5)");
      expect(target.light).toBe(before);
    });

    it.each([
      [
        "a transition",
        (light: Light["light"]) => () =>
          StateResult.transition(light.on({ since: 1 }), light.dim({ since: 1 }), light.off({ since: 1 })),
      ],
      ["a failed", (light: Light["light"]) => () => StateResult.ok(light.on({ since: 1 }), light.dim({ since: 1 }))],
    ])("%s in an answer is an Error: a row of another state's outcome answers with next only", (_what, answerOf) => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: answerOf(light) } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = target.door;

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "light: the row opened of light.off returned a transition or a failed; it answers with next only [SF056] Return the next instance or props only from a row of another state's outcome.",
      );
      expect(target.door).toBe(before);
    });

    it("a node the step changes cannot answer too: two answers would decide one state", () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const { light, lightOn } = defineLight();
      // push dims the light, and the door's outcome would turn it on: two answers for one node.
      const lightOff = defineFlow(light.off, {
        signals: { push: (l) => light.dim(l) },
        handlers: { leave },
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (_l, { at }) => light.on({ since: at }) } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = { door: target.door, light: target.light };

      const result = dispatch(target, push());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "light: the row opened of light.off answered for light, which this step changes already; two answers would decide one state [SF030] Let one of the two decide that node: drop the row's change or the step's.",
      );
      expect({ door: target.door, light: target.light }).toEqual(before);
    });

    it("an answer that would enter an asynchronous variant, or leave a node in a transitional one, is an Error", () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => door.open(d) } });
      const tracks = defineTracks();
      const asyncTracks = defineTracks();
      defineFlow(tracks.none, {
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (t) => tracks.pending(t) } }],
      });
      defineFlow(asyncTracks.none, {
        takes: [{ from: () => [doorOpen.swing], rows: { opened: (t) => asyncTracks.fetching(t) } }],
      });
      const opening = withDefaults(
        (sm) => {
          sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.opened({ at: 5 }));
        },
        doorDefaults(doorOpen, doorJammed),
      );
      const pendingTarget = { door: { at: 0 }, tracks: { list: [] } };
      applyFlow(pendingTarget, [door, tracks], opening);
      const fetchingTarget = { door: { at: 0 }, tracks: { list: [] } };
      applyFlow(fetchingTarget, [door, asyncTracks], opening);

      expect(dispatch(pendingTarget, push()).error?.message).toBe(
        "tracks: the row opened of tracks.none would leave tracks in a transitional variant, which commits only as the temp of a declared transition [SF032] Return a variant that is not transitional from the row.",
      );
      expect(dispatch(fetchingTarget, push()).error?.message).toBe(
        "tracks: the row opened of tracks.none: tracks enters tracks.fetching, whose entry is asynchronous; declare a transition [SF033] Enter that variant through a signal reducer that returns StateResult.transition.",
      );
    });

    it("the other nodes of the state whose handler answered an outcome do not take it", () => {
      const fill = defineSignal<{ key: string }>("fill");
      const cell = defineState<{ n: number }>()
        .name("cell")
        .variant("empty", { initial: true })
        .variant("full")
        .build();
      const counts: string[] = [];
      const { pour } = defineFlow(cell.full, {
        handlers: {
          pour: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              filled: ok<{ n: number }>().row((c, { n }, ctx) => {
                counts.push(`${String(ctx.key)} folds ${n}`);
                return { ...c, n };
              }),
            },
          },
        },
      });
      const grid = defineState<{ cells: Items<typeof cell> }>()
        .name("grid")
        .holds({ cells: cell })
        .signals({ fill })
        .variant("open", { initial: true })
        .build();
      defineFlow(grid.open, {
        signals: { fill: (g, { key }) => ({ cells: g.cells.with(key, cell.full({ n: 0 })) }) },
      });
      const target = { grid: { cells: cell.items().with("a", cell.full({ n: 1 })) } };
      applyFlow(target, [grid], (sm) => {
        sm.addHandler(pour, (_args, { answer }) => answer.filled({ n: 7 }));
      });
      const typed = target as unknown as { grid: InstanceOf<typeof grid> };
      const a = typed.grid.cells.get("a");

      expect(dispatch(target, fill({ key: "b" })).kind).toBe(ResultKind.OK);

      // a is full, and full has a row for filled, but a is of the state whose handler answered it.
      expect(counts).toEqual(["b folds 7"]);
      expect(typed.grid.cells.get("a")).toBe(a);
      expect(typed.grid.cells.get("b")?.n).toBe(7);
    });

    // That a state which declares an outcome's name takes no other node's outcome of it is the variant options' form
    // only: a row under `takes` takes the outcome of the handlers it names at every node, of the answering state's
    // other variants too (the next case).
    it("a node of the state whose handler answered an outcome does not take it in another variant either, where its row of that name is one for another state's outcome", () => {
      const fill = defineSignal<{ key: string }>("fill");
      const cell = defineState<{ n: number }>()
        .name("cell")
        .variant("empty", { initial: true })
        .variant("full", {
          handlers: { pour: { on: "enter", args: () => ({}), outcomes: { filled: ok<{ n: number }>() } } },
        })
        .build();
      defineFlow(cell.full, { outcomes: { filled: (c, { n }) => ({ ...c, n }) } });
      // empty does not declare filled, so this row is one by which empty takes another state's filled.
      defineFlow(cell.empty, {
        outcomes: { [FAILURE]: (c) => c, filled: (_c, { n }: { n: number }) => cell.full({ n }) },
      });
      const grid = defineState<{ cells: Items<typeof cell> }>()
        .name("grid")
        .holds({ cells: cell })
        .signals({ fill })
        .variant("open", { initial: true })
        .build();
      defineFlow(grid.open, {
        signals: { fill: (g, { key }) => ({ cells: g.cells.with(key, cell.full({ n: 0 })) }) },
      });
      const target = { grid: { cells: cell.items().with("a", cell.empty({ n: 0 })) } };
      applyFlow(target, [grid], (sm) => {
        sm.addHandler(cell.full.handlers.pour, (_args, { answer }) => answer.filled({ n: 7 }));
      });
      const typed = target as unknown as { grid: InstanceOf<typeof grid> };
      const a = typed.grid.cells.get("a");

      expect(dispatch(target, fill({ key: "b" })).kind).toBe(ResultKind.OK);

      expect(typed.grid.cells.get("a")).toBe(a);
      expect(typed.grid.cells.get("b")?.n).toBe(7);
    });

    it("a node of the state whose handler answered an outcome takes it in another variant by a row under takes", () => {
      const fill = defineSignal<{ key: string }>("fill");
      const cell = defineState<{ n: number }>()
        .name("cell")
        .variant("empty", { initial: true })
        .variant("full")
        .build();
      const { pour } = defineFlow(cell.full, {
        handlers: {
          pour: {
            on: "enter",
            args: () => ({}),
            outcomes: { filled: ok<{ n: number }>().row((c, { n }) => ({ ...c, n })) },
          },
        },
      });
      defineFlow(cell.empty, { takes: [{ from: () => [pour], rows: { filled: (c, { n }) => ({ ...c, n }) } }] });
      const grid = defineState<{ cells: Items<typeof cell> }>()
        .name("grid")
        .holds({ cells: cell })
        .signals({ fill })
        .variant("open", { initial: true })
        .build();
      defineFlow(grid.open, {
        signals: { fill: (g, { key }) => ({ cells: g.cells.with(key, cell.full({ n: 0 })) }) },
      });
      const target = { grid: { cells: cell.items().with("a", cell.empty({ n: 0 })) } };
      applyFlow(target, [grid], (sm) => {
        sm.addHandler(pour, (_args, { answer }) => answer.filled({ n: 7 }));
      });
      const typed = target as unknown as { grid: InstanceOf<typeof grid> };

      expect(dispatch(target, fill({ key: "b" })).kind).toBe(ResultKind.OK);

      // b answered filled and folds it by its own row; a, empty, takes it by its row under takes.
      expect(String(typed.grid.cells.get("a"))).toBe("cell.empty(n=7)");
      expect(typed.grid.cells.get("b")?.n).toBe(7);
    });

    it("the failure stays with the nodes the step into failed enters or updates: another state's failure row gets nothing", () => {
      const { door, doorOpen, doorJammed } = defineDoor({ failure: (d) => ({ ...d, at: -1 }) });
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, { handlers: { leave }, failure: (l) => ({ ...l, since: -1 }) });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.stuck());
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = target.light;

      expect(dispatch(target, push()).kind).toBe(ResultKind.Rejected);

      expect(String(target.door)).toBe("door.jammed(at=-1)");
      expect(target.light).toBe(before);
    });

    it("in a step into failed, which commits whatever happens, a refusing answer is left out and joins the result as an Error", () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorJammed.note], rows: { noted: () => StateResult.rejected("busy") } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.stuck());
            sm.addHandler(doorJammed.note, (_args, { answer }) => answer.noted({ note: "jam" }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = target.light;

      const result = dispatch(target, push());

      expect(String(target.door)).toBe("door.jammed(at=0)");
      expect(target.light).toBe(before);
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "busy [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal.",
      );
    });

    it("in a step into failed, an outcome whose own fold fails is skipped at its node, and no other state takes it", () => {
      const { door, doorOpen, doorJammed } = defineDoor({
        noted: () => {
          throw new Error("bad note");
        },
      });
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorJammed.note], rows: { noted: (_l, { note }) => light.on({ since: note.length }) } }],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.stuck());
            sm.addHandler(doorJammed.note, (_args, { answer }) => answer.noted({ note: "jam" }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );
      const before = target.light;

      const result = dispatch(target, push());

      expect(String(target.door)).toBe("door.jammed(at=0)");
      expect(target.light).toBe(before);
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe("bad note");
    });

    it("in a step into failed, the failure row folds in the first round only, also when another state's answer adds a round", () => {
      const { door, doorOpen, doorJammed } = defineDoor({ failure: (d) => ({ ...d, at: d.at + 1 }) });
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [{ from: () => [doorJammed.note], rows: { noted: (_l, { note }) => light.on({ since: note.length }) } }],
      });
      const calls: string[] = [];
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.stuck());
            sm.addHandler(doorJammed.note, (_args, { answer }) => answer.noted({ note: "jam" }));
            sm.addHandler(lightOn.shine, (_args, { answer }) => {
              calls.push("enter light.on");
              return answer.shone();
            });
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );

      expect(dispatch(target, push()).kind).toBe(ResultKind.Rejected);

      // The light's answer made a further round, which ran its enter handler; the door counted one failure.
      expect(calls).toEqual(["enter light.on"]);
      expect(String(target.door)).toBe("door.jammed(at=1)");
      expect(String(target.light)).toBe("light.on(since=3)");
    });

    it("in a step into failed, the answers to a later outcome commit after an earlier outcome's answers refused", () => {
      const { door, doorOpen, doorJammed } = defineDoor();
      defineFlow(door.closed, { signals: { push: (d) => StateResult.ok(door.open(d), door.jammed(d)) } });
      const { light, lightOn } = defineLight();
      const lightOff = defineFlow(light.off, {
        handlers: { leave },
        takes: [
          { from: () => [doorJammed.note], rows: { noted: () => StateResult.rejected("busy") } },
          {
            from: () => [doorJammed.noteLater],
            rows: { notedLater: (_l, { note }) => light.on({ since: note.length }) },
          },
        ],
      });
      const target = { door: { at: 0 }, light: { since: 0 } };
      applyFlow(
        target,
        [door, light],
        withDefaults(
          (sm) => {
            sm.addHandler(doorOpen.swing, (_args, { answer }) => answer.stuck());
            sm.addHandler(doorJammed.note, (_args, { answer }) => answer.noted({ note: "jam" }));
            sm.addHandler(doorJammed.noteLater, (_args, { answer }) => answer.notedLater({ note: "later" }));
          },
          doorDefaults(doorOpen, doorJammed),
          lightDefaults(lightOn, lightOff),
        ),
      );

      const result = dispatch(target, push());

      expect(String(target.door)).toBe("door.jammed(at=0)");
      expect(String(target.light)).toBe("light.on(since=5)");
      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "busy [SF029] Make the failed variant's handlers succeed; report trouble there through state, not a refusal.",
      );
    });
  });

  describe("from an update handler", () => {
    const turn = defineSignal("turn");

    /** A dial that turn updates, a new instance of its one variant, set, whose update handler twist answers turned,
     * which the dial's row writes into shown, a prop twist's builder does not read. */
    function defineDial() {
      const dial = defineState<{ at: number; shown: number }>()
        .name("dial")
        .signals({ turn })
        .variant("set", { initial: true })
        .build();
      const { twist } = defineFlow(dial.set, {
        signals: { turn: (d) => ({ ...d, at: d.at + 1 }) },
        handlers: {
          twist: {
            on: "update",
            args: (d) => ({ at: d.at }),
            outcomes: { turned: ok<{ at: number }>().row((d, { at }) => ({ ...d, shown: at })) },
          },
        },
      });
      return { dial, twist };
    }

    it("another state takes it in the same step, on the snapshot the step started from; a further round runs that state's handlers, and one entry holds both changes", async () => {
      const { dial, twist } = defineDial();
      const lamp = defineState<{ level: number }>()
        .name("lamp")
        .signals({ turn })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      const { light } = defineFlow(lamp.on, {
        handlers: {
          light: {
            on: "enter",
            args: (l, ctx) => ({ level: l.level, dial: String(ctx.read("dial")) }),
            outcomes: { lampOn: ok() },
          },
        },
      });
      const read: string[] = [];
      defineFlow(lamp.off, {
        takes: [
          {
            from: () => [twist],
            rows: {
              turned: (l, { at }, ctx) => {
                read.push(`${String(l)} sees ${String(dial(ctx))}`);
                return lamp.on({ level: at });
              },
            },
          },
        ],
      });
      const calls: string[] = [];
      const entries: StateFlowLogEntry[] = [];
      const target = { dial: { at: 0, shown: 0 }, lamp: { level: 0 } };
      const typed = target as unknown as { dial: InstanceOf<typeof dial>; lamp: InstanceOf<typeof lamp> };
      applyFlow(
        target,
        [dial, lamp],
        (sm) => {
          // The builder sees only the new instance; the target still holds the old one until the step commits.
          sm.addHandler(twist, ({ at }, { answer }) => {
            calls.push(`update dial.set ${typed.dial.at} -> ${at}`);
            return answer.turned({ at: at * 10 });
          });
          // A later round's handlers get arguments built on the target with the outcomes folded.
          sm.addHandler(light, ({ level, dial: dialThen }, { answer }) => {
            calls.push(`enter lamp.on at ${level}, dial ${dialThen}`);
            return answer.lampOn();
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );

      expect(dispatch(target, turn()).kind).toBe(ResultKind.OK);
      await tick();

      expect(String(typed.dial)).toBe("dial.set(at=1 shown=10)");
      expect(String(typed.lamp)).toBe("lamp.on(level=10)");
      // The lamp's row ran on the snapshot the step started from, where the dial had not turned yet.
      expect(read).toEqual(["lamp.off(level=0) sees dial.set(at=0 shown=0)"]);
      expect(calls).toEqual(["update dial.set 0 -> 1", "enter lamp.on at 10, dial dial.set(at=1 shown=10)"]);
      expect(entries).toHaveLength(1);
      expect(entries[0].handlerResults.map((line) => `${line.type} ${line.stateName} ${line.result}`)).toEqual([
        "update dial OK(turned)",
        "enter lamp OK(lampOn)",
      ]);
      expect(entries[0].stateChanges).toEqual([
        { stateName: "dial", oldState: "dial.set(at=0 shown=0)", newState: "dial.set(at=1 shown=10)" },
        { stateName: "lamp", oldState: "lamp.off(level=0)", newState: "lamp.on(level=10)" },
      ]);
    });

    it("an update handler's and an enter handler's outcomes of one round both fold, the update's first, whatever the order of the states", async () => {
      const { dial, twist } = defineDial();
      const gauge = defineState<{ shown: string }>()
        .name("gauge")
        .signals({ turn })
        .variant("idle", { initial: true })
        .variant("live")
        .build();
      defineFlow(gauge.idle, { signals: { turn: (g) => gauge.live(g) } });
      // The gauge's fold reads the dial through ctx, which reads the step's target as folded so far.
      const { measure } = defineFlow(gauge.live, {
        handlers: {
          measure: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              read: ok<{ value: string }>().row((g, { value }, ctx) => ({
                ...g,
                shown: `${value} at ${dial(ctx).shown}`,
              })),
            },
          },
        },
      });
      const entries: StateFlowLogEntry[] = [];
      const target = { gauge: { shown: "" }, dial: { at: 0, shown: 0 } };
      // The gauge comes first in the flow's order; the phases, not that order, decide which outcome folds first.
      applyFlow(
        target,
        [gauge, dial],
        (sm) => {
          sm.addHandler(twist, ({ at }, { answer }) => answer.turned({ at: at * 10 }));
          sm.addHandler(measure, (_args, { answer }) => answer.read({ value: "needle" }));
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const typed = target as unknown as { gauge: InstanceOf<typeof gauge>; dial: InstanceOf<typeof dial> };

      expect(dispatch(target, turn()).kind).toBe(ResultKind.OK);
      await tick();

      expect(String(typed.dial)).toBe("dial.set(at=1 shown=10)");
      // The update phase runs before the enter phase, so the dial's outcome had folded when the gauge's folded.
      expect(typed.gauge.shown).toBe("needle at 10");
      expect(entries[0].handlerResults.map((line) => `${line.type} ${line.stateName} ${line.result}`)).toEqual([
        "update dial OK(turned)",
        "enter gauge OK(read)",
      ]);
    });
  });

  describe("in a transition's temp step", () => {
    const start = defineSignal("start");

    /**
     * A job holding a tag. start declares a transition whose temp, running, declares the enter handler mark, which
     * answers noted, and the tag takes it; done's transition handler work answers worked or refused. The failed, and
     * next, each keep the tag or build a new one.
     */
    function defineJob(failedTag: "kept" | "new", nextTag: "kept" | "new" = "kept") {
      const tag = defineState<{ label: string }>()
        .name("tag")
        .signals({ start })
        .variant("blank", { initial: true })
        .variant("set")
        .build();
      const job = defineState<{ tag: InstanceOf<typeof tag> }>()
        .name("job")
        .holds({ tag })
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(job.idle, {
        signals: {
          start: (j) =>
            StateResult.transition(
              job.done(nextTag === "kept" ? j : { tag: tag.blank({ label: "none" }) }),
              job.running(j),
              job.failed(failedTag === "kept" ? j : { tag: tag.blank({ label: "none" }) }),
            ),
        },
      });
      const jobRunning = defineFlow(job.running, {
        handlers: {
          mark: { on: "enter", args: () => ({}), outcomes: { noted: ok<{ label: string }>().row((j) => j) } },
        },
      });
      const jobDone = defineFlow(job.done, {
        handlers: {
          work: { on: "transition", args: () => ({}), outcomes: { worked: ok(), refused: rejected("no") } },
        },
      });
      defineFlow(tag.blank, {
        takes: [{ from: () => [jobRunning.mark], rows: { noted: (_t, { label }) => tag.set({ label }) } }],
      });
      return { job, tag, jobRunning, jobDone };
    }

    it.each([
      ["next", "worked", "job.done(tag=tag.set(label=hot))"],
      ["failed", "refused", "job.failed(tag=tag.set(label=hot))"],
    ] as const)("an answer below the declaring node commits with the temp when both ends keep that node, and the end at %s keeps it", async (_end, work, ended) => {
      const { job, tag, jobRunning, jobDone } = defineJob("kept");
      const target = { job: { tag: tag.blank({ label: "" }) } };
      applyFlow(target, [job], (sm) => {
        sm.addHandler(jobRunning.mark, (_args, { answer }) => answer.noted({ label: "hot" }));
        sm.addHandler(jobDone.work, async (_args, { answer }) => answer[work]());
      });
      const typed = target as unknown as { job: InstanceOf<typeof job> };

      const pending = dispatch(target, start());

      expect(String(typed.job)).toBe("job.running(tag=tag.set(label=hot))");
      await pending.done();
      expect(String(typed.job)).toBe(ended);
    });

    it("an answer below the declaring node that an end builds anew is an Error: the temp step is refused, and no transition starts", () => {
      const { job, tag, jobRunning, jobDone } = defineJob("new");
      const works: string[] = [];
      const target = { job: { tag: tag.blank({ label: "" }) } };
      applyFlow(target, [job], (sm) => {
        sm.addHandler(jobRunning.mark, (_args, { answer }) => answer.noted({ label: "hot" }));
        sm.addHandler(jobDone.work, async (_args, { answer }) => {
          works.push("work");
          return answer.worked();
        });
      });
      const typed = target as unknown as { job: InstanceOf<typeof job> };

      const result = dispatch(target, start());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "job.tag: the row noted of tag.blank answered for a node the transition of job decides at its next or failed; two answers would decide one state [SF031] Fold the outcome into the transition's next and failed, or into a node outside them.",
      );
      // The refused temp step takes job to the failed its reducer declared, and no work runs.
      expect(String(typed.job)).toBe("job.failed(tag=tag.blank(label=none))");
      expect(works).toEqual([]);
    });

    it("an answer below the declaring node that next builds anew is an Error too, though the failed keeps that node", () => {
      const { job, tag, jobRunning, jobDone } = defineJob("kept", "new");
      const target = { job: { tag: tag.blank({ label: "old" }) } };
      applyFlow(target, [job], (sm) => {
        sm.addHandler(jobRunning.mark, (_args, { answer }) => answer.noted({ label: "hot" }));
        sm.addHandler(jobDone.work, async (_args, { answer }) => answer.worked());
      });
      const typed = target as unknown as { job: InstanceOf<typeof job> };

      const result = dispatch(target, start());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toBe(
        "job.tag: the row noted of tag.blank answered for a node the transition of job decides at its next or failed; two answers would decide one state [SF031] Fold the outcome into the transition's next and failed, or into a node outside them.",
      );
      expect(String(typed.job)).toBe("job.failed(tag=tag.blank(label=old))");
    });

    describe("an answer of a node outside the declaring node's subtree", () => {
      const stop = defineSignal("stop");

      /** A house holding a job, whose running declares mark, which answers noted, and a lamp; the house and the lamp
       * take noted. */
      function defineHouse() {
        const job = defineState<{ n: number }>()
          .name("job")
          .signals({ start, stop })
          .variant("idle", { initial: true })
          .variant("running", { transitional: true })
          .variant("done", { async: true })
          .variant("failed")
          .build();
        defineFlow(job.idle, {
          signals: { start: (j) => StateResult.transition(job.done(j), job.running(j), job.failed(j)) },
        });
        const jobRunning = defineFlow(job.running, {
          signals: { stop: (j) => job.failed(j) },
          handlers: {
            mark: { on: "enter", args: () => ({}), outcomes: { noted: ok<{ note: string }>().row((j) => j) } },
          },
        });
        const jobDone = defineFlow(job.done, {
          handlers: {
            work: { on: "transition", args: () => ({}), outcomes: { worked: ok(), refused: rejected("no") } },
          },
        });
        const house = defineState<{ job: InstanceOf<typeof job>; note: string }>()
          .name("house")
          .holds({ job })
          .signals({ start, stop })
          .variant("quiet", { initial: true })
          .variant("busy")
          .build();
        defineFlow(house.quiet, {
          takes: [{ from: () => [jobRunning.mark], rows: { noted: (h, { note }) => house.busy({ ...h, note }) } }],
        });
        const lamp = defineState<{ note: string }>()
          .name("lamp")
          .signals({ start, stop })
          .variant("off", { initial: true })
          .variant("on")
          .build();
        defineFlow(lamp.off, {
          takes: [{ from: () => [jobRunning.mark], rows: { noted: (_l, { note }) => lamp.on({ note }) } }],
        });
        return { job, house, lamp, jobRunning, jobDone };
      }

      it.each([
        ["next", "done"],
        ["failed", "failed"],
        ["an abort", "failed"],
      ])("commits with the temp, from a state above the declaring node or another state, and stays at the end at %s", async (end, ended) => {
        const { job, house, lamp, jobRunning, jobDone } = defineHouse();
        let settle: (worked: boolean) => void = () => {};
        const target = { house: { job: job.idle({ n: 0 }), note: "" }, lamp: { note: "" } };
        applyFlow(target, [house, lamp], (sm) => {
          sm.addHandler(jobRunning.mark, (_args, { answer }) => answer.noted({ note: "hot" }));
          sm.addHandler(
            jobDone.work,
            (_args, { answer, signal }) =>
              new Promise((resolve) => {
                settle = (worked) => resolve(worked ? answer.worked() : answer.refused());
                signal.addEventListener("abort", () => resolve(answer.worked()));
              }),
          );
        });
        const typed = target as unknown as { house: InstanceOf<typeof house>; lamp: InstanceOf<typeof lamp> };
        await using send = await lock(target);

        const pending = send(start());

        // The house's answer keeps the job, which stands there as the temp step committed it.
        expect(String(typed.house)).toBe("house.busy(job=job.running(n=0) note=hot)");
        expect(String(typed.lamp)).toBe("lamp.on(note=hot)");
        if (end === "an abort") {
          await send(stop(), { abort: true }).done();
        } else {
          settle(end === "next");
        }
        await pending.done();
        expect(String(typed.house)).toBe(`house.busy(job=job.${ended}(n=0) note=hot)`);
        expect(String(typed.lamp)).toBe("lamp.on(note=hot)");
      });
    });
  });

  describe("nested nodes", () => {
    const ring = defineSignal("ring");

    /**
     * A house holding a lamp and a bell; ring reaches the bell, whose ringing declares the enter handler chime, which
     * answers rang. The house's alert and the lamp's on declare the enter handlers alarm and light.
     */
    function defineHouse() {
      const bell = defineState<{ loud: boolean }>()
        .name("bell")
        .signals({ ring })
        .variant("quiet", { initial: true })
        .variant("ringing")
        .build();
      defineFlow(bell.quiet, { signals: { ring: () => bell.ringing({ loud: false }) } });
      const { chime } = defineFlow(bell.ringing, {
        handlers: {
          chime: {
            on: "enter",
            args: () => ({}),
            outcomes: { rang: ok<{ loud: boolean }>().row((b, { loud }) => ({ ...b, loud })) },
          },
        },
      });
      const lamp = defineState<{ lit: boolean }>()
        .name("lamp")
        .signals({ ring })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      const { light } = defineFlow(lamp.on, {
        handlers: { light: { on: "enter", args: (_l, ctx) => ({ key: ctx.key }), outcomes: { lampOn: ok() } } },
      });
      const house = defineState<{ lamp: InstanceOf<typeof lamp>; bell: InstanceOf<typeof bell> }>()
        .name("house")
        .holds({ lamp, bell })
        .signals({ ring })
        .variant("idle", { initial: true })
        .variant("alert")
        .build();
      const { alarm } = defineFlow(house.alert, {
        handlers: {
          alarm: {
            on: "enter",
            args: (h) => ({ lamp: String(h.lamp), bell: String(h.bell) }),
            outcomes: { alarmed: ok() },
          },
        },
      });
      return { bell, lamp, house, chime, light, alarm };
    }
    type House = ReturnType<typeof defineHouse>;

    /** The house's and the lamp's handlers answering an outcome that changes nothing. */
    const houseDefaults =
      ({ alarm, light }: House) =>
      (sm: StateManager): void => {
        sm.addHandler(alarm, (_args, { answer }) => answer.alarmed());
        sm.addHandler(light, (_args, { answer }) => answer.lampOn());
      };

    it("a parent's answer holds the child's, and takes the step's change below it", () => {
      const { bell, lamp, house, chime, light, alarm } = defineHouse();
      defineFlow(house.idle, { takes: [{ from: () => [chime], rows: { rang: (h) => house.alert(h) } }] });
      defineFlow(lamp.off, { takes: [{ from: () => [chime], rows: { rang: () => lamp.on({ lit: true }) } }] });
      const calls: string[] = [];
      const target = { house: { lamp: lamp.off({ lit: false }), bell: bell.quiet({ loud: false }) } };
      applyFlow(target, [house], (sm) => {
        sm.addHandler(chime, (_args, { answer }) => answer.rang({ loud: true }));
        sm.addHandler(alarm, ({ lamp: lampThen, bell: bellThen }, { answer }) => {
          calls.push(`enter house.alert holding ${lampThen} and ${bellThen}`);
          return answer.alarmed();
        });
        sm.addHandler(light, ({ key }, { answer }) => {
          calls.push(`enter lamp.on, key ${String(key)}`);
          return answer.lampOn();
        });
      });
      const typed = target as unknown as { house: InstanceOf<typeof house> };

      expect(dispatch(target, ring()).kind).toBe(ResultKind.OK);

      expect(String(typed.house)).toBe("house.alert(lamp=lamp.on(lit=T) bell=bell.ringing(loud=T))");
      // Parents first: the house, then its lamp. The bell's change of the step stands in the house's answer, folded.
      expect(calls).toEqual([
        "enter house.alert holding lamp.on(lit=T) and bell.ringing(loud=T)",
        "enter lamp.on, key undefined",
      ]);
    });

    it("a parent's answer that replaces a child whose own row answered too is an Error", () => {
      const made = defineHouse();
      const { bell, lamp, house, chime } = made;
      defineFlow(house.idle, {
        takes: [{ from: () => [chime], rows: { rang: (h) => house.alert({ ...h, lamp: lamp.off({ lit: false }) }) } }],
      });
      defineFlow(lamp.off, { takes: [{ from: () => [chime], rows: { rang: () => lamp.on({ lit: true }) } }] });
      const target = { house: { lamp: lamp.off({ lit: false }), bell: bell.quiet({ loud: false }) } };
      applyFlow(
        target,
        [house],
        withDefaults((sm) => {
          sm.addHandler(chime, (_args, { answer }) => answer.rang({ loud: true }));
        }, houseDefaults(made)),
      );
      const before = target.house;

      const result = dispatch(target, ring());

      expect(result.error?.message).toBe(
        "house replaced or removed house.lamp, whose own reducer also answered [SF023] Keep the nested state in the parent's answer, or let only one of the two reducers answer.",
      );
      expect(target.house).toBe(before);
    });

    it("a parent's answer that replaces a child the step changes is an Error", () => {
      const made = defineHouse();
      const { bell, lamp, house, chime } = made;
      defineFlow(house.idle, {
        takes: [
          { from: () => [chime], rows: { rang: (h) => house.alert({ ...h, bell: bell.quiet({ loud: true }) }) } },
        ],
      });
      const target = { house: { lamp: lamp.off({ lit: false }), bell: bell.quiet({ loud: false }) } };
      applyFlow(
        target,
        [house],
        withDefaults((sm) => {
          sm.addHandler(chime, (_args, { answer }) => answer.rang({ loud: true }));
        }, houseDefaults(made)),
      );
      const before = target.house;

      const result = dispatch(target, ring());

      expect(result.error?.message).toBe(
        "house: the row rang of house.idle answered for house.bell, which this step changes already; two answers would decide one state [SF030] Let one of the two decide that node: drop the row's change or the step's.",
      );
      expect(target.house).toBe(before);
    });
  });

  // Unique outcome names are the variant options' form only: a row under `takes` names the handlers whose outcome it
  // takes, so states that declare their handlers in defineFlow may share a name.
  describe("outcome names are unique in a flow", () => {
    it("applyFlow throws when two states declare outcomes of one name", () => {
      const driver = defineState<{ manifest: Manifest | null }>()
        .name("driver")
        .variant("idle", { initial: true })
        .variant("active", {
          async: true,
          handlers: { fetch: { on: "transition", args: () => ({}), outcomes: { loaded: ok<Loaded>() } } },
        })
        .build();
      const cache = defineState<{ hits: number }>()
        .name("cache")
        .variant("cold", { initial: true })
        .variant("warm", {
          handlers: { warm: { on: "enter", args: () => ({}), outcomes: { loaded: ok<{ hits: number }>() } } },
        })
        .build();

      expect(() => applyFlow({ driver: { manifest: null }, cache: { hits: 0 } }, [driver, cache], () => {})).toThrow(
        "driver and cache both declare an outcome named loaded; every state with a row of that name takes it, so one state of a flow declares it",
      );
    });

    it("applyFlow throws for a definition that only a .holds() names, as that of an empty Items", () => {
      const created = defineState<{ id: string }>()
        .name("producer")
        .variant("active", {
          initial: true,
          handlers: { create: { on: "enter", args: () => ({}), outcomes: { created: ok<{ id: string }>() } } },
        })
        .build();
      const media = defineState<{ producers: Items<typeof created> }>()
        .name("media")
        .holds({ producers: created })
        .variant("idle", { initial: true })
        .build();
      const stats = defineState<{ count: number }>()
        .name("stats")
        .variant("counted", {
          initial: true,
          handlers: { count: { on: "update", args: () => ({}), outcomes: { created: ok<{ count: number }>() } } },
        })
        .build();

      expect(() =>
        applyFlow({ media: { producers: created.items() }, stats: { count: 0 } }, [media, stats], () => {}),
      ).toThrow("producer and stats both declare an outcome named created");
    });

    it("one state may declare a name on several variants", () => {
      const job = defineState<{ n: number }>()
        .name("job")
        .variant("idle", {
          initial: true,
          handlers: { finish: { on: "update", args: () => ({}), outcomes: { done: ok<{ n: number }>() } } },
        })
        .variant("running", {
          handlers: { finish: { on: "enter", args: () => ({}), outcomes: { done: ok<{ n: number }>() } } },
        })
        .build();

      expect(() => applyFlow({ job: { n: 0 } }, [job], () => {})).not.toThrow();
    });
  });
});
