import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  type FlowConfig,
  type HandlerRef,
  HandlerResult,
  type Implementation,
  ignored,
  lock,
  ok,
  type ReducerReturn,
  type Result,
  ResultKind,
  rejected,
  StateFlowError,
  type StateFlowLogEntry,
  StateResult,
  settled,
  stateVar,
  TransitionAborted,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * Work that does not hold the lock: a variant declares a handler `on: "work"`, which starts once a step that enters the
 * variant at a node has committed. The node stays in the variant and takes signals while the work runs; leaving the
 * variant aborts it, and a late answer is dropped. The answer comes back as a step of its own, which the variant's row
 * of the outcome's name decides, and the done() of the send that started the work waits for it. Definitions are made
 * inside each test, because defineFlow binds once per variant.
 */
describe("work that does not hold the lock", () => {
  const open = defineSignal("open");
  const close = defineSignal("close");
  const relabel = defineSignal<{ label: string }>("relabel");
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
   * A microphone: open enters live, whose work opens a track. gotTrack moves it to streaming with the track, refused
   * to failed, and the row of nothingAsked refuses; alreadyOpen has no row.
   */
  function defineMic() {
    const mic = defineState<Props>()
      .name("mic")
      .signals({ open, close, relabel })
      .variant("off", { initial: true })
      .variant("live", {
        handlers: {
          openTrack: {
            on: "work",
            args: (m) => ({ constraints: m.constraints }),
            outcomes: {
              gotTrack: ok<{ track: DisposableBox<Track> }>(),
              nothingAsked: ignored(),
              alreadyOpen: ignored(),
              refused: rejected<{ name: string }>(),
            },
          },
        },
      })
      .variant("streaming")
      .variant("failed")
      .build();
    defineFlow(mic.off, { open: (m) => mic.live(m) });
    defineFlow(
      mic.live,
      { close: (m) => mic.off(m), relabel: (m, { label }) => ({ ...m, label }) },
      {
        gotTrack: (m, { track }) => mic.streaming({ ...m, track }),
        refused: (m, { name }) => mic.failed({ ...m, error: name }),
        nothingAsked: () => StateResult.rejected("nothing to open"),
      },
    );
    defineFlow(mic.streaming, { close: (m) => mic.off({ ...m, track: null }) });
    defineFlow(mic.failed, {});
    return mic;
  }
  type Mic = ReturnType<typeof defineMic>;
  type OpenTrack = Mic["live"]["handlers"]["openTrack"];

  /** A lamp whose warm is a declared transition, its work the one transition handler the test settles. */
  function defineLamp() {
    const lamp = defineState<{ n: number }>()
      .name("lamp")
      .signals({ warm })
      .variant("off", { initial: true })
      .variant("warming", { transitional: true })
      .variant("on", { async: true })
      .build();
    defineFlow(lamp.off, {
      warm: (l) => StateResult.transition(lamp.on(l), lamp.warming(l), lamp.off(l), { timeoutMs: 60_000 }),
    });
    defineFlow(lamp.warming, {});
    defineFlow(lamp.on, {});
    return lamp;
  }

  /** An implementation of the work `R` that answers when the test says: each call is kept with what it got. */
  function controlled<R extends HandlerRef>() {
    const calls: Array<{
      args: Parameters<Implementation<R>>[0];
      tools: Parameters<Implementation<R>>[1];
      resolve: (outcome: Awaited<ReturnType<Implementation<R>>>) => void;
      fail: (error: unknown) => void;
    }> = [];
    const implementation: Implementation<R> = (args, tools) =>
      new Promise((resolve, fail) => {
        calls.push({ args, tools, resolve, fail });
      });
    return { calls, implementation };
  }

  /** A target of `mic` (and `lamp`, given) whose openTrack is `implementation`, and the entries it logs. */
  function applyMic(mic: Mic, implementation: Implementation<OpenTrack>, config: FlowConfig = {}) {
    const entries: StateFlowLogEntry[] = [];
    const target = { mic: blank };
    applyFlow(target, [mic], (sm) => sm.addHandler(mic.live.handlers.openTrack, implementation), {
      logHandlers: [(entry) => entries.push(entry)],
      ...config,
    });
    return { target, entries };
  }

  // Log entries and a work's answer arrive on later microtasks; a timer turn is after all of them.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const variantOf = (instance: Props): string => String(stateVar(instance));
  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;

  describe("start", () => {
    it("a work starts once the step that entered its variant committed, with its builder's arguments and a signal that has not aborted", () => {
      const mic = defineMic();
      const seen: string[] = [];
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic(mic, (args, tools) => {
        seen.push(variantOf(target.mic));
        return implementation(args, tools);
      });

      expect(dispatch(target, open()).kind).toBe(ResultKind.OK);

      expect(seen).toEqual(["mic.live"]);
      expect(calls.map((call) => call.args)).toEqual([{ constraints: "default" }]);
      expect(calls[0].tools.signal).toBeInstanceOf(AbortSignal);
      expect(calls[0].tools.signal.aborted).toBe(false);
    });

    it("no work starts for a step another enter handler refuses, which commits nothing", () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const target = { mic: blank };
      applyFlow(target, [mic], (sm) => {
        sm.addHandler(mic.live.handlers.openTrack, implementation);
        sm.addEnterHandler(mic.live, () => HandlerResult.rejected("no device"));
      });

      expect(dispatch(target, open()).kind).toBe(ResultKind.Rejected);
      expect(variantOf(target.mic)).toBe("mic.off");
      expect(calls).toEqual([]);
    });

    it("no work starts for an initial instance or a start instance, which no step entered, nor for a later instance of the same variant", () => {
      const initial = defineState<Props>()
        .name("mic")
        .signals({ relabel })
        .variant("live", {
          initial: true,
          handlers: {
            openTrack: { on: "work", args: (m) => ({ constraints: m.constraints }), outcomes: { gotTrack: ok() } },
          },
        })
        .build();
      defineFlow(initial.live, { relabel: (m, { label }) => ({ ...m, label }) });
      const fromInitial = controlled<typeof initial.live.handlers.openTrack>();
      const first = { mic: blank };
      applyFlow(first, [initial], (sm) => sm.addHandler(initial.live.handlers.openTrack, fromInitial.implementation));
      dispatch(first, relabel({ label: "later" }));

      const mic = defineMic();
      const fromStart = controlled<OpenTrack>();
      const { target } = applyMic(mic, fromStart.implementation, { start: { mic: mic.live(blank) } });
      dispatch(target, relabel({ label: "later" }));

      expect(fromInitial.calls).toEqual([]);
      expect(fromStart.calls).toEqual([]);
    });
  });

  describe("the answer's step", () => {
    it("done() awaited inside the lock that started the work resolves once the answer's own step committed, and the variant's row of the outcome moves the node", async () => {
      const mic = defineMic();
      const box = DisposableBox.of(new Track());
      const { target, entries } = applyMic(mic, async (_args, { answer }) => answer.gotTrack({ track: box }));
      await using send = await lock(target);

      const opened = send(open());
      const done = await opened.done();

      expect(opened.kind).toBe(ResultKind.OK);
      expect(done.kind).toBe(ResultKind.OK);
      expect(variantOf(target.mic)).toBe("mic.streaming");
      expect(target.mic.track).toBe(box);
      expect(done.outcomesOf(mic.live.handlers.openTrack)).toEqual([
        {
          handler: "mic.live.openTrack",
          path: "mic",
          kind: "ok",
          name: "gotTrack",
          reason: undefined,
          data: { track: box },
        },
      ]);
      await tick();
      // The answer's step is an entry of its own, named by the handler and the outcome.
      expect(entries.map((entry) => entry.signal)).toEqual([String(open()), "mic.live.openTrack:gotTrack"]);
    });

    it("done()'s kind merges the kind of the answer's step: a row that refuses makes it Rejected, with the outcome's reason in its record", async () => {
      const mic = defineMic();
      const { target } = applyMic(mic, async (_args, { answer }) => answer.nothingAsked("no audio"));
      await using send = await lock(target);

      const done = await send(open()).done();

      expect(done.kind).toBe(ResultKind.Rejected);
      expect(done.message).toBe("nothing to open");
      expect(variantOf(target.mic)).toBe("mic.live");
      expect(done.outcomesOf(mic.live.handlers.openTrack)).toEqual([
        {
          handler: "mic.live.openTrack",
          path: "mic",
          kind: "ignored",
          name: "nothingAsked",
          reason: "no audio",
          data: undefined,
        },
      ]);
    });

    it("an outcome the variant has no row for changes nothing, and its step is Ignored", async () => {
      const mic = defineMic();
      const { target, entries } = applyMic(mic, async (_args, { answer }) => answer.alreadyOpen());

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
          .variant("live", {
            handlers: {
              openTrack: {
                on: "work",
                args: () => ({}),
                outcomes: { gotTrack: ok<{ track: DisposableBox<Track> }>() },
              },
            },
          })
          .build();
        defineFlow(mic.off, { open: (m) => mic.live(m) });
        defineFlow(mic.live, {}, { gotTrack: row });
        const track = new Track();
        const target = { mic: blank };
        applyFlow(target, [mic], (sm) =>
          sm.addHandler(mic.live.handlers.openTrack, async (_args, { answer }) =>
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

  describe("the lock", () => {
    it("the lock is free while the work runs: another lock's signal is taken by the variant", async () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic(mic, implementation);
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

    it("an answer while the lock that started the work holds a pending transition commits after that transition's end and before the lock's release", async () => {
      const mic = defineMic();
      const lamp = defineLamp();
      const { calls, implementation } = controlled<OpenTrack>();
      let warmUp: (result: HandlerResult) => void = () => {};
      const entries: StateFlowLogEntry[] = [];
      const target = { mic: blank, lamp: { n: 0 } };
      applyFlow(
        target,
        [mic, lamp],
        (sm) => {
          sm.addHandler(mic.live.handlers.openTrack, implementation);
          sm.addTransitionHandler(
            lamp.on,
            () =>
              new Promise((resolve) => {
                warmUp = resolve;
              }),
          );
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const send = await lock(target);
      const opened = send(open());
      const warming = send(warm());

      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();
      expect(variantOf(target.mic)).toBe("mic.live");

      warmUp(HandlerResult.ok());
      await warming.done();
      expect(variantOf(target.mic)).toBe("mic.streaming");
      expect((await opened.done()).kind).toBe(ResultKind.OK);
      await send[Symbol.asyncDispose]();
      await tick();

      expect(entries.map((entry) => [entry.signal, entry.transition])).toEqual([
        [String(open()), undefined],
        [String(warm()), "temp"],
        [String(warm()), "final"],
        ["mic.live.openTrack:gotTrack", undefined],
      ]);
    });

    it("an answer while no lock is held and nothing is pending commits at once, after a bare dispatch and after the starting lock's release alike", async () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic(mic, implementation);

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
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic(mic, implementation);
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
        "mic.live.openTrack:gotTrack",
      ]);
    });

    it("an answer while no lock is held and a transition a bare dispatch declared is pending commits as that transition's end drains its queue", async () => {
      const mic = defineMic();
      const lamp = defineLamp();
      const { calls, implementation } = controlled<OpenTrack>();
      let warmUp: (result: HandlerResult) => void = () => {};
      const target = { mic: blank, lamp: { n: 0 } };
      applyFlow(target, [mic, lamp], (sm) => {
        sm.addHandler(mic.live.handlers.openTrack, implementation);
        sm.addTransitionHandler(
          lamp.on,
          () =>
            new Promise((resolve) => {
              warmUp = resolve;
            }),
        );
      });
      dispatch(target, open());
      const warming = dispatch(target, warm());

      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      await tick();
      expect(variantOf(target.mic)).toBe("mic.live");

      warmUp(HandlerResult.ok());
      await warming.done();
      expect(variantOf(target.mic)).toBe("mic.streaming");
    });
  });

  describe("the lock of a queued send", () => {
    it("a work that a send queued behind its lock's pending transition started folds under that lock: done() awaited inside it resolves", async () => {
      const mic = defineMic();
      const lamp = defineLamp();
      const { calls, implementation } = controlled<OpenTrack>();
      let warmUp: (result: HandlerResult) => void = () => {};
      const target = { mic: blank, lamp: { n: 0 } };
      applyFlow(target, [mic, lamp], (sm) => {
        sm.addHandler(mic.live.handlers.openTrack, implementation);
        sm.addTransitionHandler(
          lamp.on,
          () =>
            new Promise((resolve) => {
              warmUp = resolve;
            }),
        );
      });
      await using send = await lock(target);
      send(warm());
      const opened = send(open());

      warmUp(HandlerResult.ok());
      await tick();
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(new Track()) }));
      const done = await opened.done();

      expect(variantOf(target.mic)).toBe("mic.streaming");
      expect(done.outcomesOf(mic.live.handlers.openTrack)).toMatchObject([{ kind: "ok", name: "gotTrack" }]);
    });
  });

  describe("the end of a work", () => {
    it("leaving the variant aborts the work as dropped (SF096); its late answer makes no step, its box is disposed once, and done() records it dropped", async () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic(mic, implementation);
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
        message: `mic left mic.live; its work mic.live.openTrack is dropped${suffix("SF096")}`,
      });
      expect(done.outcomesOf(mic.live.handlers.openTrack)).toEqual([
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

    it("removing the node from its parent's Items aborts its work as dropped likewise", async () => {
      const mic = defineMic();
      const add = defineSignal<{ key: string }>("add");
      const remove = defineSignal<{ key: string }>("remove");
      const room = defineState<{ mics: ReturnType<typeof mic.items> }>()
        .name("room")
        .signals({ add, remove })
        .variant("open", { initial: true })
        .build();
      defineFlow(room.open, {
        add: (r, { key }) => ({ ...r, mics: r.mics.with(key, mic.live(blank)) }),
        remove: (r, { key }) => ({ ...r, mics: r.mics.without(key) }),
      });
      const { calls, implementation } = controlled<OpenTrack>();
      const target = { room: { mics: mic.items() } };
      applyFlow(target, [room], (sm) => sm.addHandler(mic.live.handlers.openTrack, implementation));
      const added = dispatch(target, add({ key: "a" }));

      dispatch(target, remove({ key: "a" }));
      const done = await added.done();

      expect(calls[0].tools.signal.reason).toMatchObject({
        kind: "dropped",
        message: `room.mics[a] left mic.live; its work mic.live.openTrack is dropped${suffix("SF096")}`,
      });
      expect(done.outcomesOf(mic.live.handlers.openTrack)).toMatchObject([{ path: "room.mics[a]", kind: "dropped" }]);
    });

    it("an answer whose work ended while it waited for the lock is dropped at its turn (SF095), and its box is disposed", async () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target, entries } = applyMic(mic, implementation);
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

      expect((await opened.done()).outcomesOf(mic.live.handlers.openTrack)).toMatchObject([{ kind: "dropped" }]);
      expect(variantOf(target.mic)).toBe("mic.off");
      expect(track.disposed).toBe(1);
      expect(entries.at(-1)).toMatchObject({
        signal: "mic.live.openTrack:gotTrack",
        finalResult: "Ignored: mic.live.openTrack:gotTrack came after its work ended; the answer is dropped",
        finalResultData: { kind: "Ignored", code: "SF095" },
      });
    });

    it("another instance of the same variant keeps the work running, and its answer folds into the node as it is then", async () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic(mic, implementation);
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
      const mic = defineMic();
      const thrown = new Error("no device");
      const { target, entries } = applyMic(mic, () => {
        throw thrown;
      });
      const fromThrow = await dispatch(target, open()).done();

      const rejection = new Error("denied");
      const { calls, implementation } = controlled<OpenTrack>();
      const other = applyMic(mic, implementation);
      const opened = dispatch(other.target, open());
      calls[0].fail(rejection);
      const fromRejection = await opened.done();
      await tick();

      expect(fromThrow.kind).toBe(ResultKind.OK);
      expect(fromThrow.outcomesOf(mic.live.handlers.openTrack)).toEqual([
        { handler: "mic.live.openTrack", path: "mic", kind: "error", name: "error", reason: undefined, data: thrown },
      ]);
      expect(fromRejection.outcomesOf(mic.live.handlers.openTrack)).toMatchObject([{ kind: "error", data: rejection }]);
      expect([variantOf(target.mic), variantOf(other.target.mic)]).toEqual(["mic.live", "mic.live"]);
      expect(entries).toHaveLength(1);
    });

    it("disposeFlow aborts the work as disposed (SF046), done() records it dropped, and the late answer's box is disposed", async () => {
      const mic = defineMic();
      const { calls, implementation } = controlled<OpenTrack>();
      const { target } = applyMic(mic, implementation);
      const opened = dispatch(target, open());

      disposeFlow(target);
      const done = await opened.done();
      const track = new Track();
      calls[0].resolve(calls[0].tools.answer.gotTrack({ track: DisposableBox.of(track) }));
      await tick();

      expect(calls[0].tools.signal.reason).toMatchObject({ kind: "disposed", code: "SF046" });
      expect(done.outcomesOf(mic.live.handlers.openTrack)).toMatchObject([
        { kind: "dropped", reason: `flow disposed${suffix("SF046")}` },
      ]);
      expect(track.disposed).toBe(1);
    });
  });

  describe("disposeFlow while an answer waits its turn", () => {
    it("the box of an answer that waits behind another holder, or behind the starting lock's pending transition, is disposed", async () => {
      const mic = defineMic();
      const lamp = defineLamp();
      const behind = async (wait: (target: object) => Promise<unknown>) => {
        const { calls, implementation } = controlled<OpenTrack>();
        const target = { mic: blank, lamp: { n: 0 } };
        applyFlow(target, [mic, lamp], (sm) => {
          sm.addHandler(mic.live.handlers.openTrack, implementation);
          sm.addTransitionHandler(lamp.on, () => new Promise(() => {}));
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
  });

  describe("registration and types", () => {
    it("a second addHandler for one declared handler on one target throws (SF094)", () => {
      const mic = defineMic();
      const { implementation } = controlled<OpenTrack>();
      const register = () =>
        applyFlow({ mic: blank }, [mic], (sm) => {
          sm.addHandler(mic.live.handlers.openTrack, implementation);
          sm.addHandler(mic.live.handlers.openTrack, implementation);
        });

      expect(register).toThrow(StateFlowError);
      expect(register).toThrow(
        `mic.live.openTrack has an implementation already; a declared handler takes one per target${suffix("SF094")}`,
      );
    });

    it("one name given twice among a variant's named results and its works' outcomes throws (SF097)", () => {
      const twoWorks = () =>
        defineState<Props>()
          .name("mic")
          .variant("live", {
            handlers: {
              first: { on: "work", args: () => ({}), outcomes: { done: ok() } },
              second: { on: "work", args: () => ({}), outcomes: { done: rejected() } },
            },
          });
      const resultAndWork = () =>
        defineState<Props>()
          .name("mic")
          .variant("live", {
            results: { done: () => ({}) },
            handlers: { first: { on: "work", args: () => ({}), outcomes: { done: ok() } } },
          });
      const message = `live: done is declared twice among its named results and its handlers' outcomes${suffix("SF097")}`;

      expect(twoWorks).toThrow(message);
      expect(resultAndWork).toThrow(message);
    });

    it("a work's arguments, its outcomes and its records are typed from its declaration", () => {
      const mic = defineMic();
      type Tools = Parameters<Implementation<OpenTrack>>[1];
      const records = (result: Result) => result.outcomesOf(mic.live.handlers.openTrack);
      type OpenTrackRecord = ReturnType<typeof records>[number];

      expectTypeOf(mic.live.handlers.openTrack.id).toEqualTypeOf<"mic.live.openTrack">();
      expectTypeOf<Parameters<Implementation<OpenTrack>>[0]>().toEqualTypeOf<{ constraints: string }>();
      expectTypeOf<Parameters<Tools["answer"]["gotTrack"]>>().toEqualTypeOf<
        [data: { track: DisposableBox<Track> }, reason?: string]
      >();
      expectTypeOf<Parameters<Tools["answer"]["nothingAsked"]>>().toEqualTypeOf<[reason?: string]>();
      expectTypeOf<Extract<OpenTrackRecord, { name: "gotTrack" }>["data"]>().toEqualTypeOf<{
        track: DisposableBox<Track>;
      }>();
      expectTypeOf<OpenTrackRecord["name"]>().toEqualTypeOf<
        "gotTrack" | "nothingAsked" | "alreadyOpen" | "refused" | "error" | "dropped"
      >();
    });

    it("the compile fixture fails exactly on its marked lines: a misspelled ref, a ref written by hand, an undeclared argument or outcome, wrong data, and a missing row for an outcome with data or a refusal", () => {
      const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
      const file = join(repo, "src/.tests/fixtures/work-typing.ts");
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
