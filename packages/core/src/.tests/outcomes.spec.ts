import { describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FailureData,
  type HandlerRef,
  type Implementation,
  type Items,
  ignored,
  lock,
  ok,
  passedByCaller,
  type Result,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  stateVar,
} from "..";

/**
 * The outcomes of declared synchronous handlers, by kind and moment. An ok outcome with data of an enter or update
 * handler folds into the node in the same step by the row on its declaration, and every other state that takes it
 * under `takes` takes it there. A rejected outcome refuses the step, and the failed step's `failure` row gets its name
 * and its data. An ignored outcome, or an ok one without data, changes nothing. The send's result records every
 * outcome. Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("outcomes of declared synchronous handlers", () => {
  const start = defineSignal("start");
  const stop = defineSignal("stop");
  const change = defineSignal<{ volume: number }>("change");

  type StreamProps = { track: string | null; volume: number; applied: number | null };
  const blank: StreamProps = { track: null, volume: 0, applied: null };

  // Log entries and a background handler's answer arrive on later microtasks; a timer turn is after all of them.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const variantOf = (instance: object): string => String(stateVar(instance));

  /**
   * A stream: start enters live, change gives live another instance, stop leaves it, each with failed as its failed.
   * live declares open (enter), check (enter), apply (update), close (exit), announce (commit) and watch (background);
   * failed declares note (enter). `failures` collects what failed's `failure` row gets. Returns the state and the refs
   * of live's and failed's handlers.
   */
  function defineStream(failures: FailureData[] = []) {
    const stream = defineState<StreamProps>()
      .name("stream")
      .signals({ start, stop, change })
      .variant("off", { initial: true })
      .variant("live")
      .variant("failed")
      .build();
    defineFlow(stream.off, { signals: { start: (s) => StateResult.ok(stream.live(s), stream.failed(s)) } });
    const streamLive = defineFlow(stream.live, {
      signals: {
        change: (s, { volume }) => StateResult.ok(stream.live({ ...s, volume }), stream.failed(s)),
        stop: (s) => StateResult.ok(stream.off(s), stream.failed(s)),
      },
      handlers: {
        open: {
          on: "enter",
          args: (s) => ({ volume: s.volume }),
          outcomes: {
            opened: ok<{ track: string }>().row((s, { track }) => ({ ...s, track })),
            none: ignored(),
            plain: ok(),
            refused: rejected<{ code: number }>("the browser refused"),
          },
        },
        check: { on: "enter", args: () => ({}), outcomes: { fine: ok(), blown: rejected() } },
        apply: {
          on: "update",
          args: (s) => ({ volume: s.volume }),
          outcomes: {
            applied: ok<{ volume: number }>().row((s, { volume }) => ({ ...s, applied: volume })),
            skipped: ignored("same volume"),
            ended: rejected("the track ended"),
          },
        },
        close: {
          on: "exit",
          args: () => ({}),
          outcomes: { closed: ok(), left: ignored(), stuck: rejected<{ why: string }>() },
        },
        announce: {
          on: "commit",
          args: (s) => ({ track: s.track }),
          outcomes: { announced: ok(), quiet: ignored("nobody listens") },
        },
        watch: { on: "background", args: () => ({}), outcomes: { watched: ok() } },
      },
    });
    const streamFailed = defineFlow(stream.failed, {
      handlers: { note: { on: "enter", args: () => ({}), outcomes: { noted: ok() } } },
      failure: (s, failure) => {
        failures.push(failure);
        return s;
      },
    });
    return { stream, streamLive, streamFailed };
  }
  type Stream = ReturnType<typeof defineStream>;

  /**
   * `setup`, followed by a default for every handler of `stream` it leaves unregistered, since the target's first send
   * needs each: an enter, update, exit or commit handler answers an outcome that changes nothing (open none, check
   * fine, apply skipped, close closed, announce announced, note noted), and the background handler never answers.
   * `setup` registers through a copy of `sm` that notes each handler it registers, since a handler is registered once.
   */
  function withTheRest({ streamLive, streamFailed }: Stream, setup: (sm: StateManager) => void) {
    return (sm: StateManager) => {
      const registered = new Set<HandlerRef>();
      setup({
        ...sm,
        implement: (handler: HandlerRef, implementation: never) => {
          registered.add(handler);
          sm.implement(handler, implementation);
        },
      } as StateManager);
      const { open, check, apply, close, announce, watch } = streamLive;
      const { note } = streamFailed;
      const defaults: Array<[HandlerRef, () => void]> = [
        [open, () => sm.implement(open, (_args, { answer }) => answer.none())],
        [check, () => sm.implement(check, (_args, { answer }) => answer.fine())],
        [apply, () => sm.implement(apply, (_args, { answer }) => answer.skipped())],
        [close, () => sm.implement(close, (_args, { answer }) => answer.closed())],
        [announce, () => sm.implement(announce, (_args, { answer }) => answer.announced())],
        [watch, () => sm.implement(watch, () => new Promise<never>(() => {}))],
        [note, () => sm.implement(note, (_args, { answer }) => answer.noted())],
      ];
      for (const [handler, register] of defaults) {
        if (!registered.has(handler)) {
          register();
        }
      }
    };
  }

  function applyStream(defined: Stream, setup: (sm: StateManager) => void, from: StreamProps = blank) {
    const entries: StateFlowLogEntry[] = [];
    const target = { stream: from };
    applyFlow(target, [defined.stream], withTheRest(defined, setup), {
      logHandlers: [(entry) => entries.push(entry)],
    });
    return { target, entries };
  }

  describe("an ok outcome", () => {
    it("an enter handler's ok outcome with data folds into its node by the row on its declaration, in its step: the commit handlers see it folded", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const announced: unknown[] = [];
      const { target } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
        sm.implement(streamLive.announce, (args, { answer }) => {
          announced.push(args);
          return answer.announced();
        });
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);

      expect(target.stream).toMatchObject({ track: "mic" });
      expect(variantOf(target.stream)).toBe("stream.live");
      expect(announced).toEqual([{ track: "mic" }]);
    });

    it("an update handler's ok outcome with data folds likewise", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const { target } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.apply, ({ volume }, { answer }) => answer.applied({ volume: volume * 10 }));
      });
      dispatch(target, start());

      expect(dispatch(target, change({ volume: 3 })).kind).toBe(ResultKind.OK);

      expect(target.stream).toMatchObject({ volume: 3, applied: 30 });
    });

    it("an ok outcome without data and an ignored outcome change nothing, at entry, update and exit, and the step commits", async () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const { target, entries } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.open, (_args, { answer }) => answer.plain());
        sm.implement(streamLive.check, (_args, { answer }) => answer.fine());
        sm.implement(streamLive.apply, (_args, { answer }) => answer.skipped());
        sm.implement(streamLive.close, (_args, { answer }) => answer.left());
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);
      expect(dispatch(target, change({ volume: 1 })).kind).toBe(ResultKind.OK);
      expect(dispatch(target, stop()).kind).toBe(ResultKind.OK);

      expect(variantOf(target.stream)).toBe("stream.off");
      expect(target.stream).toMatchObject({ track: null, volume: 1, applied: null });
      await tick();
      expect(
        entries.flatMap((entry) => entry.handlerResults.map(({ handlerName, result }) => [handlerName, result])),
      ).toEqual([
        ["stream.live.open", "OK: plain"],
        ["stream.live.check", "OK: fine"],
        // announce's default (see withTheRest).
        ["stream.live.announce", "OK: announced"],
        ["stream.live.apply", "Ignored: skipped"],
        ["stream.live.close", "Ignored: left"],
      ]);
    });

    it("a row that folds an outcome into another variant is an Error that refuses the step (SF061)", () => {
      const stream = defineState<StreamProps>()
        .name("stream")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("live")
        .build();
      defineFlow(stream.off, { signals: { start: (s) => stream.live(s) } });
      const { open } = defineFlow(stream.live, {
        handlers: {
          open: {
            on: "enter",
            args: () => ({}),
            outcomes: { opened: ok<{ track: string }>().row((s, { track }) => stream.off({ ...s, track })) },
          },
        },
      });
      const target = { stream: blank };
      applyFlow(target, [stream], (sm) => {
        sm.implement(open, (_args, { answer }) => answer.opened({ track: "mic" }));
      });

      const result = dispatch(target, start());

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.code).toBe("SF061");
      expect(variantOf(target.stream)).toBe("stream.off");
    });
  });

  describe("a rejected outcome", () => {
    it("an enter, update or exit handler's rejected outcome refuses the step: the failed its reducer named commits, and its failure row gets kind rejected, the outcome's name, its reason and a frozen copy of its data", () => {
      const failures: FailureData[] = [];
      const { stream, streamLive, streamFailed } = defineStream(failures);
      const refusal = { code: 7 };
      // Each target refuses at the handler it names; every other handler of it answers without refusing.
      const refusing = (refuse: "open" | "apply" | "close") =>
        applyStream({ stream, streamLive, streamFailed }, (sm) => {
          sm.implement(streamLive.open, (_args, { answer }) =>
            refuse === "open" ? answer.refused(refusal) : answer.plain(),
          );
          sm.implement(streamLive.apply, (_args, { answer }) =>
            refuse === "apply" ? answer.ended() : answer.skipped(),
          );
          sm.implement(streamLive.close, (_args, { answer }) =>
            refuse === "close" ? answer.stuck({ why: "busy" }) : answer.closed(),
          );
        }).target;

      const atEntry = refusing("open");
      const refused = dispatch(atEntry, start());
      const atUpdate = refusing("apply");
      dispatch(atUpdate, start());
      const atExit = refusing("close");
      dispatch(atExit, start());

      expect([refused.kind, refused.message]).toEqual([ResultKind.Rejected, "refused"]);
      expect(dispatch(atUpdate, change({ volume: 2 })).kind).toBe(ResultKind.Rejected);
      // The failed step leaves live too, so close refuses again there. A failed step commits whatever its handlers
      // answer, and its own refusal makes the send's result an Error.
      expect(dispatch(atExit, stop()).kind).toBe(ResultKind.Error);
      expect([atEntry, atUpdate, atExit].map((target) => variantOf(target.stream))).toEqual([
        "stream.failed",
        "stream.failed",
        "stream.failed",
      ]);
      // A `failure` row also gets the id of the handler whose refusal failed the step.
      expect(failures).toEqual([
        {
          kind: "rejected",
          reason: "refused",
          error: undefined,
          outcome: "refused",
          data: { code: 7 },
          handler: "stream.live.open",
        },
        {
          kind: "rejected",
          reason: "ended",
          error: undefined,
          outcome: "ended",
          handler: "stream.live.apply",
        },
        {
          kind: "rejected",
          reason: "stuck",
          error: undefined,
          outcome: "stuck",
          data: { why: "busy" },
          handler: "stream.live.close",
        },
      ]);
      expect(failures[0].data).not.toBe(refusal);
      expect(Object.isFrozen(failures[0].data)).toBe(true);
    });

    it("a refusal that names no declared outcome gives the failure row no outcome: a throw is kind error", () => {
      const failures: FailureData[] = [];
      const { stream, streamLive, streamFailed } = defineStream(failures);
      const { target } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.open, () => {
          throw new Error("no device");
        });
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.Error);

      expect(failures).toHaveLength(1);
      expect(Object.keys(failures[0]).sort()).toEqual(["error", "handler", "kind", "reason"]);
      expect(failures[0]).toMatchObject({ kind: "error", reason: "no device" });
    });

    it("of two refusals of one step, the earlier's outcome and data reach the failure row", () => {
      const failures: FailureData[] = [];
      const { stream, streamLive, streamFailed } = defineStream(failures);
      const { target } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.open, (_args, { answer }) => answer.refused({ code: 1 }));
        sm.implement(streamLive.check, (_args, { answer }) => answer.blown());
      });

      dispatch(target, start());

      expect(failures).toMatchObject([{ kind: "rejected", outcome: "refused", data: { code: 1 } }]);
    });

    it("an undefined failure row is no row, as one left out: the refused step's failed commits, and the result is the refusal", () => {
      const lamp = defineState<{ watts: number }>()
        .name("lamp")
        .signals({ start })
        .variant("off", { initial: true })
        .variant("on")
        .variant("broken")
        .build();
      defineFlow(lamp.off, { signals: { start: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)) } });
      const { bulb } = defineFlow(lamp.on, {
        handlers: { bulb: { on: "enter", args: () => ({}), outcomes: { blown: rejected("the bulb blew") } } },
      });
      defineFlow(lamp.broken, { failure: undefined });
      const target = { lamp: { watts: 60 } };
      applyFlow(target, [lamp], (sm) => sm.implement(bulb, (_args, { answer }) => answer.blown()), {
        logHandlers: [() => {}],
      });

      const result = dispatch(target, start());

      expect([result.kind, result.message]).toEqual([ResultKind.Rejected, "blown"]);
      expect(variantOf(target.lamp)).toBe("lamp.broken");
    });
  });

  describe("a commit handler's outcome", () => {
    it("is logged by name and refuses nothing", async () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const { target, entries } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.announce, (_args, { answer }) => answer.quiet());
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);

      await tick();
      // open's and check's defaults (see withTheRest), then the case's own.
      expect(entries[0].handlerResults).toEqual([
        { type: "enter", handlerName: "stream.live.open", stateName: "stream", result: "Ignored: none" },
        { type: "enter", handlerName: "stream.live.check", stateName: "stream", result: "OK: fine" },
        {
          type: "commit",
          handlerName: "stream.live.announce",
          stateName: "stream",
          result: "Ignored: quiet",
        },
      ]);
    });
  });

  describe("other states", () => {
    /** A panel that takes the opened outcome of the stream's `open` and, were they reached, its refused and none. */
    function definePanel(taken: string[], open: Stream["streamLive"]["open"]) {
      const panel = defineState<{ track: string | null }>()
        .name("panel")
        .signals({ start })
        .variant("shown", { initial: true })
        .build();
      defineFlow(panel.shown, {
        takes: [
          {
            from: () => [open],
            // Cast: the type of `takes` refuses rows of refused and none, which the engine does not hand on.
            rows: {
              opened: (p: { track: string | null }, { track }: { track: string }) => {
                taken.push("opened");
                return { ...p, track };
              },
              refused: (p: { track: string | null }) => {
                taken.push("refused");
                return p;
              },
              none: (p: { track: string | null }) => {
                taken.push("none");
                return p;
              },
            } as never,
          },
        ],
      });
      return panel;
    }

    it("take an enter handler's ok outcome with data by their row of it under takes, in the same step", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const taken: string[] = [];
      const panel = definePanel(taken, streamLive.open);
      const target = { stream: blank, panel: { track: null } };
      applyFlow(
        target,
        [stream, panel],
        withTheRest({ stream, streamLive, streamFailed }, (sm) => {
          sm.implement(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
        }),
      );

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);

      expect(taken).toEqual(["opened"]);
      expect(target.panel).toMatchObject({ track: "mic" });
    });

    it("never take a rejected or an ignored outcome", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const taken: string[] = [];
      const panel = definePanel(taken, streamLive.open);
      let answerWith: "none" | "refused" = "none";
      const target = { stream: blank, panel: { track: null } };
      applyFlow(
        target,
        [stream, panel],
        withTheRest({ stream, streamLive, streamFailed }, (sm) => {
          sm.implement(streamLive.open, (_args, { answer }) =>
            answerWith === "none" ? answer.none() : answer.refused({ code: 1 }),
          );
        }),
      );

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);
      dispatch(target, stop());
      answerWith = "refused";
      expect(dispatch(target, start()).kind).toBe(ResultKind.Rejected);

      expect(taken).toEqual([]);
    });

    it("a sibling of the same state does not take a node's outcome: only the node that answered folds it", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const desk = defineState<{ streams: Items<typeof stream> }>()
        .name("desk")
        .holds({ streams: stream })
        .signals({ start })
        .variant("open", { initial: true })
        .build();
      defineFlow(desk.open, {});
      const target = {
        desk: { streams: stream.items().with("a", stream.off(blank)).with("b", stream.live(blank)) },
      };
      applyFlow(
        target,
        [desk],
        withTheRest({ stream, streamLive, streamFailed }, (sm) => {
          sm.implement(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
        }),
      );

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);

      expect(target.desk.streams.get("a")).toMatchObject({ track: "mic" });
      expect(target.desk.streams.get("b")).toMatchObject({ track: null });
    });
  });

  describe("the records of a send's result", () => {
    it("the result reports each declared handler's outcome, per node, in the order of the calls, the failed step's handlers and a throw's error included; outcomesOf narrows them to one handler", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const thrown = new Error("no device");
      const answering = (answer: "refuse" | "throw") =>
        applyStream({ stream, streamLive, streamFailed }, (sm) => {
          sm.implement(streamLive.open, (_args, tools) => {
            if (answer === "throw") {
              throw thrown;
            }
            return tools.answer.refused({ code: 2 });
          });
          sm.implement(streamLive.check, (_args, tools) => tools.answer.fine());
          sm.implement(streamFailed.note, (_args, tools) => tools.answer.noted());
        }).target;

      const refused = dispatch(answering("refuse"), start());
      const failed = dispatch(answering("throw"), start());

      expect(refused.outcomes).toEqual([
        {
          handler: "stream.live.open",
          path: "stream",
          kind: "rejected",
          name: "refused",
          reason: undefined,
          data: { code: 2 },
        },
        { handler: "stream.live.check", path: "stream", kind: "ok", name: "fine", reason: undefined, data: undefined },
        {
          handler: "stream.failed.note",
          path: "stream",
          kind: "ok",
          name: "noted",
          reason: undefined,
          data: undefined,
        },
      ]);
      expect(failed.outcomesOf(streamLive.open)).toEqual([
        { handler: "stream.live.open", path: "stream", kind: "error", name: "error", reason: undefined, data: thrown },
      ]);
    });

    it("a send that declares a transition reports its temp step's records on its result, and those of an end that ran inside it after them", () => {
      // With a transition handler on done the transition waits for its work; with none its end runs inside the send.
      const working = defineState<{ n: number }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(working.idle, {
        signals: { start: (j) => StateResult.transition(working.done(j), working.running(j), working.failed(j)) },
      });
      const workingRunning = defineFlow(working.running, {
        handlers: { mark: { on: "enter", args: () => ({}), outcomes: { marked: ok() } } },
      });
      const workingDone = defineFlow(working.done, {
        handlers: {
          finish: { on: "enter", args: () => ({}), outcomes: { finished: ok() } },
          work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } },
        },
      });
      const plain = defineState<{ n: number }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(plain.idle, {
        signals: { start: (j) => StateResult.transition(plain.done(j), plain.running(j), plain.failed(j)) },
      });
      const plainRunning = defineFlow(plain.running, {
        handlers: { mark: { on: "enter", args: () => ({}), outcomes: { marked: ok() } } },
      });
      const plainDone = defineFlow(plain.done, {
        handlers: { finish: { on: "enter", args: () => ({}), outcomes: { finished: ok() } } },
      });
      const pendingTarget = { job: { n: 0 } };
      applyFlow(pendingTarget, [working], (sm) => {
        sm.implement(workingRunning.mark, (_args, { answer }) => answer.marked());
        sm.implement(workingDone.finish, (_args, { answer }) => answer.finished());
        sm.implement(workingDone.work, async (_args, { answer }) => answer.worked());
      });
      const endedTarget = { job: { n: 0 } };
      applyFlow(endedTarget, [plain], (sm) => {
        sm.implement(plainRunning.mark, (_args, { answer }) => answer.marked());
        sm.implement(plainDone.finish, (_args, { answer }) => answer.finished());
      });

      const pending = dispatch(pendingTarget, start());
      const ended = dispatch(endedTarget, start());

      expect(pending.kind).toBe(ResultKind.InTransition);
      expect(pending.outcomes.map(({ name }) => name)).toEqual(["marked"]);
      expect(ended.kind).toBe(ResultKind.OK);
      expect(ended.outcomes.map(({ name }) => name)).toEqual(["marked", "finished"]);
      return pending.done();
    });

    it("a send whose step started a background handler reports its handlers' records on its result and on its done(), the background handler's after them", async () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const { target } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.implement(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
        sm.implement(streamLive.watch, async (_args, { answer }) => answer.watched());
      });
      await using send = await lock(target);

      const result = send(start());
      const done = await result.done();

      // fine is check's default (see withTheRest).
      expect(result.outcomes.map(({ name }) => name)).toEqual(["opened", "fine"]);
      expect(done.outcomes.map(({ name }) => name)).toEqual(["opened", "fine", "watched"]);
    });
  });

  describe("commit delegates", () => {
    it("the delegates an outcome carries run right after its step commits, before the commit handlers; a refused step drops them", () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const ran: string[] = [];
      const checking = (blow: boolean) =>
        applyStream({ stream, streamLive, streamFailed }, (sm) => {
          sm.implement(streamLive.open, (_args, { answer }) =>
            answer.plain().onCommit(
              () => ran.push("first"),
              () => ran.push("second"),
            ),
          );
          sm.implement(streamLive.check, (_args, { answer }) => (blow ? answer.blown() : answer.fine()));
          sm.implement(streamLive.announce, (_args, { answer }) => {
            ran.push("commit");
            return answer.announced();
          });
        }).target;

      expect(dispatch(checking(true), start()).kind).toBe(ResultKind.Rejected);
      expect(ran).toEqual([]);
      expect(dispatch(checking(false), start()).kind).toBe(ResultKind.OK);

      expect(ran).toEqual(["first", "second", "commit"]);
    });
  });

  describe("an outcome's message", () => {
    const switchOn = defineSignal("switchOn");
    const dim = defineSignal("dim");
    const switchOff = defineSignal("switchOff");
    const ping = defineSignal("ping");
    const warm = defineSignal("warm");

    type BulbProps = { watts: number; glow?: DisposableBox<Glow> };
    /** The string form of a bulb's data, in the outcomes that declare one. */
    const inWatts = ({ watts }: BulbProps): string => `${watts} W`;
    /** A string form that throws. */
    const noForm = (): string => {
      throw new Error("no form");
    };
    /** What a bulb's flicker carries in a box. */
    class Glow {
      disposed = 0;
      [Symbol.dispose](): void {
        this.disposed += 1;
      }
    }

    /**
     * A bulb: switchOn enters on, dim gives on another instance, switchOff leaves it, ping asks for on's call beep, and
     * warm is a declared transition into warm through warming. switchOn, dim and warm name failed as their failed,
     * whose `failure` row `failures` collects. Every handler declares done and refused, neither with a string form;
     * on's enter handler light also declares outcomes with data and a string form, and garbled and flickered, whose
     * string form throws, as warm's heat's garbled does; flickered folds the box it carries.
     */
    function defineBulb(failures: FailureData[]) {
      const bulb = defineState<BulbProps>()
        .name("bulb")
        .signals({ switchOn, dim, switchOff, ping, warm })
        .variant("off", { initial: true })
        .variant("on")
        .variant("warming", { transitional: true })
        .variant("warm", { async: true })
        .variant("failed")
        .build();
      defineFlow(bulb.off, {
        signals: {
          switchOn: (s) => StateResult.ok(bulb.on(s), bulb.failed(s)),
          warm: (s) => StateResult.transition(bulb.warm(s), bulb.warming(s), bulb.failed(s)),
        },
      });
      const bulbOn = defineFlow(bulb.on, {
        signals: {
          dim: (s) => StateResult.ok(bulb.on({ watts: s.watts - 1 }), bulb.failed(s)),
          switchOff: (s) => bulb.off(s),
          ping: () => StateResult.call("beep", {}),
        },
        handlers: {
          light: {
            on: "enter",
            args: () => ({}),
            outcomes: {
              done: ok(),
              refused: rejected(),
              skipped: ignored(),
              litAt: ok<BulbProps>(undefined, inWatts).row((_s, { watts }) => ({ watts })),
              blown: rejected<BulbProps>(undefined, inWatts),
              garbled: ok<BulbProps>(undefined, noForm).row((_s, { watts }) => ({ watts })),
              flickered: ok<{ glow: DisposableBox<Glow> }>(undefined, noForm).row((s, { glow }) => ({ ...s, glow })),
            },
          },
          adjust: { on: "update", args: (s) => ({ watts: s.watts }), outcomes: { done: ok(), refused: rejected() } },
          leave: { on: "exit", args: () => ({}), outcomes: { done: ok(), refused: rejected() } },
          beep: { on: "call", args: passedByCaller<object>(), outcomes: { done: ok(), refused: rejected() } },
        },
      });
      const bulbWarm = defineFlow(bulb.warm, {
        handlers: {
          heat: {
            on: "transition",
            args: () => ({}),
            outcomes: {
              done: ok(),
              refused: rejected(),
              garbled: ok<BulbProps>(undefined, noForm).row((_s, { watts }) => ({ watts })),
            },
          },
        },
      });
      defineFlow(bulb.failed, {
        failure: (s, failure) => {
          failures.push(failure);
          return s;
        },
      });
      return { bulb, bulbOn, bulbWarm };
    }
    type Bulb = ReturnType<typeof defineBulb>;
    type BulbOn = Bulb["bulbOn"];
    /** The implementations a case gives, by handler; each one it leaves out answers done. */
    type BulbImplementations = {
      light?: Implementation<BulbOn["light"]>;
      adjust?: Implementation<BulbOn["adjust"]>;
      leave?: Implementation<BulbOn["leave"]>;
      beep?: Implementation<BulbOn["beep"]>;
      heat?: Implementation<Bulb["bulbWarm"]["heat"]>;
    };

    /**
     * A bulb of 60 W, off, with `implementations`. Returns the target, its log entries, what its failure row got, and
     * the refs of its handlers.
     */
    function applyBulb(implementations: BulbImplementations) {
      const failures: FailureData[] = [];
      const defined = defineBulb(failures);
      const { bulb, bulbOn, bulbWarm } = defined;
      const entries: StateFlowLogEntry[] = [];
      const target = { bulb: bulb.off({ watts: 60 }) };
      const { light, adjust, leave, beep, heat } = implementations;
      applyFlow(
        target,
        [bulb],
        (sm) => {
          sm.implement(bulbOn.light, light ?? ((_args, { answer }) => answer.done()));
          sm.implement(bulbOn.adjust, adjust ?? ((_args, { answer }) => answer.done()));
          sm.implement(bulbOn.leave, leave ?? ((_args, { answer }) => answer.done()));
          sm.implement(bulbOn.beep, beep ?? ((_args, { answer }) => answer.done()));
          sm.implement(bulbWarm.heat, heat ?? (async (_args, { answer }) => answer.done()));
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      return { target, entries, failures, ...defined };
    }

    // Each case: the moment, the refusing implementation, the send, whether the bulb is switched on first, and the
    // send's own result.
    it.each<[string, BulbImplementations, (target: object) => Result, boolean, string]>([
      [
        "an enter",
        { light: (_args, { answer }) => answer.refused() },
        (target) => dispatch(target, switchOn()),
        false,
        "Rejected: refused",
      ],
      [
        "an update",
        { adjust: (_args, { answer }) => answer.refused() },
        (target) => dispatch(target, dim()),
        true,
        "Rejected: refused",
      ],
      [
        "an exit",
        { leave: (_args, { answer }) => answer.refused() },
        (target) => dispatch(target, switchOff()),
        true,
        "Rejected: refused",
      ],
      [
        "a call",
        { beep: (_args, { answer }) => answer.refused() },
        (target) => dispatch(target, ping()),
        true,
        "Rejected: refused",
      ],
      [
        "a transition",
        { heat: async (_args, { answer }) => answer.refused() },
        (target) => dispatch(target, warm()),
        false,
        "InTransition",
      ],
    ])("%s handler's rejected outcome with no string form refuses its step with the outcome's name as its message: the send's result, its done() and the log line carry it", async (_moment, implementations, send, on, sent) => {
      const { target, entries } = applyBulb(implementations);
      if (on) {
        dispatch(target, switchOn());
      }

      const result = send(target);
      const done = await result.done();
      await tick();

      expect([String(result), String(done), done.message]).toEqual([sent, "Rejected: refused", "refused"]);
      const last = entries[entries.length - 1];
      expect(last.finalResult).toBe("Rejected: refused");
      expect(last.handlerResults.map(({ result }) => result)).toContain("Rejected: refused");
    });

    it("with a string form, a rejected outcome's message is its name, then the string form of its data: expect() throws with it, and the failed step's failure row gets it as its reason, beside the outcome, its data and the handler", () => {
      const { target, failures } = applyBulb({ light: (_args, { answer }) => answer.blown({ watts: 60 }) });

      const result = dispatch(target, switchOn());

      expect([String(result), result.message]).toEqual(["Rejected: blown: 60 W", "blown: 60 W"]);
      expect(() => result.expect(ResultKind.OK)).toThrow("Message: blown: 60 W");
      expect(failures).toEqual([
        {
          kind: "rejected",
          reason: "blown: 60 W",
          error: undefined,
          outcome: "blown",
          data: { watts: 60 },
          handler: "bulb.on.light",
        },
      ]);
    });

    it("an ok and an ignored outcome print their name as their handler's result in the step's log entry, and an ok outcome with data and a string form its name and that form", async () => {
      const done = applyBulb({ light: (_args, { answer }) => answer.done() });
      const skipped = applyBulb({ light: (_args, { answer }) => answer.skipped() });
      const litAt = applyBulb({ light: (_args, { answer }) => answer.litAt({ watts: 60 }) });

      for (const { target } of [done, skipped, litAt]) {
        dispatch(target, switchOn());
      }
      await tick();

      expect(
        [done, skipped, litAt].map(({ entries }) => entries[0].handlerResults.map(({ result }) => result)),
      ).toEqual([["OK: done"], ["Ignored: skipped"], ["OK: litAt: 60 W"]]);
    });

    it("an outcome's record has as its reason the string form of its data where its declaration gives one, and undefined otherwise", () => {
      const plain = applyBulb({ light: (_args, { answer }) => answer.done() });
      const withForm = applyBulb({ light: (_args, { answer }) => answer.litAt({ watts: 60 }) });

      const records = [plain, withForm].flatMap(({ target, bulbOn }) =>
        dispatch(target, switchOn()).outcomesOf(bulbOn.light),
      );

      expect(records).toEqual([
        { handler: "bulb.on.light", path: "bulb", kind: "ok", name: "done", reason: undefined, data: undefined },
        { handler: "bulb.on.light", path: "bulb", kind: "ok", name: "litAt", reason: "60 W", data: { watts: 60 } },
      ]);
    });

    it("a string form that throws gives no string form: the handler's answer goes on with its name alone as its message, at a step's handler and a transition handler, and the throw goes to console.error", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const entering = applyBulb({ light: (_args, { answer }) => answer.garbled({ watts: 1 }) });
        const warming = applyBulb({ heat: async (_args, { answer }) => answer.garbled({ watts: 1 }) });

        const entered = dispatch(entering.target, switchOn());
        const warmed = await dispatch(warming.target, warm()).done();
        await tick();

        expect([entered.kind, String(entering.target.bulb)]).toEqual([ResultKind.OK, "bulb.on(watts=1)"]);
        expect(entering.entries[0].handlerResults.map(({ result }) => result)).toContain("OK: garbled");
        expect(entered.outcomesOf(entering.bulbOn.light).map(({ reason }) => reason)).toEqual([undefined]);
        expect([warmed.kind, String(warming.target.bulb)]).toEqual([ResultKind.OK, "bulb.warm(watts=1)"]);
        expect(logged).toHaveBeenCalledTimes(2);
      } finally {
        logged.mockRestore();
      }
    });

    it("a string form that throws keeps the answer's boxes: the one its row folds into the state is not disposed", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const glow = new Glow();
        const { target, entries } = applyBulb({
          light: (_args, { answer }) => answer.flickered({ glow: DisposableBox.of(glow) }),
        });

        const entered = dispatch(target, switchOn());
        await tick();

        expect([entered.kind, target.bulb.glow?.deref(), glow.disposed]).toEqual([ResultKind.OK, glow, 0]);
        expect(entries[0].handlerResults.map(({ result }) => result)).toEqual(["OK: flickered"]);
        expect(logged).toHaveBeenCalledTimes(1);
      } finally {
        logged.mockRestore();
      }
    });
  });
});
