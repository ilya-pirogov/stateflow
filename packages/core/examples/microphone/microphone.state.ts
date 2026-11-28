/**
 * The microphone: the app opens it with the constraints it wants, turns its sound on and off, and closes it. Opening
 * waits for the browser, which may first ask the user, so the microphone keeps taking the app's signals meanwhile.
 *
 * Who moves it
 *   the app        open, close, setEnabled, resetEcho (an order to the track that changes nothing here)
 *   the world      streamEnded: the browser ended the track (the device was unplugged, the permission revoked), told
 *                  by the track's onended, which openStream sets (microphone.handlers.ts)
 *   its handlers   openStream, by its answer once the browser gave it
 *
 * What the engine does without a line here
 *   - a variant ignores a signal it has no row for: open while live, close while failed
 *   - it stops a stream once no state holds its box, so a row that sets `stream` to null closes it
 *   - it records `dropped` for openStream when the microphone leaves live before the browser answered
 */
import {
  type DisposableBox,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  ignored,
  isIn,
  ok,
  passedByCaller,
  rejected,
  StateResult,
} from "../../src";

/** What the app asks the browser for: true for any microphone, false for no audio at all, or constraints. */
export type AudioConstraints = boolean | { readonly deviceId?: string; readonly echoCancellation?: boolean };

/** The browser's audio track, as much of it as the microphone uses. */
export interface AudioTrack {
  /** Whether the track sends sound. */
  enabled: boolean;
  readonly readyState: "live" | "ended";
  /** Called once the browser ended the track; not when the app stopped it. */
  onended: (() => void) | null;
  stop(): void;
  /** The track's echo canceller; null when the device has none. */
  readonly echoCanceller: { reset(): void } | null;
}

/** The stream the browser opened, as the microphone holds it: disposing it stops its track. */
export class OpenStream implements Disposable {
  constructor(readonly track: AudioTrack) {}

  [Symbol.dispose](): void {
    this.track.stop();
  }
}

type MicrophoneProps = {
  /** What the app asked for when it opened the microphone. */
  constraints: AudioConstraints;
  /** The open stream; null while the browser has not answered, and in off and failed. Dropping it stops the track. */
  stream: DisposableBox<OpenStream> | null;
  /** Whether the stream came from the browser's defaults because the device could not meet the constraints. */
  fallback: boolean;
  /** Whether the app wants sound; kept while the microphone is off, and applied to every stream it opens. */
  enabled: boolean;
  /** In failed, why it failed; null elsewhere. */
  error: string | null;
};

/** What the microphone holds once it has let its stream go. */
const released = { stream: null, fallback: false } as const;

export const microphoneSignals = {
  /** Opens the microphone from `constraints`. */
  open: defineSignal<{ constraints: AudioConstraints }>("open"),
  /** Lets the microphone go, and its stream with it. */
  close: defineSignal("close"),
  /** Turns the sound on or off without reopening the stream. */
  setEnabled: defineSignal<{ enabled: boolean }>("setEnabled"),
  /** Has the echo canceller forget the room it learned, as after the user moved the speakers. */
  resetEcho: defineSignal("resetEcho"),
};

export const microphoneFacts = {
  /** The browser ended the track of `stream`. */
  streamEnded: defineFact<{ stream: DisposableBox<OpenStream> }>("streamEnded"),
};

export const microphoneState = defineState<MicrophoneProps>()
  .name("microphone")
  .signals(microphoneSignals)
  .facts(microphoneFacts)

  // the app has not opened the microphone, or closed it, or asked for no audio
  .variant("off", { initial: true })

  // the app opened the microphone: first while the browser answers, then holding the stream it opened
  .variant("live", {
    handlers: {
      // On entering live, with the lock free: a stream keeps it live, no audio asked turns it off, a refusal fails it;
      // a throw leaves it live without a stream until the app closes it.
      openStream: {
        on: "background",
        args: (mic) => ({ constraints: mic.constraints }),
        outcomes: {
          gotStream: ok<{ stream: DisposableBox<OpenStream> }>(
            "the browser opened a stream that meets the constraints",
          ),
          gotFallbackStream: ok<{ stream: DisposableBox<OpenStream> }>(
            "the device could not meet the constraints, so the browser opened its default stream",
          ),
          nothingAsked: ignored("the constraints ask for no audio"),
          refused: rejected<{ name: string }>("the browser refused"),
        },
      },

      // Inside the step, whenever live's stream or `enabled` changed: sets the track's sound; no outcome moves it, and
      // an ended track waits for streamEnded to fail the microphone.
      applyEnabled: {
        on: "update",
        args: (mic) => ({ stream: mic.stream, enabled: mic.enabled }),
        outcomes: {
          applied: ok("the track sends sound as the app wants"),
          noStream: ignored("the stream has not opened yet; it gets the sound when it lands"),
          ended: ignored("the track has ended; streamEnded fails the microphone"),
        },
      },

      // When the app resets the echo, inside its step, with the stream its row passes once the stream has opened: no
      // canceller refuses the step, and the microphone stays.
      resetCanceller: {
        on: "call",
        args: passedByCaller<{ stream: DisposableBox<OpenStream> }>(),
        outcomes: {
          reset: ok("the echo canceller forgot the room"),
          noCanceller: rejected("the device has no echo canceller"),
        },
      },
    },
  })

  // the browser refused the microphone, or its track ended; `error` says why
  .variant("failed")

  .events({
    /** The stream opened; `fallback` says whether from the browser's defaults. */
    opened: (before, after) =>
      isIn(after, "live") && after.stream !== null && after.stream !== before?.stream
        ? { fallback: after.fallback }
        : undefined,
    /** The microphone failed. */
    failed: (before, after) => (isIn(after, "failed") && !isIn(before, "failed") ? { error: after.error } : undefined),
  })
  .build();

// off: the app opens it, and may turn the sound off before it does
defineFlow(microphoneState.off, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});

// live: the browser answers, then the microphone holds the stream until the app closes it or the track ends
defineFlow(microphoneState.live, {
  signals: {
    close: (mic) => microphoneState.off({ ...mic, ...released }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
    resetEcho: (mic) =>
      mic.stream === null
        ? StateResult.ignored("the stream has not opened")
        : StateResult.call(microphoneState.live.handlers.resetCanceller, { stream: mic.stream }),
  },

  facts: {
    // The report waits for the lock, and the app may have opened another stream meanwhile.
    streamEnded: (mic, { stream }) =>
      mic.stream?.equals(stream) === true
        ? microphoneState.failed({ ...mic, ...released, error: "the track ended" })
        : StateResult.ignored("a stream the microphone no longer holds"),
  },

  // openStream's answers, each a step of its own
  outcomes: {
    gotStream: (mic, { stream }) => microphoneState.live({ ...mic, stream, fallback: false }),
    gotFallbackStream: (mic, { stream }) => microphoneState.live({ ...mic, stream, fallback: true }),
    nothingAsked: (mic) => microphoneState.off({ ...mic, ...released }),
    refused: (mic, { name }) => microphoneState.failed({ ...mic, ...released, error: name }),
  },
});

// failed: the app may open it again, and may turn the sound off meanwhile
defineFlow(microphoneState.failed, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints, error: null }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});
