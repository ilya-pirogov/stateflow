import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  addFlowTap,
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  type FlowConfig,
  type HandlerRef,
  type Implementation,
  type InstanceOf,
  ignored,
  lock,
  type OutcomeData,
  ok,
  type ReducerReturn,
  type Result,
  ResultKind,
  rejected,
  replaceHandlers,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  settled,
  stateVar,
  TransitionAborted,
  threw,
  timedOut,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * A background handler does not hold the lock: a variant's defineFlow declares it `on: "background"`, and it starts once
 * a step that enters the variant at a node has committed. The node stays in the variant and takes signals while the
 * handler runs; leaving the variant aborts it, and a late answer is dropped. The answer comes back as a step of its own,
 * which the row on the outcome's declaration decides, and the done() of the send that started the handler waits for it.
 * Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("a background handler, which does not hold the lock", () => {
  const open = defineSignal("open");
  const close = defineSignal("close");
  const relabel = defineSignal<{ label: string }>("relabel");
  const constrain = defineSignal<{ constraints: string }>("constrain");
  const warm = defineSignal("warm");

  /** A resource the engine owns once it is boxed: it counts its disposals. */
  class Track {
    disposed = 0;
    [Symbol.dispose](): void {
      this.disposed += 1;
    }
  }

  type Props = { constraints: string; label: string; track: DisposableBox<Track> | null; error: string | null };
  const blank: Props = { constraints: "default", label: "", track: null, error: null };

  /**
   * A microphone: open enters live, whose background handler opens a track with the mic's constraints. gotTrack moves
   * it to streaming with the track, refused to failed, and the row of nothingAsked refuses; alreadyOpen has no row.
   * relabel and constrain give live another instance, which changes the handler's arguments only for constrain.
   */
  function defineMic() {
    const mic = defineState<Props>()
      .name("mic")
      .signals({ open, close, relabel, constrain })
      .variant("off", { initial: true })
      .variant("live")
      .variant("streaming")
      .variant("failed")
      .build();
    defineFlow(mic.off, { signals: { open: (m) => mic.live(m) } });
    const micLive = defineFlow(mic.live, {
      signals: {
        close: (m) => mic.off(m),
        relabel: (m, { label }) => ({ ...m, label }),
        constrain: (m, { constraints }) => ({ ...m, constraints }),
      },
      handlers: {
        openTrack: {
          on: "background",
          args: (m) => ({ constraints: m.constraints }),
          outcomes: {
            // The data's string form: a box's own prints a number that counts the boxes made before.
            gotTrack: ok<{ track: DisposableBox<Track> }>(() => "a track").row((m, { track }) =>
              mic.streaming({ ...m, track }),
            ),
            nothingAsked: ignored().row(() => StateResult.rejected("nothing to open")),
            alreadyOpen: ignored(),
            refused: rejected<{ name: string }>().row((m, { name }) => mic.failed({ ...m, error: name })),
          },
        },
      },
    });
    defineFlow(mic.streaming, { signals: { close: (m) => mic.off({ ...m, track: null }) } });
    defineFlow(mic.failed, {});
    return { mic, openTrack: micLive.openTrack };
  }
  type Mic = ReturnType<typeof defineMic>;
  type OpenTrack = Mic["openTrack"];

  /** A lamp whose warm is a declared transition, its work the one transition handler the test settles, heat. */
  function defineLamp<N extends "lamp" | "heater">(name: N) {
    const lamp = defineState<{ n: number }>()
      .name(name)
      .signals({ warm })
      .variant("off", { initial: true })
      .variant("warming", { transitional: true })
      .variant("on", { async: true })
      .build();
    defineFlow(lamp.off, {
      signals: {
        warm: (l) => StateResult.transition(lamp.on(l), lamp.warming(l), lamp.off(l), { timeoutMs: 60_000 }),
      },
    });
    defineFlow(lamp.warming, {});
    const lampOn = defineFlow(lamp.on, {
      handlers: { heat: { on: "transition", args: () => ({}), outcomes: { warmed: ok() } } },
    });
    return { lamp, heat: lampOn.heat };
  }

  /**
   * `transitions` lamps, none, a lamp, or a lamp and a heater, on each of which warm declares a transition: put them in a flow
   * whose target has `lamp` and `heater` props, and `register` them in its setup. `warmUps` settle the transitions'
   * work, one call per transition, in the order they started.
   */
  function warmingLamps(transitions: 0 | 1 | 2) {
    const lamp = defineLamp("lamp");
    const heater = defineLamp("heater");
    const lamps = [lamp.lamp, heater.lamp].slice(0, transitions);
    const warmUps: Array<() => void> = [];
    /** A work that answers `answer` once the test calls its warmUp. */
    const warmUp = <O>(answer: () => O) => new Promise<O>((resolve) => warmUps.push(() => resolve(answer())));
    // The heater's handler is set also when its state is left out of the flow: an implementation runs only where its
    // variant is held.
    const register = (sm: StateManager) => {
      sm.implement(lamp.heat, (_args, { answer }) => warmUp(answer.warmed));
      sm.implement(heater.heat, (_args, { answer }) => warmUp(answer.warmed));
    };
    return { lamps, warmUps, register };
  }

  /** A target of `mic`, whose openTrack is `implementation`, and of `transitions` lamps (see warmingLamps). */
  function applyWarming({ mic, openTrack }: Mic, implementation: Implementation<OpenTrack>, transitions: 1 | 2) {
    const { lamps, warmUps, register } = warmingLamps(transitions);
    const entries: StateFlowLogEntry[] = [];
    const target = { mic: blank, lamp: { n: 0 }, heater: { n: 0 } };
    applyFlow(
      target,
      [mic, ...lamps],
      (sm) => {
        sm.implement(openTrack, implementation);
        register(sm);
      },
      { logHandlers: [(entry) => entries.push(entry)] },
    );
    return { target, entries, warmUps };
  }

  /** An implementation of the background handler `R` that answers when the test says: each call is kept with what it
   * got. */
  function controlled<R extends HandlerRef>() {
    const calls: Array<{
      args: Parameters<Implementation<R>>[0];
      tools: Parameters<Implementation<R>>[1];
      resolve: (outcome: Awaited<ReturnType<Implementation<R>>>) => void;
      fail: (error: unknown) => void;
    }> = [];
    // Typed by its parts: while R is a type parameter, Implementation<R> does not know the moment and takes no function.
    const implementation = (args: Parameters<Implementation<R>>[0], tools: Parameters<Implementation<R>>[1]) =>
      new Promise<Awaited<ReturnType<Implementation<R>>>>((resolve, fail) => {
        calls.push({ args, tools, resolve, fail });
      });
    return { calls, implementation };
  }

  /** A target of `mic` (and `lamp`, given) whose openTrack is `implementation`, and the entries it logs. */
  function applyMic({ mic, openTrack }: Mic, implementation: Implementation<OpenTrack>, config: FlowConfig = {}) {
    const entries: StateFlowLogEntry[] = [];
    const target = { mic: blank };
    applyFlow(target, [mic], (sm) => sm.implement(openTrack, implementation), {
      logHandlers: [(entry) => entries.push(entry)],
      ...config,
    });
    return { target, entries };
  }

  // Log entries and a background handler's answer arrive on later microtasks; a timer turn is after all of them.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const variantOf = (instance: Props): string => String(stateVar(instance));
  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;

  describe("start", () => {
    it("a background handler starts once the step that entered its variant committed, with its builder's arguments and a signal that has not aborted", () => {
      const { mic, openTrack } = defineMic();
      const seen: string[] = [];
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic({ mic, openTrack }, (args, tools) => {
        seen.push(variantOf(target.mic));
        return implementation(args, tools);
      });

      expect(dispatch(target, open()).kind).toBe(ResultKind.OK);

      expect(seen).toEqual(["mic.live"]);
      expect(calls.map((call) => call.args)).toEqual([{ constraints: "default" }]);
      expect(calls[0].tools.signal).toBeInstanceOf(AbortSignal);
      expect(calls[0].tools.signal.aborted).toBe(false);
    });

    it("no background handler starts for a step another enter handler refuses, which commits nothing", () => {
      // A microphone whose live also declares the enter handler check, which refuses.
      const mic = defineState<Props>()
        .name("mic")
        .signals({ open })
        .variant("off", { initial: true })
        .variant("live")
        .build();
      defineFlow(mic.off, { signals: { open: (m) => mic.live(m) } });
      const micLive = defineFlow(mic.live, {
        handlers: {
          openTrack: {
            on: "background",
            args: (m) => ({ constraints: m.constraints }),
            outcomes: { gotTrack: ok() },
          },
          check: { on: "enter", args: () => ({}), outcomes: { noDevice: rejected() } },
        },
      });
      const { calls, implementation } = controlled<typeof micLive.openTrack>();
      const target = { mic: blank };
      applyFlow(target, [mic], (sm) => {
        sm.implement(micLive.openTrack, implementation);
        sm.implement(micLive.check, (_args, { answer }) => answer.noDevice());
      });

      expect(dispatch(target, open()).kind).toBe(ResultKind.Rejected);
      expect(variantOf(target.mic)).toBe("mic.off");
      expect(calls).toEqual([]);
    });

    it("no background handler starts for an initial instance or a start instance, which no step entered, nor for a later instance of the same variant", () => {
      const initial = defineState<Props>().name("mic").signals({ relabel }).variant("live", { initial: true }).build();
      const initialLive = defineFlow(initial.live, {
        signals: { relabel: (m, { label }) => ({ ...m, label }) },
        handlers: {
          openTrack: {
            on: "background",
            args: (m) => ({ constraints: m.constraints }),
            outcomes: { gotTrack: ok() },
          },
        },
      });
      const fromInitial = controlled<typeof initialLive.openTrack>();
      const first = { mic: blank };
      applyFlow(first, [initial], (sm) => sm.implement(initialLive.openTrack, fromInitial.implementation));
      dispatch(first, relabel({ label: "later" }));

      const { mic, openTrack } = defineMic();
      const fromStart = controlled<OpenTrack>();
      const { target } = applyMic({ mic, openTrack }, fromStart.implementation, { start: { mic: mic.live(blank) } });
      dispatch(target, relabel({ label: "later" }));

      expect(fromInitial.calls).toEqual([]);
      expect(fromStart.calls).toEqual([]);
    });
  });

  describe("the answer's step", () => {
    it("done() awaited inside the lock that started the background handler resolves once the answer's own step committed, and the variant's row of the outcome moves the node", async () => {
      const { mic, openTrack } = defineMic();
      const box = DisposableBox.of(new Track());
      const { target, entries } = applyMic({ mic, openTrack }, async (_args, { answer }) =>
        answer.gotTrack({ track: box }),
      );
      await using send = await lock(target);

      const opened = send(open());
      const done = await opened.done();

      expect(opened.kind).toBe(ResultKind.OK);
      expect(done.kind).toBe(ResultKind.OK);
      expect(variantOf(target.mic)).toBe("mic.streaming");
      expect(target.mic.track).toBe(box);
      expect(done.outcomesOf(openTrack)).toEqual([
        {
          handler: "mic.live.openTrack",
          path: "mic",
          kind: "ok",
          name: "gotTrack",
          reason: "a track",
          data: { track: box },
        },
      ]);
      await tick();
      // The answer's step is an entry of its own, named by the handler and the outcome.
      expect(entries.map((entry) => entry.signal)).toEqual([String(open()), "mic.live.openTrack:gotTrack{a track}"]);
    });

    it("done()'s kind merges the kind of the answer's step: a row that refuses makes it Rejected, and the outcome's record has no reason without a string form", async () => {
      const { mic, openTrack } = defineMic();
      const { target } = applyMic({ mic, openTrack }, async (_args, { answer }) => answer.nothingAsked());
      await using send = await lock(target);

      const done = await send(open()).done();

      expect(done.kind).toBe(ResultKind.Rejected);
      expect(done.message).toBe("nothing to open");
      expect(variantOf(target.mic)).toBe("mic.live");
      expect(done.outcomesOf(openTrack)).toEqual([
        {
          handler: "mic.live.openTrack",
          path: "mic",
          kind: "ignored",
          name: "nothingAsked",
          reason: undefined,
          data: undefined,
        },
      ]);
    });

    it("an outcome the variant has no row for changes nothing, and its step is Ignored", async () => {
      const { mic, openTrack } = defineMic();
      const { target, entries } = applyMic({ mic, openTrack }, async (_args, { answer }) => answer.alreadyOpen());

      const done = await dispatch(target, open()).done();
      await tick();

      expect(done.kind).toBe(ResultKind.OK);
      expect(variantOf(target.mic)).toBe("mic.live");
      expect(entries[1].finalResultData).toMatchObject({ kind: "Ignored", code: "SF064" });
    });

    it("a box of the answer that its step does not keep is disposed: a row that refuses, or one that commits a state without it", async () => {
      const answered = async (row: (m: Props) => ReducerReturn<Props>) => {
        const mic = defineState<Props>()
          .name("mic")
          .signals({ open })
          .variant("off", { initial: true })
          .variant("live")
          .build();
        defineFlow(mic.off, { signals: { open: (m) => mic.live(m) } });
        const micLive = defineFlow(mic.live, {
          handlers: {
            openTrack: {
              on: "background",
              args: () => ({}),
              outcomes: { gotTrack: ok<{ track: DisposableBox<Track> }>().row(row) },
            },
          },
        });
        const track = new Track();
        const target = { mic: blank };
        applyFlow(target, [mic], (sm) =>
          sm.implement(micLive.openTrack, async (_args, { answer }) =>
            answer.gotTrack({ track: DisposableBox.of(track) }),
          ),
        );
        const done = await dispatch(target, open()).done();
        return { kind: done.kind, variant: variantOf(target.mic), disposed: track.disposed };
      };

      expect(await answered(() => StateResult.rejected("not now"))).toEqual({
        kind: ResultKind.Rejected,
        variant: "mic.live",
        disposed: 1,
      });
      expect(await answered((m) => ({ ...m, label: "answered" }))).toEqual({
        kind: ResultKind.OK,
        variant: "mic.live",
        disposed: 1,
      });
    });
  });

  describe("the answer's log line", () => {
    it("an answer's line carries its data after its name, in the default form or the one its outcome declares, as a signal's line carries its payload", async () => {
      const { mic, openTrack } = defineMic();
      const { target, entries } = applyMic({ mic, openTrack }, async (_args, { answer }) =>
        answer.refused({ name: "NotAllowed" }),
      );

      await dispatch(target, open()).done();
      await tick();

      expect(entries[1].signal).toBe("mic.live.openTrack:refused{name=NotAllowed}");

      const withForm = applyMic({ mic, openTrack }, async (_args, { answer }) =>
        answer.gotTrack({ track: DisposableBox.of(new Track()) }),
      );
      await dispatch(withForm.target, open()).done();
      await tick();
      expect(withForm.entries[1].signal).toBe("mic.live.openTrack:gotTrack{a track}");
    });

    it("an answer whose outcome carries no data keeps the bare name as its line", async () => {
      const { mic, openTrack } = defineMic();
      const { target, entries } = applyMic({ mic, openTrack }, async (_args, { answer }) => answer.nothingAsked());

      await dispatch(target, open()).done();
      await tick();

      expect(entries[1].signal).toBe("mic.live.openTrack:nothingAsked");
    });

    it("an outcome's string form that throws gives no string form: the answer's step runs by its row, its line prints the data's default form, the box the state took is kept, the throw goes to console.error, and the answered background run is over: a later change of its arguments starts no handler", async () => {
      const mic = defineState<Props>()
        .name("mic")
        .signals({ open, constrain })
        .variant("off", { initial: true })
        .variant("live")
        .build();
      defineFlow(mic.off, { signals: { open: (m) => mic.live(m) } });
      const micLive = defineFlow(mic.live, {
        signals: { constrain: (m, { constraints }) => ({ ...m, constraints }) },
        handlers: {
          openTrack: {
            on: "background",
            args: (m) => ({ constraints: m.constraints }),
            outcomes: {
              gotLabel: ok<{ label: string; track: DisposableBox<Track> }>(() => {
                throw new Error("no form");
              }).row((m, { label, track }) => ({ ...m, label, track })),
            },
          },
        },
      });
      let calls = 0;
      const track = new Track();
      const target = { mic: blank };
      const entries: StateFlowLogEntry[] = [];
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        applyFlow(
          target,
          [mic],
          (sm) =>
            sm.implement(micLive.openTrack, async (_args, { answer }) => {
              calls += 1;
              return answer.gotLabel({ label: "headset", track: DisposableBox.of(track) });
            }),
          { logHandlers: [(entry) => entries.push(entry)] },
        );

        const done = await dispatch(target, open()).done();
        await tick();
        expect(done.kind).toBe(ResultKind.OK);
        expect(done.outcomesOf(micLive.openTrack).map(({ kind, reason }) => [kind, reason])).toEqual([
          ["ok", undefined],
        ]);
        expect(entries[1].signal).toBe(`mic.live.openTrack:gotLabel{label=headset track=${String(target.mic.track)}}`);
        expect([target.mic.label, target.mic.track?.deref(), track.disposed]).toEqual(["headset", track, 0]);
        expect(logged).toHaveBeenCalledTimes(1);

        await dispatch(target, constrain({ constraints: "other" })).done();
        expect(calls).toBe(1);
      } finally {
        logged.mockRestore();
      }
    });

    it("the answer keeps its name: the message a tap is told is named by the handler and the outcome alone", async () => {
      const { mic, openTrack } = defineMic();
      const box = DisposableBox.of(new Track());
      const { target } = applyMic({ mic, openTrack }, async (_args, { answer }) => answer.gotTrack({ track: box }));
      const told: string[] = [];
      const removeTap = addFlowTap({
        dispatched(_target, signal) {
          told.push(signal[Symbol.toStringTag]);
        },
        handled() {},
        ended() {},
      });

      await dispatch(target, open()).done();
      removeTap();

      expect(told).toEqual(["open", "mic.live.openTrack:gotTrack"]);
    });
  });

  describe("the lock", () => {
    it("the lock is free while the background handler runs: another lock's signal is taken by the variant", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic({ mic, openTrack }, implementation);
      {
        await using send = await lock(target);
        send(open());
      }

      await using other = await lock(target);
      expect(other(relabel({ label: "taken" })).kind).toBe(ResultKind.OK);

      expect(variantOf(target.mic)).toBe("mic.live");
      expect(target.mic.label).toBe("taken");
      expect(calls).toHaveLength(1);
      expect(calls[0].tools.signal.aborted).toBe(false);
    });

    it("an answer while the lock that started the background handler holds pending transitions, one or two, commits after the last one's end and before the lock's release", async () => {
      for (const count of [1, 2] as const) {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target, entries, warmUps } = applyWarming({ mic, openTrack }, implementation, count);
        const send = await lock(target);
        const opened = send(open());
        const warming = send(warm());

        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
        await tick();
        for (const warmUp of warmUps) {
          expect(variantOf(target.mic), String(count)).toBe("mic.live");
          warmUp();
          await tick();
        }
        await warming.done();
        expect(variantOf(target.mic), String(count)).toBe("mic.streaming");
        expect((await opened.done()).kind, String(count)).toBe(ResultKind.OK);
        await send[Symbol.asyncDispose]();
        await tick();

        expect(
          entries.map((entry) => [entry.signal, entry.transition]),
          String(count),
        ).toEqual([
          [String(open()), undefined],
          [String(warm()), "temp"],
          ...warmUps.map(() => [String(warm()), "final"]),
          ["mic.live.openTrack:gotTrack{a track}", undefined],
        ]);
      }
    });

    it("an answer while no lock is held and nothing is pending commits at once, after a bare dispatch and after the starting lock's release alike", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic({ mic, openTrack }, implementation);

      dispatch(target, open());
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();
      expect(variantOf(target.mic)).toBe("mic.streaming");

      dispatch(target, close());
      {
        await using send = await lock(target);
        send(open());
      }
      calls[1].resolve(calls[1].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();
      expect(variantOf(target.mic)).toBe("mic.streaming");
    });

    it("an answer while another holder holds the lock and a caller is queued commits after both, and before a caller who asked after the answer", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic({ mic, openTrack }, implementation);
      {
        await using send = await lock(target);
        send(open());
      }
      const holder = await lock(target);
      const queued = lock(target);

      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();
      const later = lock(target);
      holder(relabel({ label: "holder" }));
      await holder[Symbol.asyncDispose]();
      const second = await queued;
      expect(variantOf(target.mic)).toBe("mic.live");
      second(relabel({ label: "queued" }));
      await second[Symbol.asyncDispose]();
      const last = await later;

      expect(variantOf(target.mic)).toBe("mic.streaming");
      expect(target.mic.label).toBe("queued");
      await last[Symbol.asyncDispose]();
      await tick();
      expect(entries.map((entry) => entry.signal)).toEqual([
        String(open()),
        String(relabel({ label: "holder" })),
        String(relabel({ label: "queued" })),
        "mic.live.openTrack:gotTrack{a track}",
      ]);
    });

    it("an answer while no lock is held and transitions a bare dispatch declared, one or two, are pending commits as the last one's end drains its queue", async () => {
      for (const count of [1, 2] as const) {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target, warmUps } = applyWarming({ mic, openTrack }, implementation, count);
        dispatch(target, open());
        const warming = dispatch(target, warm());

        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
        await tick();
        for (const warmUp of warmUps) {
          expect(variantOf(target.mic), String(count)).toBe("mic.live");
          warmUp();
          await tick();
        }
        await warming.done();
        expect(variantOf(target.mic), String(count)).toBe("mic.streaming");
      }
    });

    it("an answer while a lock is being taken, its caller waiting for a pending transition, folds after that lock's release, not before it or under it", async () => {
      for (const count of [1, 2] as const) {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target, entries, warmUps } = applyWarming({ mic, openTrack }, implementation, count);
        dispatch(target, open());
        dispatch(target, warm());
        const taking = lock(target);

        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
        await tick();
        for (const warmUp of warmUps) {
          warmUp();
        }
        const send = await taking;
        expect(variantOf(target.mic), String(count)).toBe("mic.live");
        send(relabel({ label: "taken" }));
        await send[Symbol.asyncDispose]();
        await settled(target);
        await tick();

        expect(variantOf(target.mic), String(count)).toBe("mic.streaming");
        expect(
          entries.map((entry) => entry.signal),
          String(count),
        ).toEqual([
          String(open()),
          String(warm()),
          ...warmUps.map(() => String(warm())),
          String(relabel({ label: "taken" })),
          "mic.live.openTrack:gotTrack{a track}",
        ]);
      }
    });

    it("done() of a background handler's send awaited under a later lock of the same target does not resolve while that lock is held: the answer folds only after its release", async () => {
      vi.useFakeTimers();
      try {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target } = applyMic({ mic, openTrack }, implementation);
        let opened: Result | null = null;
        {
          await using send = await lock(target);
          opened = send(open());
        }
        const later = await lock(target);
        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
        const resolved = vi.fn();
        void opened.done().then(resolved);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(resolved).not.toHaveBeenCalled();
        expect(variantOf(target.mic)).toBe("mic.live");

        await later[Symbol.asyncDispose]();
        await vi.advanceTimersByTimeAsync(0);
        expect(resolved).toHaveBeenCalledTimes(1);
        expect(variantOf(target.mic)).toBe("mic.streaming");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("the lock of a queued send", () => {
    it("a background handler started by a send queued behind its lock's pending transitions, one or two, folds under that lock: done() awaited inside it resolves", async () => {
      for (const count of [1, 2] as const) {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target, warmUps } = applyWarming({ mic, openTrack }, implementation, count);
        await using send = await lock(target);
        send(warm());
        const opened = send(open());

        for (const warmUp of warmUps) {
          warmUp();
          await tick();
        }
        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
        const done = await opened.done();

        expect(variantOf(target.mic), String(count)).toBe("mic.streaming");
        expect(done.outcomesOf(openTrack), String(count)).toMatchObject([{ kind: "ok", name: "gotTrack" }]);
      }
    });
  });

  describe("the end of a background handler's run", () => {
    it("leaving the variant aborts the background handler as dropped (SF096); its late answer makes no step, its box is disposed once, and done() records it dropped", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic({ mic, openTrack }, implementation);
      const opened = dispatch(target, open());

      dispatch(target, close());
      const reason = calls[0].tools.signal.reason;
      const done = await opened.done();
      const track = new Track();
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(track) }));
      await tick();
      await tick();

      expect(reason).toBeInstanceOf(TransitionAborted);
      expect(reason).toMatchObject({
        kind: "dropped",
        code: "SF096",
        message: `mic left mic.live; its background handler mic.live.openTrack is dropped${suffix("SF096")}`,
      });
      expect(done.outcomesOf(openTrack)).toEqual([
        {
          handler: "mic.live.openTrack",
          path: "mic",
          kind: "dropped",
          name: "dropped",
          reason: reason.message,
          data: undefined,
        },
      ]);
      expect(variantOf(target.mic)).toBe("mic.off");
      expect(track.disposed).toBe(1);
      expect(entries.map((entry) => entry.signal)).toEqual([String(open()), String(close())]);
    });

    it("removing the node from its parent's Items aborts its background handler as dropped likewise", async () => {
      const { mic, openTrack } = defineMic();
      const add = defineSignal<{ key: string }>("add");
      const remove = defineSignal<{ key: string }>("remove");
      const room = defineState<{ mics: ReturnType<typeof mic.items> }>()
        .name("room")
        .holds({ mics: mic })
        .signals({ add, remove })
        .variant("open", { initial: true })
        .build();
      defineFlow(room.open, {
        signals: {
          add: (r, { key }) => ({ ...r, mics: r.mics.with(key, mic.live(blank)) }),
          remove: (r, { key }) => ({ ...r, mics: r.mics.without(key) }),
        },
      });
      const { calls, implementation } = controlled<OpenTrack>();
      const target = { room: { mics: mic.items() } };
      applyFlow(target, [room], (sm) => sm.implement(openTrack, implementation));
      const added = dispatch(target, add({ key: "a" }));

      dispatch(target, remove({ key: "a" }));
      const done = await added.done();

      expect(calls[0].tools.signal.reason).toMatchObject({
        kind: "dropped",
        message: `room.mics[a] left mic.live; its background handler mic.live.openTrack is dropped${suffix("SF096")}`,
      });
      expect(done.outcomesOf(openTrack)).toMatchObject([{ path: "room.mics[a]", kind: "dropped" }]);
    });

    it("an answer whose background handler's run ended while it waited for the lock is dropped at its turn (SF095), and its box is disposed", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic({ mic, openTrack }, implementation);
      const opened = dispatch(target, open());
      const holder = await lock(target);
      const track = new Track();

      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(track) }));
      await tick();
      holder(close());
      expect(track.disposed).toBe(0);
      await holder[Symbol.asyncDispose]();
      await settled(target);
      await tick();

      expect((await opened.done()).outcomesOf(openTrack)).toMatchObject([{ kind: "dropped" }]);
      expect(variantOf(target.mic)).toBe("mic.off");
      expect(track.disposed).toBe(1);
      expect(entries.at(-1)).toMatchObject({
        signal: "mic.live.openTrack:gotTrack{a track}",
        finalResult:
          "Ignored: mic.live.openTrack:gotTrack came after its background handler's run ended; the answer is dropped",
        finalResultData: { kind: "Ignored", code: "SF095" },
      });
    });

    it("another instance of the same variant keeps the background handler running, and its answer folds into the node as it is then", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic({ mic, openTrack }, implementation);
      const opened = dispatch(target, open());

      dispatch(target, relabel({ label: "renamed" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].tools.signal.aborted).toBe(false);
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await opened.done();

      expect(variantOf(target.mic)).toBe("mic.streaming");
      expect(target.mic.label).toBe("renamed");
    });

    it("a throw or a rejection of the implementation folds nothing, the node stays, and done() records it as an error", async () => {
      const { mic, openTrack } = defineMic();
      const thrown = new Error("no device");
      const { target, entries } = applyMic({ mic, openTrack }, () => {
        throw thrown;
      });
      const fromThrow = await dispatch(target, open()).done();

      const rejection = new Error("denied");
      const { calls, implementation } = controlled<OpenTrack>();
      const other = applyMic({ mic, openTrack }, implementation);
      const opened = dispatch(other.target, open());
      calls[0].fail(rejection);
      const fromRejection = await opened.done();
      await tick();

      expect(fromThrow.kind).toBe(ResultKind.OK);
      expect(fromThrow.outcomesOf(openTrack)).toEqual([
        { handler: "mic.live.openTrack", path: "mic", kind: "error", name: "error", reason: undefined, data: thrown },
      ]);
      expect(fromRejection.outcomesOf(openTrack)).toMatchObject([{ kind: "error", data: rejection }]);
      expect([variantOf(target.mic), variantOf(other.target.mic)]).toEqual(["mic.live", "mic.live"]);
      expect(entries).toHaveLength(1);
    });

    it("a stand-in's answer that no answer factory made is an Error (SF053), as a throw is: it folds nothing, the node stays, and done() records it as an error", async () => {
      const { mic, openTrack } = defineMic();
      const { target, entries } = applyMic({ mic, openTrack }, (_args, { answer }) => answer.alreadyOpen());
      // The stand-in runs in place of that implementation. It is untyped, so nothing refuses its answer before the
      // engine does: an object shaped as the outcome gotTrack that no answer factory made.
      using _standIns = replaceHandlers(target, () => async () => ({ kind: "ok", name: "gotTrack" }));

      const done = await dispatch(target, open()).done();
      await tick();

      expect(done.kind).toBe(ResultKind.OK);
      expect(done.outcomesOf(openTrack)).toMatchObject([
        {
          kind: "error",
          data: {
            code: "SF053",
            message: `Handler 'mic.live.openTrack' did not answer with one of its outcomes${suffix("SF053")}`,
          },
        },
      ]);
      expect(variantOf(target.mic)).toBe("mic.live");
      expect(entries).toHaveLength(1);
    });

    it("disposeFlow aborts the background handler as disposed (SF046), done() records it dropped, and the late answer's box is disposed", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic({ mic, openTrack }, implementation);
      const opened = dispatch(target, open());

      disposeFlow(target);
      const done = await opened.done();
      const track = new Track();
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(track) }));
      await tick();

      expect(calls[0].tools.signal.reason).toMatchObject({ kind: "disposed", code: "SF046" });
      expect(done.outcomesOf(openTrack)).toMatchObject([
        { kind: "dropped", reason: `flow disposed${suffix("SF046")}` },
      ]);
      expect(track.disposed).toBe(1);
    });
  });

  describe("a restart", () => {
    it("a step that gives the node another instance from which the background handler's arguments differ aborts the running handler as dropped (SF101) and starts it again with the new arguments; the earlier run's late answer is dropped with its box", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic({ mic, openTrack }, implementation);
      const opened = dispatch(target, open());

      const constrained = dispatch(target, constrain({ constraints: "hd" }));
      const reason = calls[0].tools.signal.reason;
      const early = new Track();
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(early) }));
      await tick();
      expect(variantOf(target.mic)).toBe("mic.live");
      const late = DisposableBox.of(new Track());
      calls[1].resolve(calls[1].tools.answer.gotTrack({ track: late }));
      const done = await constrained.done();
      await tick();

      expect(calls.map((call) => call.args)).toEqual([{ constraints: "default" }, { constraints: "hd" }]);
      expect(reason).toMatchObject({
        kind: "dropped",
        code: "SF101",
        message: `the arguments of mic's background handler mic.live.openTrack changed; the handler starts again${suffix("SF101")}`,
      });
      expect(calls[1].tools.signal.aborted).toBe(false);
      expect(early.disposed).toBe(1);
      expect(target.mic.track).toBe(late);
      expect((await opened.done()).outcomesOf(openTrack)).toMatchObject([{ kind: "dropped" }]);
      expect(done.outcomesOf(openTrack)).toMatchObject([{ kind: "ok", name: "gotTrack" }]);
      expect(entries.map((entry) => entry.signal)).toEqual([
        String(open()),
        String(constrain({ constraints: "hd" })),
        "mic.live.openTrack:gotTrack{a track}",
      ]);
    });

    it("a step whose new instance gives the same arguments keeps the background handler running, whoever made the instance: a parent's row too", async () => {
      const { mic, openTrack } = defineMic();
      const rename = defineSignal<{ key: string; label: string }>("rename");
      const room = defineState<{ mics: ReturnType<typeof mic.items> }>()
        .name("room")
        .holds({ mics: mic })
        .signals({ rename })
        .variant("open", { initial: true })
        .build();
      defineFlow(room.open, {
        signals: {
          rename: (r, { key, label }) => {
            const named = r.mics.get(key);
            return named === undefined ? r : { ...r, mics: r.mics.with(key, mic.live({ ...named, label })) };
          },
        },
      });
      const { calls, implementation } = controlled<OpenTrack>();
      const target = { room: { mics: mic.items().with("a", mic.off(blank)) } };
      applyFlow(target, [room], (sm) => sm.implement(openTrack, implementation));
      dispatch(target, open());

      dispatch(target, rename({ key: "a", label: "renamed" }));

      expect(calls).toHaveLength(1);
      expect(calls[0].tools.signal.aborted).toBe(false);
      expect(target.room.mics.get("a")?.label).toBe("renamed");
    });

    it("a nested state its builder reads restarts a running background handler only when it changes the arguments", () => {
      const tune = defineSignal<{ hz: number }>("tune");
      const dial = defineState<{ hz: number }>().name("dial").signals({ tune }).variant("x", { initial: true }).build();
      defineFlow(dial.x, { signals: { tune: (_d, { hz }) => ({ hz }) } });
      const radio = defineState<{ dial: InstanceOf<typeof dial> }>()
        .name("radio")
        .holds({ dial })
        .signals({ open })
        .variant("off", { initial: true })
        .variant("on")
        .build();
      defineFlow(radio.off, { signals: { open: (r) => radio.on(r) } });
      const radioOn = defineFlow(radio.on, {
        handlers: { play: { on: "background", args: (r) => ({ hz: r.dial.hz }), outcomes: { played: ok() } } },
      });
      const { calls, implementation } = controlled<typeof radioOn.play>();
      const target = { radio: { dial: dial.x({ hz: 0 }) } };
      applyFlow(target, [radio], (sm) => sm.implement(radioOn.play, implementation));
      dispatch(target, open());

      // The dial's own row tunes it; the engine rebuilds the radio around the new dial.
      dispatch(target, tune({ hz: 5 }));
      dispatch(target, tune({ hz: 5 }));

      expect(calls.map((call) => call.args)).toEqual([{ hz: 0 }, { hz: 5 }]);
      expect(calls[0].tools.signal.reason).toMatchObject({ kind: "dropped", code: "SF101" });
      expect(calls[1].tools.signal.aborted).toBe(false);
    });

    it("arguments equal by value keep the background handler running: a fresh object under a key is no change", () => {
      const crate = defineState<{ w: number; label: string }>()
        .name("crate")
        .signals({ open, relabel })
        .variant("off", { initial: true })
        .variant("live")
        .build();
      defineFlow(crate.off, { signals: { open: (c) => crate.live(c) } });
      const crateLive = defineFlow(crate.live, {
        signals: { relabel: (c, { label }) => ({ ...c, label }) },
        handlers: { pack: { on: "background", args: (c) => ({ size: { w: c.w } }), outcomes: { packed: ok() } } },
      });
      const { calls, implementation } = controlled<typeof crateLive.pack>();
      const target = { crate: { w: 2, label: "" } };
      applyFlow(target, [crate], (sm) => sm.implement(crateLive.pack, implementation));
      dispatch(target, open());

      dispatch(target, relabel({ label: "fragile" }));

      expect(calls.map((call) => call.args)).toEqual([{ size: { w: 2 } }]);
      expect(calls[0].tools.signal.aborted).toBe(false);
      expect(target.crate.label).toBe("fragile");
    });

    it("a builder that throws on the new instance restarts the background handler: the running one ends as dropped (SF101), the new start records the throw as an error, and the node stays", async () => {
      const set = defineSignal<{ v: number }>("set");
      const job = defineState<{ v: number }>()
        .name("job")
        .signals({ open, set })
        .variant("idle", { initial: true })
        .variant("busy")
        .variant("done")
        .build();
      defineFlow(job.idle, { signals: { open: (j) => job.busy(j) } });
      const { run } = defineFlow(job.busy, {
        signals: { set: (j, { v }) => ({ ...j, v }) },
        handlers: {
          run: {
            on: "background",
            args: ({ v }) => {
              if (v < 0) {
                throw new Error("negative");
              }
              return { v };
            },
            outcomes: { finished: ok().row((j) => job.done(j)) },
          },
        },
      });
      defineFlow(job.done, {});
      const { calls, implementation } = controlled<typeof run>();
      const target = { job: { v: 0 } };
      applyFlow(target, [job], (sm) => sm.implement(run, implementation));
      const opened = dispatch(target, open());

      const changed = dispatch(target, set({ v: -1 }));

      expect(calls).toHaveLength(1);
      expect(calls[0].tools.signal.reason).toMatchObject({ kind: "dropped", code: "SF101" });
      expect((await opened.done()).outcomesOf(run)).toMatchObject([{ kind: "dropped" }]);
      expect((await changed.done()).outcomesOf(run)).toMatchObject([{ kind: "error", data: new Error("negative") }]);
      expect(String(target.job)).toBe("job.busy(v=-1)");
    });

    it("a step queued behind the starting lock's pending transitions, one or two, restarts the background handler at its turn, after the last end: the earlier run's answer, which waited behind it, is dropped at its turn (SF095), and the new run's folds", async () => {
      for (const count of [1, 2] as const) {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target, entries, warmUps } = applyWarming({ mic, openTrack }, implementation, count);
        const send = await lock(target);
        send(open());
        send(warm());
        send(relabel({ label: "queued" }));
        const constrained = send(constrain({ constraints: "hd" }));
        const early = new Track();
        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(early) }));
        await tick();
        expect(calls, String(count)).toHaveLength(1);

        for (const warmUp of warmUps) {
          warmUp();
          await tick();
        }
        expect(
          calls.map((call) => call.args),
          String(count),
        ).toEqual([{ constraints: "default" }, { constraints: "hd" }]);
        expect(calls[0].tools.signal.reason, String(count)).toMatchObject({ kind: "dropped", code: "SF101" });
        expect(early.disposed, String(count)).toBe(1);
        calls[1].resolve(calls[1].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
        const done = await constrained.done();
        await send[Symbol.asyncDispose]();
        await tick();

        expect(variantOf(target.mic), String(count)).toBe("mic.streaming");
        expect(done.outcomesOf(openTrack), String(count)).toMatchObject([{ kind: "ok" }]);
        expect(
          entries.map((entry) => [entry.signal, entry.finalResultData?.code ?? null]),
          String(count),
        ).toEqual([
          [String(open()), null],
          [String(warm()), null],
          ...warmUps.map(() => [String(warm()), null]),
          [String(relabel({ label: "queued" })), null],
          [String(constrain({ constraints: "hd" })), null],
          ["mic.live.openTrack:gotTrack{a track}", "SF095"],
          ["mic.live.openTrack:gotTrack{a track}", null],
        ]);
      }
    });

    it("a background handler that answered or threw does not start again while its node stays in the variant, though a step changes its arguments", async () => {
      for (const end of ["answered", "threw"] as const) {
        const { mic, openTrack } = defineMic();
        const { calls, implementation } = controlled<OpenTrack>();
        const { target } = applyMic({ mic, openTrack }, implementation);
        const opened = dispatch(target, open());
        if (end === "answered") {
          calls[0].resolve(calls[0].tools.answer.alreadyOpen());
        } else {
          calls[0].fail(new Error("no device"));
        }
        await opened.done();

        dispatch(target, constrain({ constraints: "hd" }));

        expect(calls, end).toHaveLength(1);
        expect(variantOf(target.mic), end).toBe("mic.live");
        expect(target.mic.constraints, end).toBe("hd");
      }
    });

    it("the step of a background handler's own answer does not start it again when the outcome's row keeps the variant and changes the arguments", async () => {
      const job = defineState<{ tries: number }>()
        .name("job")
        .signals({ open })
        .variant("idle", { initial: true })
        .variant("busy")
        .build();
      defineFlow(job.idle, { signals: { open: (j) => job.busy(j) } });
      const { run } = defineFlow(job.busy, {
        handlers: {
          run: {
            on: "background",
            args: ({ tries }) => ({ tries }),
            outcomes: { retry: ignored().row((j) => ({ tries: j.tries + 1 })) },
          },
        },
      });
      const { calls, implementation } = controlled<typeof run>();
      const target = { job: { tries: 0 } };
      applyFlow(target, [job], (sm) => sm.implement(run, implementation));
      dispatch(target, open());

      calls[0].resolve(calls[0].tools.answer.retry());
      await tick();

      expect(calls).toHaveLength(1);
      expect(String(target.job)).toBe("job.busy(tries=1)");
    });

    it("a running background handler whose arguments changed ends as dropped (SF101) whatever is set for it, and starts again only when something is: after its stand-in's dispose it does not, and its late answer folds nothing", async () => {
      const feeder = defineState<{ n: number; seen: number | null }>()
        .name("feeder")
        .signals({ open })
        .variant("off", { initial: true })
        .variant("live")
        .build();
      defineFlow(feeder.off, { signals: { open: (f) => feeder.live(f) } });
      defineFlow(feeder.live, {
        handlers: {
          feed: {
            on: "background",
            args: () => ({}),
            outcomes: { fed: ok<{ n: number }>().row((f, { n }) => ({ ...f, n })) },
          },
          watch: {
            on: "background",
            args: ({ n }) => ({ n }),
            outcomes: { seen: ok().row((f) => ({ ...f, seen: f.n })) },
          },
        },
      });
      const target = { feeder: { n: 0, seen: null } };
      applyFlow(target, [feeder], () => {}, { logHandlers: [() => {}] });
      // Each stand-in's call stays open until the test answers it through the factories of its handler.
      type Tools = { answer: Readonly<Record<string, (data?: object) => unknown>>; signal: AbortSignal };
      const calls: Array<{ tools: Tools; resolve: (answer: unknown) => void }> = [];
      const standIns = replaceHandlers(
        target,
        () => (_args, tools) => new Promise((resolve) => calls.push({ tools: tools as Tools, resolve })),
      );
      dispatch(target, open());
      const [feed, watch] = calls;
      standIns[Symbol.dispose]();

      // feed's answer folds n, which watch's arguments read, while nothing is set for watch any more.
      feed.resolve(feed.tools.answer.fed({ n: 5 }));
      await tick();
      expect(watch.tools.signal.reason).toMatchObject({ kind: "dropped", code: "SF101" });
      watch.resolve(watch.tools.answer.seen());
      await tick();

      expect(calls).toHaveLength(2);
      expect(target.feeder).toMatchObject({ n: 5, seen: null });
    });
  });

  describe("timedOut", () => {
    it("timedOut takes what a transition's timeoutMs takes: a positive finite number up to 2_147_483_647, and throws otherwise (SF076)", () => {
      for (const ms of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
        expect(() => timedOut(ms), String(ms)).toThrow(
          `timedOut: timeoutMs must be a positive finite number <= 2147483647, got ${ms}${suffix("SF076")}`,
        );
      }
      expect(timedOut(2_147_483_647).timeoutMs).toBe(2_147_483_647);
    });

    /**
     * A door whose open enters opening, whose background handler swing answers swung, or the engine tooSlow after
     * 50 ms; with `transitions` lamps beside it (see warmingLamps).
     */
    function defineDoor(transitions: 0 | 1 | 2 = 0) {
      const door = defineState<{ state: string; track: DisposableBox<Track> | null }>()
        .name("door")
        .signals({ open })
        .variant("shut", { initial: true })
        .variant("opening")
        .variant("open")
        .variant("stuck")
        .build();
      defineFlow(door.shut, { signals: { open: (d) => door.opening(d) } });
      const { swing } = defineFlow(door.opening, {
        handlers: {
          swing: {
            on: "background",
            args: () => ({}),
            outcomes: {
              swung: ok<{ track: DisposableBox<Track> }>().row((d, { track }) => door.open({ ...d, track })),
              tooSlow: timedOut(50).row((d) => door.stuck(d)),
            },
          },
        },
      });
      defineFlow(door.open, {});
      defineFlow(door.stuck, {});
      const { calls, implementation } = controlled<typeof swing>();
      const { lamps, warmUps, register } = warmingLamps(transitions);
      const target = { door: { state: "", track: null }, lamp: { n: 0 }, heater: { n: 0 } };
      applyFlow(target, [door, ...lamps], (sm) => {
        sm.implement(swing, implementation);
        register(sm);
      });
      return { swing, calls, target, warmUps };
    }

    it("a background handler that has not answered within its timedOut gets that outcome from the engine: its row moves the node, done() records it, its signal aborts as timeout (SF100), and the late answer is dropped with its box", async () => {
      vi.useFakeTimers();
      try {
        const { swing, calls, target } = defineDoor();
        const opened = dispatch(target, open());

        await vi.advanceTimersByTimeAsync(49);
        expect(String(stateVar(target.door))).toBe("door.opening");
        await vi.advanceTimersByTimeAsync(1);
        const done = await opened.done();
        const track = new Track();
        calls[0].resolve(calls[0].tools.answer.swung({ track: DisposableBox.of(track) }));
        await vi.advanceTimersByTimeAsync(0);

        expect(String(stateVar(target.door))).toBe("door.stuck");
        expect(done.kind).toBe(ResultKind.OK);
        expect(done.outcomesOf(swing)).toEqual([
          {
            handler: "door.opening.swing",
            path: "door",
            kind: "rejected",
            name: "tooSlow",
            reason: undefined,
            data: undefined,
          },
        ]);
        expect(calls[0].tools.signal.reason).toMatchObject({
          kind: "timeout",
          code: "SF100",
          message: `door: its background handler door.opening.swing did not answer within 50 ms${suffix("SF100")}`,
        });
        expect(track.disposed).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("an answer before the deadline folds, and the deadline then answers nothing: its timer is cleared", async () => {
      vi.useFakeTimers();
      try {
        const { swing, calls, target } = defineDoor();
        const opened = dispatch(target, open());

        await vi.advanceTimersByTimeAsync(49);
        calls[0].resolve(calls[0].tools.answer.swung({ track: DisposableBox.of(new Track()) }));
        const done = await opened.done();
        await vi.advanceTimersByTimeAsync(100);

        expect(String(stateVar(target.door))).toBe("door.open");
        expect(done.outcomesOf(swing)).toMatchObject([{ kind: "ok", name: "swung" }]);
        expect(calls[0].tools.signal.aborted).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a timedOut while the starting lock's transitions, one or two, are pending aborts the background handler's signal at once, and its outcome folds after the last end", async () => {
      vi.useFakeTimers();
      try {
        for (const count of [1, 2] as const) {
          const { swing, calls, target, warmUps } = defineDoor(count);
          const send = await lock(target);
          const opened = send(open());
          send(warm());

          await vi.advanceTimersByTimeAsync(50);
          expect(calls[0].tools.signal.reason, String(count)).toMatchObject({ kind: "timeout", code: "SF100" });
          expect(String(stateVar(target.door)), String(count)).toBe("door.opening");
          for (const warmUp of warmUps) {
            warmUp();
            await vi.advanceTimersByTimeAsync(0);
          }
          const done = await opened.done();
          await send[Symbol.asyncDispose]();

          expect(String(stateVar(target.door)), String(count)).toBe("door.stuck");
          expect(done.outcomesOf(swing), String(count)).toMatchObject([{ kind: "rejected", name: "tooSlow" }]);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("an answer while the starting lock's transitions, one or two, are pending clears the deadline though its fold waits for the last end", async () => {
      vi.useFakeTimers();
      try {
        for (const count of [1, 2] as const) {
          const { swing, calls, target, warmUps } = defineDoor(count);
          const send = await lock(target);
          const opened = send(open());
          send(warm());

          await vi.advanceTimersByTimeAsync(49);
          calls[0].resolve(calls[0].tools.answer.swung({ track: DisposableBox.of(new Track()) }));
          await vi.advanceTimersByTimeAsync(100);
          expect(String(stateVar(target.door)), String(count)).toBe("door.opening");
          for (const warmUp of warmUps) {
            warmUp();
            await vi.advanceTimersByTimeAsync(0);
          }
          const done = await opened.done();
          await send[Symbol.asyncDispose]();

          expect(String(stateVar(target.door)), String(count)).toBe("door.open");
          expect(done.outcomesOf(swing), String(count)).toMatchObject([{ kind: "ok", name: "swung" }]);
          expect(calls[0].tools.signal.aborted, String(count)).toBe(false);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("threw", () => {
    /**
     * A door whose open enters opening, whose background handler swing answers swung, or the engine jammed with what it
     * threw, or tooSlow after `bound` ms. jammed moves the door to stuck, or keeps it opening when `jammedTo` says so;
     * alsoJammed, a second threw, moves it to shut. Its builder throws `builderThrows` when that is set.
     */
    function defineDoor({
      bound = 60_000,
      builderThrows,
      jammedTo = "stuck",
    }: {
      bound?: number;
      builderThrows?: Error;
      jammedTo?: "stuck" | "opening";
    } = {}) {
      const door = defineState<{ error: unknown }>()
        .name("door")
        .signals({ open, close })
        .variant("shut", { initial: true })
        .variant("opening")
        .variant("open")
        .variant("stuck")
        .build();
      defineFlow(door.shut, { signals: { open: (d) => door.opening(d) } });
      const { swing } = defineFlow(door.opening, {
        signals: { close: (d) => door.shut(d) },
        handlers: {
          swing: {
            on: "background",
            args: () => {
              if (builderThrows !== undefined) {
                throw builderThrows;
              }
              return {};
            },
            outcomes: {
              swung: ok().row((d) => door.open(d)),
              jammed: threw().row((d, { error }) =>
                jammedTo === "stuck" ? door.stuck({ ...d, error }) : { ...d, error },
              ),
              alsoJammed: threw().row((d) => door.shut(d)),
              tooSlow: timedOut(bound).row((d) => door.shut(d)),
            },
          },
        },
      });
      defineFlow(door.open, {});
      defineFlow(door.stuck, {});
      return { door, swing };
    }

    /** A target of a door whose swing is `implementation`, and the entries it logs. */
    function applyDoor({ door, swing }: ReturnType<typeof defineDoor>, implementation: Implementation<typeof swing>) {
      const entries: StateFlowLogEntry[] = [];
      const target = { door: { error: null as unknown } };
      applyFlow(target, [door], (sm) => sm.implement(swing, implementation), {
        logHandlers: [(entry) => entries.push(entry)],
      });
      return { target, entries };
    }

    it("a run that fails gets its threw from the engine: the row moves the node with { error }, done() records the threw, and the answer's entry is logged; whether the implementation throws at once, its promise rejects, it answers a value no answer factory made (SF053), or its builder throws", async () => {
      const thrown = new Error("hinge broke");
      const cases = {
        "throws at once": {
          door: defineDoor(),
          implementation: () => {
            throw thrown;
          },
        },
        rejects: {
          door: defineDoor(),
          implementation: async () => {
            throw thrown;
          },
        },
        "answers no factory's value": { door: defineDoor(), implementation: () => ({ kind: "ok", name: "swung" }) },
        "its builder throws": {
          door: defineDoor({ builderThrows: thrown }),
          implementation: () => {
            throw new Error("not called");
          },
        },
      };
      for (const [name, { door, implementation }] of Object.entries(cases)) {
        // Untyped on purpose: the third answers a value no answer factory made, which only a cast lets through.
        const { target, entries } = applyDoor(door, implementation as unknown as Implementation<typeof door.swing>);

        const done = await dispatch(target, open()).done();
        await tick();

        const error = name === "answers no factory's value" ? expect.objectContaining({ code: "SF053" }) : thrown;
        expect(String(stateVar(target.door)), name).toBe("door.stuck");
        expect(target.door.error, name).toEqual(error);
        expect(done.kind, name).toBe(ResultKind.OK);
        expect(done.outcomesOf(door.swing), name).toEqual([
          {
            handler: "door.opening.swing",
            path: "door",
            kind: "rejected",
            name: "jammed",
            reason: undefined,
            data: { error },
          },
        ]);
        expect(
          entries.map((entry) => entry.signal),
          name,
        ).toEqual([String(open()), expect.stringMatching(/^door\.opening\.swing:jammed\{/)]);
      }
    });

    it("beside a timedOut, a throw answers threw and clears the bound: with the node still in the variant, moving the clock past it answers nothing more", async () => {
      vi.useFakeTimers();
      try {
        const door = defineDoor({ bound: 50, jammedTo: "opening" });
        const { calls, implementation } = controlled<typeof door.swing>();
        const { target, entries } = applyDoor(door, implementation);
        const thrown = new Error("hinge broke");
        const opened = dispatch(target, open());

        await vi.advanceTimersByTimeAsync(10);
        calls[0].fail(thrown);
        await opened.done();
        const logged = entries.length;
        await vi.advanceTimersByTimeAsync(100);

        expect(Object.keys(calls[0].tools.answer)).toEqual(["swung"]);
        expect(String(stateVar(target.door))).toBe("door.opening");
        expect(target.door.error).toBe(thrown);
        expect(entries).toHaveLength(logged);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a throw after the node left the variant is dropped: no step runs, and done() keeps its dropped record", async () => {
      const door = defineDoor();
      const { calls, implementation } = controlled<typeof door.swing>();
      const { target, entries } = applyDoor(door, implementation);
      const opened = dispatch(target, open());

      dispatch(target, close());
      calls[0].fail(new Error("hinge broke"));
      const done = await opened.done();
      await tick();

      expect(String(stateVar(target.door))).toBe("door.shut");
      expect(done.outcomesOf(door.swing)).toMatchObject([{ kind: "dropped" }]);
      expect(entries.map((entry) => entry.signal)).toEqual([String(open()), String(close())]);
    });

    it("its data is typed { error: unknown }", () => {
      const { swing } = defineDoor();
      expectTypeOf<OutcomeData<typeof swing, "jammed">>().toEqualTypeOf<{ error: unknown }>();
    });

    describe("a run that fails at once, on a handler that declares no threw, ends there: the step sent next finds it ended", () => {
      /**
       * A door whose swing declares tooSlow after 10 ms and no threw, and whose arguments are its label; relabel keeps it
       * opening with another label. The swing's builder throws when `where` is "builder", else its implementation
       * throws. `ran` lists the builder's and the implementation's runs.
       */
      function failingDoor(where: "builder" | "implementation") {
        const door = defineState<{ label: string }>()
          .name("door")
          .signals({ open, close, relabel })
          .variant("shut", { initial: true })
          .variant("opening")
          .variant("open")
          .build();
        defineFlow(door.shut, { signals: { open: (d) => door.opening(d) } });
        const { swing } = defineFlow(door.opening, {
          signals: { close: (d) => door.shut(d), relabel: (d, { label }) => ({ ...d, label }) },
          handlers: {
            swing: {
              on: "background",
              args: ({ label }) => {
                ran.push("builder");
                if (where === "builder") {
                  throw new Error("no hinge");
                }
                return { label };
              },
              outcomes: { swung: ok().row((d) => door.open(d)), tooSlow: timedOut(10).row((d) => door.shut(d)) },
            },
          },
        });
        defineFlow(door.open, {});
        const ran: string[] = [];
        const target = { door: { label: "front" } };
        applyFlow(target, [door], (sm) =>
          sm.implement(swing, () => {
            ran.push("implementation");
            throw new Error("no hinge");
          }),
        );
        return { target, swing, ran };
      }

      for (const where of ["implementation", "builder"] as const) {
        it(`its ${where} throws, and the node leaves the variant: done() records the error`, async () => {
          const { target, swing } = failingDoor(where);
          const opened = dispatch(target, open());
          dispatch(target, close());

          const done = await opened.done();

          expect(done.outcomesOf(swing)).toMatchObject([{ kind: "error" }]);
        });

        it(`its ${where} throws, and a step changes its arguments: it does not start again`, async () => {
          const { target, swing, ran } = failingDoor(where);
          const opened = dispatch(target, open());
          dispatch(target, relabel({ label: "back" }));

          const done = await opened.done();
          await tick();

          expect(ran).toEqual(where === "builder" ? ["builder"] : ["builder", "implementation"]);
          expect(done.outcomesOf(swing)).toMatchObject([{ kind: "error" }]);
        });

        it(`its ${where} throws, and the clock moves past its timedOut: nothing answers`, async () => {
          vi.useFakeTimers();
          try {
            const { target, swing } = failingDoor(where);
            const opened = dispatch(target, open());
            vi.advanceTimersByTime(20);

            const done = await opened.done();

            expect(String(stateVar(target.door))).toBe("door.opening");
            expect(done.outcomesOf(swing)).toMatchObject([{ kind: "error" }]);
          } finally {
            vi.useRealTimers();
          }
        });
      }
    });
  });

  describe("other states", () => {
    /** A meter that takes the outcomes of the mic's `openTrack`: gotTrack moves it to busy, refused counts. */
    function defineMeter(openTrack: OpenTrack, gotTrack: (m: { n: number }) => ReducerReturn<{ n: number }>) {
      const meter = defineState<{ n: number }>()
        .name("meter")
        .signals({ open })
        .variant("idle", { initial: true })
        .variant("busy")
        .build();
      defineFlow(meter.idle, {
        takes: [{ from: () => [openTrack], rows: { gotTrack: (m) => gotTrack(m), refused: (m) => ({ n: m.n + 1 }) } }],
      });
      defineFlow(meter.busy, {});
      return meter;
    }

    it("another state's row of a background handler's outcome takes it in the outcome's step, whatever its kind, and may move its node", async () => {
      const { mic, openTrack } = defineMic();
      const meter = defineMeter(openTrack, (m) => meter.busy(m));
      type Answers = Parameters<Implementation<OpenTrack>>[1]["answer"];
      const answered = async (answer: (a: Answers) => Awaited<ReturnType<Implementation<OpenTrack>>>) => {
        const target = { mic: blank, meter: { n: 0 } };
        const entries: StateFlowLogEntry[] = [];
        applyFlow(target, [mic, meter], (sm) => sm.implement(openTrack, async (_args, tools) => answer(tools.answer)), {
          logHandlers: [(entry) => entries.push(entry)],
        });
        await dispatch(target, open()).done();
        await tick();
        return {
          mic: variantOf(target.mic),
          meter: String(target.meter),
          changed: entries[1].stateChanges.map((c) => c.stateName),
        };
      };

      expect(await answered((a) => a.gotTrack({ track: DisposableBox.of(new Track()) }))).toEqual({
        mic: "mic.streaming",
        meter: "meter.busy(n=0)",
        changed: ["mic", "meter"],
      });
      expect(await answered((a) => a.refused({ name: "denied" }))).toEqual({
        mic: "mic.failed",
        meter: "meter.idle(n=1)",
        changed: ["mic", "meter"],
      });
    });

    it("another state's row that answers a failed or a transition is an Error of the outcome's step (SF056): nothing commits", async () => {
      const { mic, openTrack } = defineMic();
      const meter = defineMeter(openTrack, (m) => StateResult.ok(meter.busy(m), meter.idle(m)));
      const target = { mic: blank, meter: { n: 0 } };
      applyFlow(target, [mic, meter], (sm) =>
        sm.implement(openTrack, async (_args, { answer }) => answer.gotTrack({ track: DisposableBox.of(new Track()) })),
      );

      const done = await dispatch(target, open()).done();

      expect(done.kind).toBe(ResultKind.Error);
      expect(done.code).toBe("SF056");
      expect(done.error?.message).toBe(
        `meter: the row gotTrack of meter.idle returned a transition or a failed; it answers with next only${suffix("SF056")}`,
      );
      expect([variantOf(target.mic), String(target.meter)]).toEqual(["mic.live", "meter.idle(n=0)"]);
    });

    it("a sibling of the answering node, of its state, does not take its outcome: only the node whose background handler answered moves", async () => {
      const { mic, openTrack } = defineMic();
      const room = defineState<{ mics: ReturnType<typeof mic.items> }>()
        .name("room")
        .holds({ mics: mic })
        .variant("open", { initial: true })
        .build();
      const { calls, implementation } = controlled<OpenTrack>();
      const target = { room: { mics: mic.items().with("a", mic.off(blank)).with("b", mic.off(blank)) } };
      applyFlow(target, [room], (sm) => sm.implement(openTrack, implementation));
      dispatch(target, open());

      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();

      expect(["a", "b"].map((key) => String(stateVar(target.room.mics.get(key) as object)))).toEqual([
        "mic.streaming",
        "mic.live",
      ]);
      expect(calls[1].tools.signal.aborted).toBe(false);
    });

    it("an outcome answered while the starting lock's transitions, one or two, are pending is taken after the last end, by the rules above: another state's row moves its node or, answering a failed, is an Error (SF056), and a sibling does not take it", async () => {
      for (const count of [1, 2] as const) {
        for (const moves of [true, false]) {
          const { mic, openTrack } = defineMic();
          const meter = defineMeter(
            openTrack,
            moves ? (m) => meter.busy(m) : (m) => StateResult.ok(meter.busy(m), meter.idle(m)),
          );
          const room = defineState<{ mics: ReturnType<typeof mic.items> }>()
            .name("room")
            .holds({ mics: mic })
            .variant("open", { initial: true })
            .build();
          const { calls, implementation } = controlled<OpenTrack>();
          const { lamps, warmUps, register } = warmingLamps(count);
          const target = {
            room: { mics: mic.items().with("a", mic.off(blank)).with("b", mic.off(blank)) },
            meter: { n: 0 },
            lamp: { n: 0 },
            heater: { n: 0 },
          };
          const entries: StateFlowLogEntry[] = [];
          applyFlow(
            target,
            [room, meter, ...lamps],
            (sm) => {
              sm.implement(openTrack, implementation);
              register(sm);
            },
            { logHandlers: [(entry) => entries.push(entry)] },
          );
          const send = await lock(target);
          send(open());
          send(warm());

          calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
          await tick();
          expect(String(target.meter), String(count)).toBe("meter.idle(n=0)");
          for (const warmUp of warmUps) {
            warmUp();
            await tick();
          }
          await send[Symbol.asyncDispose]();
          await tick();

          const mics = ["a", "b"].map((key) => String(stateVar(target.room.mics.get(key) as object)));
          expect([...mics, String(target.meter)], `${count} ${moves}`).toEqual(
            moves ? ["mic.streaming", "mic.live", "meter.busy(n=0)"] : ["mic.live", "mic.live", "meter.idle(n=0)"],
          );
          expect(entries.at(-1), `${count} ${moves}`).toMatchObject({
            signal: "mic.live.openTrack:gotTrack{a track}",
            finalResultData: { code: moves ? null : "SF056" },
          });
        }
      }
    });
  });

  describe("done()", () => {
    it("done() of a send whose step started a background handler and declared a transition, sent at once or queued behind one or two pending transitions, resolves after the end and the fold, with every record: the step's, the end's, the background handler's and its fold step's", async () => {
      for (const pending of [0, 1, 2] as const) {
        const go = defineSignal("go");
        const deck = defineState<{ n: number }>()
          .name("deck")
          .signals({ go })
          .variant("off", { initial: true })
          .variant("playing")
          .variant("spun")
          .build();
        defineFlow(deck.off, { signals: { go: (d) => deck.playing(d) } });
        const deckPlaying = defineFlow(deck.playing, {
          handlers: {
            cue: { on: "enter", args: () => ({}), outcomes: { cued: ok() } },
            spin: { on: "background", args: () => ({}), outcomes: { spun: ok().row((d) => deck.spun(d)) } },
          },
        });
        const deckSpun = defineFlow(deck.spun, {
          handlers: { show: { on: "enter", args: () => ({}), outcomes: { showed: ok() } } },
        });
        const amp = defineState<{ n: number }>()
          .name("amp")
          .signals({ go })
          .variant("off", { initial: true })
          .variant("warming", { transitional: true })
          .variant("on", { async: true })
          .build();
        defineFlow(amp.off, { signals: { go: (a) => StateResult.transition(amp.on(a), amp.warming(a), amp.off(a)) } });
        defineFlow(amp.warming, {});
        const ampOn = defineFlow(amp.on, {
          handlers: {
            heat: { on: "transition", args: () => ({}), outcomes: { heated: ok() } },
            glow: { on: "enter", args: () => ({}), outcomes: { glowed: ok() } },
          },
        });
        const { lamps, warmUps, register } = warmingLamps(pending);
        const target = { deck: { n: 0 }, amp: { n: 0 }, lamp: { n: 0 }, heater: { n: 0 } };
        applyFlow(target, [deck, amp, ...lamps], (sm) => {
          sm.implement(deckPlaying.cue, (_args, { answer }) => answer.cued());
          sm.implement(deckPlaying.spin, async (_args, { answer }) => answer.spun());
          sm.implement(deckSpun.show, (_args, { answer }) => answer.showed());
          sm.implement(ampOn.heat, async (_args, { answer }) => answer.heated());
          sm.implement(ampOn.glow, (_args, { answer }) => answer.glowed());
          register(sm);
        });
        await using send = await lock(target);
        // With no lamp, nothing takes warm, and go is sent with nothing pending.
        send(warm());
        const sent = send(go());
        for (const warmUp of warmUps) {
          warmUp();
        }
        const done = await sent.done();

        expect(String(stateVar(target.deck)), String(pending)).toBe("deck.spun");
        expect(String(stateVar(target.amp)), String(pending)).toBe("amp.on");
        expect(done.kind, String(pending)).toBe(ResultKind.OK);
        expect(
          done.outcomes.map(({ handler, name }) => `${handler} ${name}`),
          String(pending),
        ).toEqual([
          "deck.playing.cue cued",
          "amp.on.heat heated",
          "amp.on.glow glowed",
          "deck.playing.spin spun",
          "deck.spun.show showed",
        ]);
      }
    });

    it("done() of a send waits for the fold of a background handler that the end of its transition starts, when the transition has work and so ends later", async () => {
      const tune = defineSignal("tune");
      const radio = defineState<{ heard: boolean }>()
        .name("radio")
        .signals({ tune })
        .variant("off", { initial: true })
        .variant("tuning", { transitional: true })
        .variant("listening", { async: true })
        .build();
      defineFlow(radio.off, {
        signals: { tune: (r) => StateResult.transition(radio.listening(r), radio.tuning(r), radio.off(r)) },
      });
      defineFlow(radio.tuning, {});
      const radioListening = defineFlow(radio.listening, {
        handlers: {
          find: { on: "transition", args: () => ({}), outcomes: { found: ok() } },
          listen: { on: "background", args: () => ({}), outcomes: { heard: ok().row(() => ({ heard: true })) } },
        },
      });
      const listens = controlled<typeof radioListening.listen>();
      const target = { radio: { heard: false } };
      applyFlow(target, [radio], (sm) => {
        sm.implement(radioListening.find, async (_args, { answer }) => answer.found());
        sm.implement(radioListening.listen, listens.implementation);
      });
      await using send = await lock(target);
      const resolved = vi.fn();
      const tuned = send(tune()).done();
      void tuned.then(resolved);
      await tick();
      expect([String(stateVar(target.radio)), target.radio.heard]).toEqual(["radio.listening", false]);
      expect(resolved).not.toHaveBeenCalled();

      listens.calls[0].resolve(listens.calls[0].tools.answer.heard());
      const done = await tuned;

      expect(target.radio.heard).toBe(true);
      expect(done.outcomes.map(({ handler, name }) => `${handler} ${name}`)).toEqual([
        "radio.listening.find found",
        "radio.listening.listen heard",
      ]);
    });

    it("done() of a send waits for the fold of a background handler that the end of its transition starts, when the transition has no work and so ends inside the send", async () => {
      const tune = defineSignal("tune");
      const radio = defineState<{ heard: boolean }>()
        .name("radio")
        .signals({ tune })
        .variant("off", { initial: true })
        .variant("tuning", { transitional: true })
        .variant("listening", { async: true })
        .build();
      defineFlow(radio.off, {
        signals: { tune: (r) => StateResult.transition(radio.listening(r), radio.tuning(r), radio.off(r)) },
      });
      defineFlow(radio.tuning, {});
      const { listen } = defineFlow(radio.listening, {
        handlers: {
          listen: { on: "background", args: () => ({}), outcomes: { heard: ok().row(() => ({ heard: true })) } },
        },
      });
      const listens = controlled<typeof listen>();
      const target = { radio: { heard: false } };
      applyFlow(target, [radio], (sm) => sm.implement(listen, listens.implementation));
      await using send = await lock(target);
      const resolved = vi.fn();
      const tuned = send(tune()).done();
      void tuned.then(resolved);
      await tick();
      expect([String(stateVar(target.radio)), target.radio.heard]).toEqual(["radio.listening", false]);
      expect(resolved).not.toHaveBeenCalled();

      listens.calls[0].resolve(listens.calls[0].tools.answer.heard());
      const done = await tuned;

      expect(target.radio.heard).toBe(true);
      expect(done.outcomes.map(({ handler, name }) => `${handler} ${name}`)).toEqual(["radio.listening.listen heard"]);
    });

    it("done() gives the background handlers' records, each with its fold step's, in the order they started, neither in the order of their nodes nor in the order they answered", async () => {
      const prime = defineSignal("prime");
      const go = defineSignal("go");
      const deck = defineState<{ n: number }>()
        .name("deck")
        .signals({ go })
        .variant("off", { initial: true })
        .variant("playing")
        .variant("spun")
        .build();
      defineFlow(deck.off, {});
      const deckPlaying = defineFlow(deck.playing, {
        handlers: {
          cue: { on: "enter", args: () => ({}), outcomes: { cued: ok() } },
          spin: { on: "background", args: ({ n }) => ({ n }), outcomes: { spun: ok().row((d) => deck.spun(d)) } },
        },
      });
      const deckSpun = defineFlow(deck.spun, {
        handlers: { show: { on: "enter", args: () => ({}), outcomes: { showed: ok() } } },
      });
      const rack = defineState<{ decks: ReturnType<typeof deck.items> }>()
        .name("rack")
        .holds({ decks: deck })
        .signals({ prime, go })
        .variant("open", { initial: true })
        .build();
      // go restarts b's background handler, its arguments changed, before it enters a: b's starts first.
      defineFlow(rack.open, {
        signals: {
          prime: (r) => ({ decks: r.decks.with("b", deck.playing({ n: 0 })) }),
          go: (r) => ({ decks: r.decks.with("a", deck.playing({ n: 0 })).with("b", deck.playing({ n: 1 })) }),
        },
      });
      const { calls, implementation } = controlled<typeof deckPlaying.spin>();
      const off = deck.off({ n: 0 });
      const target = { rack: { decks: deck.items().with("a", off).with("b", off) } };
      applyFlow(target, [rack], (sm) => {
        sm.implement(deckPlaying.cue, (_args, { answer }) => answer.cued());
        sm.implement(deckPlaying.spin, implementation);
        sm.implement(deckSpun.show, (_args, { answer }) => answer.showed());
      });
      dispatch(target, prime());
      const sent = dispatch(target, go());
      const [, restarted, entered] = calls;

      // a's background handler, which started last, answers first.
      entered.resolve(entered.tools.answer.spun());
      await tick();
      restarted.resolve(restarted.tools.answer.spun());
      const done = await sent.done();

      expect(done.outcomes.map(({ handler, path, name }) => `${handler} ${path} ${name}`)).toEqual([
        "deck.playing.cue rack.decks[a] cued",
        "deck.playing.spin rack.decks[b] spun",
        "deck.spun.show rack.decks[b] showed",
        "deck.playing.spin rack.decks[a] spun",
        "deck.spun.show rack.decks[a] showed",
      ]);
    });

    it("done() of an accepted abort whose step starts a background handler waits for its fold, as any send's does", async () => {
      const stop = defineSignal("stop");
      const kiln = defineState<{ n: number }>()
        .name("kiln")
        .signals({ warm, stop })
        .variant("off", { initial: true })
        .variant("warming", { transitional: true })
        .variant("on", { async: true })
        .variant("cooling")
        .variant("cold")
        .build();
      defineFlow(kiln.off, {
        signals: {
          warm: (k) => StateResult.transition(kiln.on(k), kiln.warming(k), kiln.off(k), { timeoutMs: 60_000 }),
        },
      });
      defineFlow(kiln.warming, { signals: { stop: (k) => kiln.cooling(k) } });
      const { heat } = defineFlow(kiln.on, {
        handlers: { heat: { on: "transition", args: () => ({}), outcomes: { kilnHot: ok() } } },
      });
      const { vent } = defineFlow(kiln.cooling, {
        handlers: { vent: { on: "background", args: () => ({}), outcomes: { vented: ok().row((k) => kiln.cold(k)) } } },
      });
      defineFlow(kiln.cold, {});
      const vents = controlled<typeof vent>();
      const target = { kiln: { n: 0 } };
      applyFlow(target, [kiln], (sm) => {
        sm.implement(vent, vents.implementation);
        sm.implement(
          heat,
          (_args, { signal }) =>
            new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
        );
      });
      dispatch(target, warm());

      const aborted = dispatch(target, stop(), { abort: true });
      const resolved = vi.fn();
      void aborted.done().then(resolved);
      await tick();
      expect(String(stateVar(target.kiln))).toBe("kiln.cooling");
      expect(resolved).not.toHaveBeenCalled();
      vents.calls[0].resolve(vents.calls[0].tools.answer.vented());
      const done = await aborted.done();

      expect(String(stateVar(target.kiln))).toBe("kiln.cold");
      expect(done.outcomesOf(vent)).toMatchObject([{ kind: "ok", name: "vented" }]);
    });

    it("disposeFlow during a declared transition gives each of its declared transition handlers a record of kind error carrying the TransitionAborted of kind disposed", async () => {
      const lamp = defineState<{ n: number }>()
        .name("lamp")
        .signals({ warm })
        .variant("off", { initial: true })
        .variant("warming", { transitional: true })
        .variant("on", { async: true })
        .build();
      defineFlow(lamp.off, {
        signals: { warm: (l) => StateResult.transition(lamp.on(l), lamp.warming(l), lamp.off(l)) },
      });
      defineFlow(lamp.warming, {});
      const { heat } = defineFlow(lamp.on, {
        handlers: { heat: { on: "transition", args: () => ({}), outcomes: { heated: ok() } } },
      });
      const target = { lamp: { n: 0 } };
      applyFlow(target, [lamp], (sm) => sm.implement(heat, () => new Promise(() => {})));
      const warming = dispatch(target, warm());

      disposeFlow(target);
      const done = await warming.done();

      expect(done.code).toBe("SF044");
      expect(done.outcomes.map(({ handler, path, kind, data }) => [handler, path, kind, data])).toEqual([
        ["lamp.on.heat", "lamp", "error", new TransitionAborted("disposed", "SF046", "flow disposed")],
      ]);
      expect((done.outcomes[0].data as TransitionAborted).kind).toBe("disposed");
    });
  });

  describe("disposeFlow while an answer waits its turn", () => {
    it("the box of an answer that waits behind another holder, or behind the starting lock's pending transition, is disposed", async () => {
      const { mic, openTrack } = defineMic();
      const { lamp, heat } = defineLamp("lamp");
      const behind = async (wait: (target: object) => Promise<unknown>) => {
        const { calls, implementation } = controlled<OpenTrack>();
        const target = { mic: blank, lamp: { n: 0 } };
        applyFlow(target, [mic, lamp], (sm) => {
          sm.implement(openTrack, implementation);
          sm.implement(heat, () => new Promise(() => {}));
        });
        await wait(target);
        const track = new Track();
        calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(track) }));
        await tick();
        expect(track.disposed).toBe(0);
        disposeFlow(target);
        await tick();
        return track.disposed;
      };

      const anotherHolder = async (target: object) => {
        dispatch(target, open());
        await lock(target);
      };
      const pendingTransition = async (target: object) => {
        const send = await lock(target);
        send(open());
        send(warm());
      };
      expect(await behind(anotherHolder)).toBe(1);
      expect(await behind(pendingTransition)).toBe(1);
    });

    it("an answer that waits behind another holder runs no step once the flow is disposed: no entry, no tap told", async () => {
      const { mic, openTrack } = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic({ mic, openTrack }, implementation);
      const told: string[] = [];
      const removeTap = addFlowTap({
        dispatched(_target, signal) {
          told.push(String(signal));
        },
        handled() {},
        ended() {},
      });
      dispatch(target, open());
      await lock(target);
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();
      const [entriesBefore, toldBefore] = [entries.length, told.length];

      disposeFlow(target);
      await tick();
      removeTap();

      expect(entries.slice(entriesBefore)).toEqual([]);
      expect(told.slice(toldBefore)).toEqual([]);
    });
  });

  describe("registration and types", () => {
    it("a background handler's arguments, its outcomes and its records are typed from its declaration", () => {
      const { openTrack } = defineMic();
      type Tools = Parameters<Implementation<OpenTrack>>[1];
      const records = (result: Result) => result.outcomesOf(openTrack);
      type OpenTrackRecord = ReturnType<typeof records>[number];

      expectTypeOf(openTrack.id).toEqualTypeOf<"mic.live.openTrack">();
      expectTypeOf<Parameters<Implementation<OpenTrack>>[0]>().toEqualTypeOf<{ constraints: string }>();
      expectTypeOf<Parameters<Tools["answer"]["gotTrack"]>>().toEqualTypeOf<[data: { track: DisposableBox<Track> }]>();
      expectTypeOf<Parameters<Tools["answer"]["nothingAsked"]>>().toEqualTypeOf<[]>();
      expectTypeOf<Extract<OpenTrackRecord, { name: "gotTrack" }>["data"]>().toEqualTypeOf<{
        track: DisposableBox<Track>;
      }>();
      expectTypeOf<OpenTrackRecord["name"]>().toEqualTypeOf<
        "gotTrack" | "nothingAsked" | "alreadyOpen" | "refused" | "error" | "dropped"
      >();
    });

    it("the compile fixture fails exactly on its marked lines: a misspelled ref, a ref written by hand, an undeclared argument or outcome, wrong data, a missing row for an outcome with data or a refusal, or a timedOut answered by the implementation or without a row, or a builder that reads another state or the parent; a string form that reads what the data lacks, data other than its parameter's type, or a string where a string form goes; and for OutcomeData, a member the data lacks, a name the handler does not declare, a member only one handler of a union carries, or a name only one declares", () => {
      const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
      const file = join(repo, "src/.tests/fixtures/background-typing.ts");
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
