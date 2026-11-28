import { DisposableBox, lock, type StateManager } from "../../src";
import type { Microphone } from "./microphone";
import {
  type AudioConstraints,
  type AudioTrack,
  microphoneFacts,
  microphoneState,
  OpenStream,
} from "./microphone.state";

/** The browser, as much of it as the microphone needs. */
export interface Browser {
  /** Opens a stream with one audio track; rejects with an error whose name says why (see the handlers below). */
  getUserMedia(constraints: { audio: AudioConstraints }): Promise<{ getAudioTracks(): AudioTrack[] }>;
}

/** The microphone's handlers on `browser`: `new Microphone(microphoneHandlers(navigator.mediaDevices))`. */
export function microphoneHandlers(browser: Browser) {
  return (sm: StateManager, mic: Microphone): void => {
    // live, entered: the browser opens the stream from the constraints, or from its defaults when the device cannot
    // meet them (it then rejects with an OverconstrainedError)
    sm.addHandler(microphoneState.live.handlers.openStream, async ({ constraints }, { answer }) => {
      if (constraints === false) {
        return answer.nothingAsked();
      }

      try {
        return answer.gotStream({ stream: held(await browser.getUserMedia({ audio: constraints })) });
      } catch (error) {
        if (nameOf(error) !== "OverconstrainedError") {
          return answer.refused({ name: nameOf(error) });
        }
      }

      try {
        return answer.gotFallbackStream({ stream: held(await browser.getUserMedia({ audio: true })) });
      } catch (error) {
        return answer.refused({ name: nameOf(error) });
      }
    });

    // live, changed: the track sends sound or not
    sm.addHandler(microphoneState.live.handlers.applyEnabled, ({ stream, enabled }, { answer }) => {
      if (stream === null) {
        return answer.noStream();
      }

      const { track } = stream.deref();
      if (track.readyState === "ended") {
        return answer.ended();
      }
      track.enabled = enabled;
      return answer.applied();
    });

    // live, called: the echo canceller forgets the room
    sm.addHandler(microphoneState.live.handlers.resetCanceller, ({ stream }, { answer }) => {
      const canceller = stream.deref().track.echoCanceller;
      if (canceller === null) {
        return answer.noCanceller();
      }
      canceller.reset();
      return answer.reset();
    });

    /** The box of the stream the browser opened; the browser's end of its track reaches the microphone as a fact. */
    function held(stream: { getAudioTracks(): AudioTrack[] }): DisposableBox<OpenStream> {
      const [track] = stream.getAudioTracks();
      const box = DisposableBox.of(new OpenStream(track));
      track.onended = async () => {
        await using send = await lock(mic);
        send(microphoneFacts.streamEnded({ stream: box }));
      };
      return box;
    }
  };
}

/** The name of what getUserMedia rejected with, always an Error: a DOMException, such as NotAllowedError or
 * OverconstrainedError, or a TypeError. */
function nameOf(error: unknown): string {
  return (error as Error).name;
}
