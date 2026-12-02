import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FailureData,
  type HandlerRef,
  type Items,
  ignored,
  lock,
  ok,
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
        addHandler: (handler: HandlerRef, implementation: never) => {
          registered.add(handler);
          sm.addHandler(handler, implementation);
        },
      } as StateManager);
      const { open, check, apply, close, announce, watch } = streamLive;
      const { note } = streamFailed;
      const defaults: Array<[HandlerRef, () => void]> = [
        [open, () => sm.addHandler(open, (_args, { answer }) => answer.none())],
        [check, () => sm.addHandler(check, (_args, { answer }) => answer.fine())],
        [apply, () => sm.addHandler(apply, (_args, { answer }) => answer.skipped())],
        [close, () => sm.addHandler(close, (_args, { answer }) => answer.closed())],
        [announce, () => sm.addHandler(announce, (_args, { answer }) => answer.announced())],
        [watch, () => sm.addHandler(watch, () => new Promise<never>(() => {}))],
        [note, () => sm.addHandler(note, (_args, { answer }) => answer.noted())],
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
        sm.addHandler(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
        sm.addHandler(streamLive.announce, (args, { answer }) => {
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
        sm.addHandler(streamLive.apply, ({ volume }, { answer }) => answer.applied({ volume: volume * 10 }));
      });
      dispatch(target, start());

      expect(dispatch(target, change({ volume: 3 })).kind).toBe(ResultKind.OK);

      expect(target.stream).toMatchObject({ volume: 3, applied: 30 });
    });

    it("an ok outcome without data and an ignored outcome change nothing, at entry, update and exit, and the step commits", async () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const { target, entries } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.addHandler(streamLive.open, (_args, { answer }) => answer.plain());
        sm.addHandler(streamLive.check, (_args, { answer }) => answer.fine());
        sm.addHandler(streamLive.apply, (_args, { answer }) => answer.skipped());
        sm.addHandler(streamLive.close, (_args, { answer }) => answer.left());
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
        ["stream.live.open", "OK(plain)"],
        ["stream.live.check", "OK(fine)"],
        // announce's default (see withTheRest).
        ["stream.live.announce", "OK(announced)"],
        ["stream.live.apply", "Ignored(skipped): same volume"],
        ["stream.live.close", "Ignored(left)"],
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
        sm.addHandler(open, (_args, { answer }) => answer.opened({ track: "mic" }));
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
          sm.addHandler(streamLive.open, (_args, { answer }) =>
            refuse === "open" ? answer.refused(refusal) : answer.plain(),
          );
          sm.addHandler(streamLive.apply, (_args, { answer }) =>
            refuse === "apply" ? answer.ended() : answer.skipped(),
          );
          sm.addHandler(streamLive.close, (_args, { answer }) =>
            refuse === "close" ? answer.stuck({ why: "busy" }) : answer.closed(),
          );
        }).target;

      const atEntry = refusing("open");
      const refused = dispatch(atEntry, start());
      const atUpdate = refusing("apply");
      dispatch(atUpdate, start());
      const atExit = refusing("close");
      dispatch(atExit, start());

      expect([refused.kind, refused.message]).toEqual([ResultKind.Rejected, "the browser refused"]);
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
          reason: "the browser refused",
          error: undefined,
          outcome: "refused",
          data: { code: 7 },
          handler: "stream.live.open",
        },
        {
          kind: "rejected",
          reason: "the track ended",
          error: undefined,
          outcome: "ended",
          handler: "stream.live.apply",
        },
        {
          kind: "rejected",
          reason: undefined,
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
        sm.addHandler(streamLive.open, () => {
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
        sm.addHandler(streamLive.open, (_args, { answer }) => answer.refused({ code: 1 }));
        sm.addHandler(streamLive.check, (_args, { answer }) => answer.blown());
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
      applyFlow(target, [lamp], (sm) => sm.addHandler(bulb, (_args, { answer }) => answer.blown()), {
        logHandlers: [() => {}],
      });

      const result = dispatch(target, start());

      expect([result.kind, result.message]).toEqual([ResultKind.Rejected, "the bulb blew"]);
      expect(variantOf(target.lamp)).toBe("lamp.broken");
    });
  });

  describe("a commit handler's outcome", () => {
    it("is logged by name and refuses nothing", async () => {
      const { stream, streamLive, streamFailed } = defineStream();
      const { target, entries } = applyStream({ stream, streamLive, streamFailed }, (sm) => {
        sm.addHandler(streamLive.announce, (_args, { answer }) => answer.quiet());
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);

      await tick();
      // open's and check's defaults (see withTheRest), then the case's own.
      expect(entries[0].handlerResults).toEqual([
        { type: "enter", handlerName: "stream.live.open", stateName: "stream", result: "Ignored(none)" },
        { type: "enter", handlerName: "stream.live.check", stateName: "stream", result: "OK(fine)" },
        {
          type: "commit",
          handlerName: "stream.live.announce",
          stateName: "stream",
          result: "Ignored(quiet): nobody listens",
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
          sm.addHandler(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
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
          sm.addHandler(streamLive.open, (_args, { answer }) =>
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
          sm.addHandler(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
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
          sm.addHandler(streamLive.open, (_args, tools) => {
            if (answer === "throw") {
              throw thrown;
            }
            return tools.answer.refused({ code: 2 });
          });
          sm.addHandler(streamLive.check, (_args, tools) => tools.answer.fine());
          sm.addHandler(streamFailed.note, (_args, tools) => tools.answer.noted());
        }).target;

      const refused = dispatch(answering("refuse"), start());
      const failed = dispatch(answering("throw"), start());

      expect(refused.outcomes).toEqual([
        {
          handler: "stream.live.open",
          path: "stream",
          kind: "rejected",
          name: "refused",
          reason: "the browser refused",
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
        sm.addHandler(workingRunning.mark, (_args, { answer }) => answer.marked());
        sm.addHandler(workingDone.finish, (_args, { answer }) => answer.finished());
        sm.addHandler(workingDone.work, async (_args, { answer }) => answer.worked());
      });
      const endedTarget = { job: { n: 0 } };
      applyFlow(endedTarget, [plain], (sm) => {
        sm.addHandler(plainRunning.mark, (_args, { answer }) => answer.marked());
        sm.addHandler(plainDone.finish, (_args, { answer }) => answer.finished());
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
        sm.addHandler(streamLive.open, (_args, { answer }) => answer.opened({ track: "mic" }));
        sm.addHandler(streamLive.watch, async (_args, { answer }) => answer.watched());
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
          sm.addHandler(streamLive.open, (_args, { answer }) =>
            answer.plain().onCommit(
              () => ran.push("first"),
              () => ran.push("second"),
            ),
          );
          sm.addHandler(streamLive.check, (_args, { answer }) => (blow ? answer.blown() : answer.fine()));
          sm.addHandler(streamLive.announce, (_args, { answer }) => {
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
});
