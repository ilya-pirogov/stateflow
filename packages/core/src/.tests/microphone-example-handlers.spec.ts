import { describe, expect, it } from "vitest";

import { Microphone } from "../../examples/microphone/microphone";
import { type Browser, microphoneHandlers } from "../../examples/microphone/microphone.handlers";
import type { AudioConstraints, AudioTrack } from "../../examples/microphone/microphone.state";
import { isIn, settled } from "..";

/** The microphone's real handlers, on a fake browser. */
describe("the microphone example, on its real handlers", () => {
  /** A browser's track that counts how often it was stopped and its echo canceller reset; `canceller` false gives it
   * none. */
  class FakeTrack implements AudioTrack {
    enabled = true;
    readyState: "live" | "ended" = "live";
    onended: (() => void) | null = null;
    stops = 0;
    readonly echoCanceller: { resets: number; reset(): void } | null;

    constructor(canceller = true) {
      this.echoCanceller = canceller
        ? {
            resets: 0,
            reset() {
              this.resets += 1;
            },
          }
        : null;
    }

    stop(): void {
      this.stops += 1;
    }

    /** The browser ends the track, as when the device is unplugged. */
    end(): void {
      this.readyState = "ended";
      this.onended?.();
    }
  }

  /**
   * A browser whose getUserMedia answers each call with the next of `answers`: a track, the name of a refusal, or a
   * promise of a track, for an answer the test gives later.
   */
  function fakeBrowser(...answers: Array<FakeTrack | string | Promise<FakeTrack>>) {
    const asked: AudioConstraints[] = [];
    const browser: Browser = {
      getUserMedia: async ({ audio }) => {
        asked.push(audio);
        const answer = await answers[asked.length - 1];
        if (typeof answer === "string") {
          throw Object.assign(new Error(answer), { name: answer });
        }
        return { getAudioTracks: () => [answer] };
      },
    };
    return { browser, asked };
  }

  it("opens the stream from the constraints, turns its sound off, resets its echo canceller, and stops it on close", async () => {
    const track = new FakeTrack();
    const { browser, asked } = fakeBrowser(track);
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open({ deviceId: "usb" })).toBe("gotStream");
    expect(asked).toEqual([{ deviceId: "usb" }]);

    await mic.setEnabled(false);
    expect(track.enabled).toBe(false);

    expect(await mic.resetEcho()).toBe(true);
    expect(track.echoCanceller?.resets).toBe(1);

    await mic.close();
    expect(track.stops).toBe(1);
  });

  it("opens the stream from the browser's defaults when the device cannot meet the constraints", async () => {
    const { browser, asked } = fakeBrowser("OverconstrainedError", new FakeTrack());
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open({ deviceId: "gone" })).toBe("gotFallbackStream");
    expect(asked).toEqual([{ deviceId: "gone" }, true]);
    expect(mic.microphone.fallback).toBe(true);
  });

  it("fails with the name of the browser's refusal of its defaults, once the device could not meet the constraints", async () => {
    const { browser, asked } = fakeBrowser("OverconstrainedError", "NotAllowedError");
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open({ deviceId: "gone" })).toBe("refused");
    expect(asked).toEqual([{ deviceId: "gone" }, true]);
    expect(mic.microphone.error).toBe("NotAllowedError");
  });

  it("asks the browser nothing for no audio", async () => {
    const { browser, asked } = fakeBrowser();
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open(false)).toBe("nothingAsked");
    expect(asked).toEqual([]);
  });

  it("fails with the name of the browser's refusal", async () => {
    const { browser } = fakeBrowser("NotAllowedError");
    const mic = new Microphone(microphoneHandlers(browser));

    expect(await mic.open(true)).toBe("refused");
    expect(mic.microphone.error).toBe("NotAllowedError");
  });

  it("stops a stream the browser opened after the app closed the microphone", async () => {
    const track = new FakeTrack();
    let land = (_track: FakeTrack) => {};
    const mic = new Microphone(microphoneHandlers(fakeBrowser(new Promise((resolve) => (land = resolve))).browser));

    const opening = mic.open(true);
    await mic.close();
    land(track);

    expect(await opening).toBe("dropped");
    await settled(mic);
    expect(track.stops).toBe(1);
  });

  it("gives a stream that lands after setEnabled the sound the app asked for", async () => {
    const track = new FakeTrack();
    let land = (_track: FakeTrack) => {};
    const mic = new Microphone(microphoneHandlers(fakeBrowser(new Promise((resolve) => (land = resolve))).browser));

    const opening = mic.open(true);
    await mic.setEnabled(false);
    land(track);
    await opening;

    expect(track.enabled).toBe(false);
  });

  it("leaves an ended track alone when the app turns its sound off; the microphone stays live", async () => {
    const track = new FakeTrack();
    const mic = new Microphone(microphoneHandlers(fakeBrowser(track).browser));
    await mic.open(true);

    track.readyState = "ended";
    await mic.setEnabled(false);
    expect(track.enabled).toBe(true);
    expect(isIn(mic.microphone, "live")).toBe(true);
  });

  it("answers false when the track has no echo canceller", async () => {
    const mic = new Microphone(microphoneHandlers(fakeBrowser(new FakeTrack(false)).browser));
    await mic.open(true);

    expect(await mic.resetEcho()).toBe(false);
  });

  it("fails when the browser ends the track", async () => {
    const track = new FakeTrack();
    const mic = new Microphone(microphoneHandlers(fakeBrowser(track).browser));
    await mic.open(true);

    track.end();
    await settled(mic);
    expect(isIn(mic.microphone, "failed")).toBe(true);
    expect(mic.microphone.error).toBe("the track ended");
  });

  it("stays live when the browser reports the end of a stream the microphone no longer holds", async () => {
    const [first, second] = [new FakeTrack(), new FakeTrack()];
    const mic = new Microphone(microphoneHandlers(fakeBrowser(first, second).browser));
    await mic.open(true);
    await mic.close();
    await mic.open(true);

    first.end();
    await settled(mic);
    expect(isIn(mic.microphone, "live")).toBe(true);
  });
});
