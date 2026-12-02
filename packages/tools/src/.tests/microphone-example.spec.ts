import { isIn, lock, ResultKind, settled } from "@state-flow/core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Microphone } from "../../../core/examples/microphone/microphone";
import {
  microphoneFacts,
  microphoneLive,
  microphoneSignals,
  microphoneState,
  type OpenStream,
} from "../../../core/examples/microphone/microphone.state";
import { dummies, recordEvents, standInBox } from "..";

/**
 * The microphone's logic before any of its handlers is written: it registers none, and its dummies stand in for all
 * three. Each case scripts only the answers it is about. Unscripted, a handler that runs inside its step (applyEnabled,
 * resetCanceller) does nothing and the step goes on; openStream, a background handler, waits until the case answers
 * its call. A dummy answers what its script says, so these cases cannot notice a real handler that answers otherwise:
 * the handlers' own test, on a fake browser, does (microphone-example-handlers.spec.ts in core).
 */
describe("the microphone, on its dummies", () => {
  const { openStream, applyEnabled, resetCanceller } = microphoneLive;
  const { opened, failed } = microphoneState.events;

  it("got a stream: the microphone holds it, the app hears it opened, and closing stops it", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));

    expect(await mic.open({ deviceId: "usb" })).toBe("gotStream");
    expect(world.calls(openStream)).toEqual([{ constraints: { deviceId: "usb" } }]);
    expect(mic.microphone).toMatchObject({ stream, fallback: false });

    await mic.close();
    expect(isIn(mic.microphone, "off")).toBe(true);
    expect(stream.deref().disposals).toBe(1);
    await settled(mic);
    expect(heard).toEqual([["microphone.opened", { fallback: false }]]);
  });

  it("got a stream from the browser's defaults: the microphone and the app's event say so", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotFallbackStream({ stream }));

    expect(await mic.open({ deviceId: "gone" })).toBe("gotFallbackStream");
    expect(mic.microphone).toMatchObject({ stream, fallback: true });
    await settled(mic);
    expect(heard).toEqual([["microphone.opened", { fallback: true }]]);
  });

  it("nothing asked: the microphone goes back to off", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    world.answer(openStream, (_args, answer) => answer.nothingAsked());

    expect(await mic.open(false)).toBe("nothingAsked");
    expect(world.calls(openStream)).toEqual([{ constraints: false }]);
    expect(isIn(mic.microphone, "off")).toBe(true);
  });

  it("the browser refused: the microphone fails with the refusal's name, and the app hears it", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    world.answer(openStream, (_args, answer) => answer.refused({ name: "NotAllowedError" }));

    expect(await mic.open(true)).toBe("refused");
    expect(isIn(mic.microphone, "failed")).toBe(true);
    expect(mic.microphone.error).toBe("NotAllowedError");
    await settled(mic);
    expect(heard).toEqual([["microphone.failed", { error: "NotAllowedError" }]]);
  });

  it("a second open while live has no row there, so it rejects and the microphone keeps its stream", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));
    await mic.open(true);

    await expect(mic.open({ deviceId: "usb" })).rejects.toThrow("no reducer for open in microphone.live");
    expect(world.calls(openStream)).toEqual([{ constraints: true }]);
    expect(mic.microphone.stream).toBe(stream);
  });

  it("openStream threw: open rejects with what it threw, and the microphone stays live without a stream", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const thrown = new Error("no media devices");
    world.answer(openStream, () => {
      throw thrown;
    });

    await expect(mic.open(true)).rejects.toBe(thrown);
    expect(isIn(mic.microphone, "live")).toBe(true);
    expect(mic.microphone.stream).toBe(null);
  });

  it("open resolves, by its type, to the name of an outcome of openStream or to dropped, never to error, which it throws", () => {
    expectTypeOf<Awaited<ReturnType<Microphone["open"]>>>().toEqualTypeOf<
      "gotStream" | "gotFallbackStream" | "nothingAsked" | "refused" | "dropped"
    >();
  });

  it("the browser answers after the app closed the microphone: the answer is dropped and its stream stopped", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");

    const opening = mic.open(true);
    await mic.close();
    expect(await opening).toBe("dropped");

    const [call] = world.pending(openStream);
    call.resolve((answer) => answer.gotStream({ stream }));
    await settled(mic);
    expect(isIn(mic.microphone, "off")).toBe(true);
    expect(stream.deref().disposals).toBe(1);
  });

  it("the browser ends the stream the microphone holds: it fails; the end of a stream it no longer holds changes nothing", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const heard = recordEvents(mic, opened, failed);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));
    await mic.open(true);

    // The world reports the end as the real openStream's track will: under the microphone's lock.
    {
      await using send = await lock(mic);
      send(microphoneFacts.streamEnded({ stream: standInBox<OpenStream>("an earlier stream") }));
      expect(mic.microphone.stream).toBe(stream);
      send(microphoneFacts.streamEnded({ stream }));
    }

    expect(isIn(mic.microphone, "failed")).toBe(true);
    expect(mic.microphone.error).toBe("the track ended");
    expect(stream.deref().disposals).toBe(1);
    await settled(mic);
    expect(heard).toEqual([
      ["microphone.opened", { fallback: false }],
      ["microphone.failed", { error: "the track ended" }],
    ]);
  });

  it("the sound: kept while off, applied when the stream lands and whenever it changes after", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");

    await mic.setEnabled(false);
    // Entering live runs no update handler, so nothing is applied until live's arguments change: here the app's sound
    // while the stream has not landed, then the stream.
    const opening = mic.open(true);
    await mic.setEnabled(true);
    const [call] = world.pending(openStream);
    call.resolve((answer) => answer.gotStream({ stream }));
    await opening;
    await mic.setEnabled(false);
    // The same value again changes no argument, so nothing is applied.
    await mic.setEnabled(false);

    expect(world.calls(applyEnabled)).toEqual([
      { stream: null, enabled: true },
      { stream, enabled: true },
      { stream, enabled: false },
    ]);
  });

  it("an ended track: setEnabled changes only what the app wants, and the microphone stays live until the browser reports the end", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));
    world.answer(applyEnabled, (_args, answer) => answer.ended());
    await mic.open(true);

    await mic.setEnabled(false);
    expect(world.calls(applyEnabled)).toEqual([
      { stream, enabled: true },
      { stream, enabled: false },
    ]);
    expect(isIn(mic.microphone, "live")).toBe(true);
    expect(mic.microphone).toMatchObject({ stream, enabled: false });
  });

  it("the echo reset: the canceller is told with the open stream, and a device without one makes it answer false", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    const stream = standInBox<OpenStream>("stream");
    world.answer(openStream, (_args, answer) => answer.gotStream({ stream }));
    await mic.open(true);
    const before = mic.microphone;

    world.answer(resetCanceller, (_args, answer) => answer.reset());
    expect(await mic.resetEcho()).toBe(true);
    world.answer(resetCanceller, (_args, answer) => answer.noCanceller());
    expect(await mic.resetEcho()).toBe(false);
    // resetEcho answers a boolean, so the refusal's kind and reason are read on a send of its own.
    {
      await using send = await lock(mic);
      const refused = send(microphoneSignals.resetEcho());
      expect([refused.kind, refused.message]).toEqual([ResultKind.Rejected, "the device has no echo canceller"]);
    }

    expect(world.calls(resetCanceller)).toEqual([{ stream }, { stream }, { stream }]);
    expect(mic.microphone).toBe(before);
  });

  it("resetEcho answers false while no stream is open: off has no row for it, and live ignores it until the stream lands", async () => {
    const mic = new Microphone(() => {});
    using world = dummies(mic);
    expect(await mic.resetEcho()).toBe(false);

    const opening = mic.open(true);
    expect(await mic.resetEcho()).toBe(false);
    expect(world.calls(resetCanceller)).toEqual([]);
    // Closing ends the open that still waits for the browser.
    await mic.close();
    await opening;
  });
});
