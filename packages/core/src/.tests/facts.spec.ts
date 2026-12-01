import { describe, expect, expectTypeOf, it } from "vitest";

import {
  applyFlow,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  listStates,
  ok,
  ResultKind,
  type StateFlowLogEntry,
  StateResult,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * Facts: what the world reports, beside the signals the application sends. A state lists the facts it takes with
 * `.facts()`, and a variant's rows for them go under `facts` in defineFlow's grouped form, `{ signals, facts, outcomes }`,
 * where `outcomes` holds every other row: its handlers' outcomes, FAILURE and other states' outcomes. The engine
 * reduces a fact as a signal; the log entry of a step names the kind of its message. Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("facts", () => {
  const open = defineSignal("open");
  const trackEnded = defineFact<{ reason: string }>("trackEnded");

  type Props = { label: string; reason: string | null };
  const blank: Props = { label: "", reason: null };

  /** A microphone: open makes it live, whose background handler openTrack answers gotTrack, which its row under
   * outcomes takes to streaming; the fact trackEnded takes a live or streaming microphone to failed. */
  function defineMic() {
    const mic = defineState<Props>()
      .name("mic")
      .signals({ open })
      .facts({ trackEnded })
      .variant("off", { initial: true })
      .variant("live", {
        handlers: {
          openTrack: { on: "background", args: () => ({}), outcomes: { gotTrack: ok<{ label: string }>() } },
        },
      })
      .variant("streaming")
      .variant("failed")
      .build();
    const ended = (m: Props, { reason }: { reason: string }) => mic.failed({ ...m, reason });
    defineFlow(mic.off, { signals: { open: (m) => mic.live(m) } });
    defineFlow(mic.live, {
      facts: { trackEnded: ended },
      outcomes: { gotTrack: (m, { label }) => mic.streaming({ ...m, label }) },
    });
    defineFlow(mic.streaming, { facts: { trackEnded: ended } });
    defineFlow(mic.failed, {});
    return mic;
  }
  type Mic = ReturnType<typeof defineMic>;

  /** A target of `mic` whose openTrack answers gotTrack with `label`, and the entries it logs. */
  function applyMic(mic: Mic, label = "usb") {
    const entries: StateFlowLogEntry[] = [];
    const target = { mic: blank };
    applyFlow(
      target,
      [mic],
      (sm) => sm.addHandler(mic.live.handlers.openTrack, async (_args, { answer }) => answer.gotTrack({ label })),
      { logHandlers: [(entry) => entries.push(entry)] },
    );
    return { target, entries };
  }

  // Log entries and a background handler's answer arrive on later microtasks; a timer turn is after all of them.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("a fact is reduced as a signal: the row under facts of the node's variant decides its step, with the fact's payload, and a variant with no row for it ignores it", async () => {
    const mic = defineMic();
    const { target } = applyMic(mic);

    const early = dispatch(target, trackEnded({ reason: "unplugged" }));
    await dispatch(target, open()).done();
    const ended = dispatch(target, trackEnded({ reason: "unplugged" }));

    expect([early.kind, early.message]).toEqual([ResultKind.Ignored, "no reducer for trackEnded in mic.off"]);
    expect(ended.kind).toBe(ResultKind.OK);
    expect(String(stateVar(target.mic))).toBe("mic.failed");
    expect(target.mic.reason).toBe("unplugged");
  });

  it("a row under facts takes the fact's payload as its type", () => {
    const mic = defineState<Props>().name("mic").facts({ trackEnded }).variant("live", { initial: true }).build();

    defineFlow(mic.live, {
      facts: {
        trackEnded: (m, fact) => {
          expectTypeOf(fact.reason).toEqualTypeOf<string>();
          return { ...m, reason: fact.reason };
        },
      },
    });
  });

  it("a row under signals named as a fact gives way to the row under facts: one row of a name runs, and listStates lists it among the facts", () => {
    const mic = defineState<Props>()
      .name("mic")
      .signals({ open })
      .facts({ trackEnded })
      .variant("live", { initial: true })
      .build();
    const ran: string[] = [];
    // Held in a variable, the rows get no check for a name the group does not take.
    const signalRows = {
      open: (m: Props) => m,
      trackEnded: (m: Props) => {
        ran.push("under signals");
        return m;
      },
    };
    defineFlow(mic.live, {
      signals: signalRows,
      facts: {
        trackEnded: (m) => {
          ran.push("under facts");
          return m;
        },
      },
    });
    const target = { mic: blank };
    applyFlow(target, [mic], () => {});

    dispatch(target, trackEnded({ reason: "unplugged" }));

    expect(ran).toEqual(["under facts"]);
    expect(listStates([mic])[0].variants[0]).toMatchObject({ signals: ["open"], facts: ["trackEnded"] });
  });

  it("a background handler's outcome is decided by the variant's row of its name under outcomes, which may move the node", async () => {
    const mic = defineMic();
    const { target } = applyMic(mic, "headset");

    const done = await dispatch(target, open()).done();

    expect(done.kind).toBe(ResultKind.OK);
    expect(String(stateVar(target.mic))).toBe("mic.streaming");
    expect(target.mic.label).toBe("headset");
  });

  it("each log entry names the kind of its message: signal for a signal, outcome for a background handler's answer, fact for a fact", async () => {
    const mic = defineMic();
    const { target, entries } = applyMic(mic);

    await dispatch(target, open()).done();
    dispatch(target, trackEnded({ reason: "unplugged" }));
    await tick();

    expect(entries.map((entry) => [entry.signal, entry.messageKind])).toEqual([
      ["open{}", "signal"],
      ["mic.live.openTrack:gotTrack{label=usb}", "outcome"],
      ["trackEnded{reason=unplugged}", "fact"],
    ]);
  });

  it("a transition a fact declares logs its end, as its start, as of kind fact", async () => {
    const go = defineFact("go");
    const job = defineState<{ n: number }>()
      .name("job")
      .facts({ go })
      .variant("idle", { initial: true })
      .variant("running", { transitional: true })
      .variant("done", {
        async: true,
        handlers: { load: { on: "transition", args: () => ({}), outcomes: { loaded: ok() } } },
      })
      .variant("failed")
      .build();
    defineFlow(job.idle, { facts: { go: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)) } });
    defineFlow(job.running, {});
    defineFlow(job.done, {});
    defineFlow(job.failed, {});
    const entries: StateFlowLogEntry[] = [];
    const target = { job: { n: 0 } };
    applyFlow(
      target,
      [job],
      (sm) => sm.addHandler(job.done.handlers.load, async (_args, { answer }) => answer.loaded()),
      {
        logHandlers: [(entry) => entries.push(entry)],
      },
    );

    await dispatch(target, go()).done();
    await tick();

    expect(entries.map((entry) => [entry.signal, entry.transition, entry.messageKind])).toEqual([
      ["go{}", "temp", "fact"],
      ["go{}", "final", "fact"],
    ]);
  });

  it("build() refuses a fact listed under a key that is not its name: rows are keyed by the fact's name (SF092)", () => {
    const build = () =>
      defineState<Props>().name("mic").facts({ ended: trackEnded }).variant("live", { initial: true }).build();

    expect(build).toThrow(
      "mic: the fact trackEnded is listed under the key ended; a reducer keyed ended would never run" +
        ` [SF092] ${errorCodes.SF092.fix}`,
    );
  });

  it("a state may take a signal named signals: defineFlow takes its row under signals", () => {
    const named = defineSignal("signals");
    const panel = defineState<{ n: number }>()
      .name("panel")
      .signals({ signals: named })
      .variant("a", { initial: true })
      .variant("b")
      .build();
    defineFlow(panel.a, { signals: { signals: (p) => panel.b({ n: p.n + 1 }) } });
    defineFlow(panel.b, { signals: { signals: (p) => panel.a({ n: p.n + 1 }) } });
    const target = { panel: { n: 0 } };
    applyFlow(target, [panel], () => {});

    dispatch(target, named());
    const there = String(target.panel);
    dispatch(target, named());

    expect([there, String(target.panel)]).toEqual(["panel.b(n=1)", "panel.a(n=2)"]);
  });
});
