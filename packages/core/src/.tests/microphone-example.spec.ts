import { describe, expect, it } from "vitest";

import { Microphone } from "../../examples/microphone/microphone";
import {
  type AudioTrack,
  microphoneFacts,
  microphoneSignals,
  microphoneState,
  OpenStream,
} from "../../examples/microphone/microphone.state";
import {
  DisposableBox,
  type HandlerRef,
  type Implementation,
  isIn,
  listen,
  lock,
  ResultKind,
  replaceHandlers,
  settled,
} from "..";

/**
 * The microphone's logic, with no real handler: every handler is a stand-in that answers as the test says, and the
 * microphone gets no handlers of its own.
 */
describe("the microphone example, on stand-ins", () => {
  const { openStream, applyEnabled, resetCanceller } = microphoneState.live.handlers;

  /** How each of the microphone's handlers answers in a test, typed by its declaration. */
  type Script = {
    openStream: Implementation<typeof openStream>;
    applyEnabled: Implementation<typeof applyEnabled>;
    resetCanceller: Implementation<typeof resetCanceller>;
  };

  /** What the stand-ins answer unless a test says otherwise: as the real handlers answer a track that is live. */
  const usual: Omit<Script, "openStream"> = {
    applyEnabled: ({ stream }, { answer }) => (stream === null ? answer.noStream() : answer.applied()),
    resetCanceller: (_args, { answer }) => answer.reset(),
  };

  /**
   * A microphone whose handlers answer as `script` says, and the arguments each was called with. The engine calls one
   * stand-in for every handler, with untyped arguments and tools, so each goes to its script entry through a cast.
   */
  function microphoneOn(script: Pick<Script, "openStream"> & Partial<Script>) {
    const answers = { ...usual, ...script };
    const calls: Array<[string, object]> = [];
    const mic = new Microphone(() => {});
    // `any`: one record holds the implementations of three different declarations.
    const byId: Record<string, Implementation<any>> = {
      [openStream.id]: answers.openStream,
      [applyEnabled.id]: answers.applyEnabled,
      [resetCanceller.id]: answers.resetCanceller,
    };
    replaceHandlers(mic, (handler) => (args, tools) => {
      calls.push([handler.id, args]);
      return byId[handler.id](args, tools as never);
    });
    const callsOf = (handler: HandlerRef) => calls.filter(([id]) => id === handler.id).map(([, args]) => args);
    return { mic, callsOf };
  }

  /** A browser's track that counts how often it was stopped. */
  function fakeTrack() {
    return {
      enabled: true,
      readyState: "live",
      onended: null,
      echoCanceller: null,
      stops: 0,
      stop() {
        this.stops += 1;
      },
    } satisfies AudioTrack & { stops: number };
  }

  /** What the microphone heard of its events. They are delivered on a later turn, so a test reads them after
   * settled(). */
  function eventsOf(mic: Microphone) {
    const heard: unknown[] = [];
    listen(mic, microphoneState.events.opened, (payload) => heard.push(["opened", payload]));
    listen(mic, microphoneState.events.failed, (payload) => heard.push(["failed", payload]));
    return heard;
  }

  it("ok, got a stream: the microphone holds it, its sound is applied once, and closing stops it", async () => {
    const track = fakeTrack();
    const stream = DisposableBox.of(new OpenStream(track));
    const { mic, callsOf } = microphoneOn({ openStream: async (_args, { answer }) => answer.gotStream({ stream }) });
    const heard = eventsOf(mic);

    expect(await mic.open({ deviceId: "usb" })).toBe("gotStream");
    expect(callsOf(openStream)).toEqual([{ constraints: { deviceId: "usb" } }]);
    expect(isIn(mic.microphone, "live")).toBe(true);
    expect(mic.microphone.stream).toBe(stream);
    expect(mic.microphone.fallback).toBe(false);

    // The landing changed the stream; turning on what is on already changes neither argument.
    await mic.setEnabled(true);
    expect(callsOf(applyEnabled)).toEqual([{ stream, enabled: true }]);

    await mic.close();
    expect(isIn(mic.microphone, "off")).toBe(true);
    expect(track.stops).toBe(1);
    await settled(mic);
    expect(heard).toEqual([["opened", { fallback: false }]]);
  });

  it("ok, got a stream with the fallback constraints: the microphone says so", async () => {
    const stream = DisposableBox.of(new OpenStream(fakeTrack()));
    const { mic } = microphoneOn({
      openStream: async (_args, { answer }) => answer.gotFallbackStream({ stream }),
    });
    const heard = eventsOf(mic);

    expect(await mic.open({ deviceId: "usb" })).toBe("gotFallbackStream");
    expect(mic.microphone.fallback).toBe(true);
    await settled(mic);
    expect(heard).toEqual([["opened", { fallback: true }]]);
  });

  it("ignored, nothing asked: the microphone goes back to off", async () => {
    const { mic, callsOf } = microphoneOn({ openStream: async (_args, { answer }) => answer.nothingAsked() });

    expect(await mic.open(false)).toBe("nothingAsked");
    expect(callsOf(openStream)).toEqual([{ constraints: false }]);
    expect(isIn(mic.microphone, "off")).toBe(true);
  });

  it("rejected, the browser refused: the microphone fails with the refusal's name", async () => {
    const { mic } = microphoneOn({
      openStream: async (_args, { answer }) => answer.refused({ name: "NotAllowedError" }),
    });
    const heard = eventsOf(mic);

    expect(await mic.open(true)).toBe("refused");
    expect(isIn(mic.microphone, "failed")).toBe(true);
    expect(mic.microphone.error).toBe("NotAllowedError");
    await settled(mic);
    expect(heard).toEqual([["failed", { error: "NotAllowedError" }]]);
  });

  it("a second open while live has no row there, so it rejects and the microphone keeps its stream", async () => {
    const stream = DisposableBox.of(new OpenStream(fakeTrack()));
    const { mic, callsOf } = microphoneOn({ openStream: async (_args, { answer }) => answer.gotStream({ stream }) });
    await mic.open(true);

    await expect(mic.open({ deviceId: "usb" })).rejects.toThrow();
    expect(callsOf(openStream)).toEqual([{ constraints: true }]);
    expect(mic.microphone.stream).toBe(stream);
  });

  it("open rejects with what openStream threw, and the microphone stays live without a stream", async () => {
    const thrown = new Error("no media devices");
    const { mic } = microphoneOn({
      openStream: async () => {
        throw thrown;
      },
    });

    await expect(mic.open(true)).rejects.toBe(thrown);
    expect(isIn(mic.microphone, "live")).toBe(true);
    expect(mic.microphone.stream).toBe(null);
  });

  it("a late answer after the app closed the microphone is dropped, and its stream stopped", async () => {
    const track = fakeTrack();
    let answerLate = () => {};
    const { mic } = microphoneOn({
      openStream: (_args, { answer }) =>
        new Promise((resolve) => {
          answerLate = () => resolve(answer.gotStream({ stream: DisposableBox.of(new OpenStream(track)) }));
        }),
    });

    const opening = mic.open(true);
    await mic.close();
    expect(await opening).toBe("dropped");

    answerLate();
    await settled(mic);
    expect(isIn(mic.microphone, "off")).toBe(true);
    expect(track.stops).toBe(1);
  });

  it("setEnabled before the stream landed: nothing to apply yet, and the stream that lands gets the sound", async () => {
    const stream = DisposableBox.of(new OpenStream(fakeTrack()));
    let land = () => {};
    const { mic, callsOf } = microphoneOn({
      openStream: (_args, { answer }) =>
        new Promise((resolve) => {
          land = () => resolve(answer.gotStream({ stream }));
        }),
    });

    const opening = mic.open(true);
    await mic.setEnabled(false);
    land();
    await opening;

    expect(callsOf(applyEnabled)).toEqual([
      { stream: null, enabled: false },
      { stream, enabled: false },
    ]);
    expect(mic.microphone).toMatchObject({ stream, enabled: false });
  });

  it("an ended track: setEnabled changes only what the app wants, and the microphone stays live until the browser reports the end", async () => {
    const stream = DisposableBox.of(new OpenStream(fakeTrack()));
    const { mic, callsOf } = microphoneOn({
      openStream: async (_args, { answer }) => answer.gotStream({ stream }),
      applyEnabled: ({ stream }, { answer }) => (stream === null ? answer.noStream() : answer.ended()),
    });
    await mic.open(true);

    await mic.setEnabled(false);
    expect(callsOf(applyEnabled)).toEqual([
      { stream, enabled: true },
      { stream, enabled: false },
    ]);
    expect(isIn(mic.microphone, "live")).toBe(true);
    expect(mic.microphone).toMatchObject({ stream, enabled: false });
  });

  it("the call: the echo canceller is reset and the microphone does not change; without one, the call refuses its step", async () => {
    const stream = DisposableBox.of(new OpenStream(fakeTrack()));
    let canceller = true;
    const { mic, callsOf } = microphoneOn({
      openStream: async (_args, { answer }) => answer.gotStream({ stream }),
      resetCanceller: (_args, { answer }) => (canceller ? answer.reset() : answer.noCanceller()),
    });
    await mic.open(true);
    const before = mic.microphone;

    expect(await mic.resetEcho()).toBe(true);
    canceller = false;
    expect(await mic.resetEcho()).toBe(false);
    // resetEcho answers a boolean, so the refusal's kind and reason are read on a send of its own.
    {
      await using send = await lock(mic);
      const refused = send(microphoneSignals.resetEcho());
      expect([refused.kind, refused.message]).toEqual([ResultKind.Rejected, "the device has no echo canceller"]);
    }
    expect(callsOf(resetCanceller)).toEqual([{ stream }, { stream }, { stream }]);
    expect(mic.microphone).toBe(before);
  });

  it("resetEcho answers false while no stream is open: off has no row for it, and live ignores it until the stream lands", async () => {
    let land = () => {};
    const { mic, callsOf } = microphoneOn({
      openStream: (_args, { answer }) =>
        new Promise((resolve) => {
          land = () => resolve(answer.gotStream({ stream: DisposableBox.of(new OpenStream(fakeTrack())) }));
        }),
    });
    expect(await mic.resetEcho()).toBe(false);

    const opening = mic.open(true);
    expect(await mic.resetEcho()).toBe(false);
    expect(callsOf(resetCanceller)).toEqual([]);
    land();
    await opening;
  });

  it("the fact: the browser ended the track of the stream the microphone holds, so it fails; another stream's end changes nothing", async () => {
    const track = fakeTrack();
    const stream = DisposableBox.of(new OpenStream(track));
    const { mic } = microphoneOn({ openStream: async (_args, { answer }) => answer.gotStream({ stream }) });
    const heard = eventsOf(mic);
    await mic.open(true);

    {
      await using send = await lock(mic);
      send(microphoneFacts.streamEnded({ stream: DisposableBox.of(new OpenStream(fakeTrack())) }));
      expect(isIn(mic.microphone, "live")).toBe(true);
      send(microphoneFacts.streamEnded({ stream }));
    }

    expect(isIn(mic.microphone, "failed")).toBe(true);
    expect(mic.microphone.error).toBe("the track ended");
    expect(track.stops).toBe(1);
    await settled(mic);
    expect(heard).toEqual([
      ["opened", { fallback: false }],
      ["failed", { error: "the track ended" }],
    ]);
  });
});
