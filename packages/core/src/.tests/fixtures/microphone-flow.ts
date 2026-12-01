// A product's whole state written with its handlers declared in defineFlow, for flow-handlers.spec.ts: the microphone
// of examples/microphone. The app opens it with the constraints it wants, turns its sound on and off, and closes it.
// Opening waits for the browser, so the microphone keeps taking the app's signals meanwhile.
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
} from "../..";

/** What the app asks the browser for: true for any microphone, false for no audio at all, or constraints. */
type AudioConstraints = boolean | { readonly deviceId?: string; readonly echoCancellation?: boolean };

/** The browser's audio track, as much of it as the microphone uses. */
export interface AudioTrack {
  /** Whether the track sends sound. */
  enabled: boolean;
  readonly readyState: "live" | "ended";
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

/** What the microphone holds once it has let its stream go: the engine stops a stream once no state holds its box. */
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

const microphoneFacts = {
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
  .variant("live")

  // the browser refused the microphone, or its track ended; `error` says why
  .variant("failed")

  .events({
    /** The stream opened; `fallback` says whether from the browser's defaults. */
    opened: (before, after) =>
      isIn(after, "live") && after.stream !== null && !after.stream.equals(before?.stream)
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
export const microphoneLive = defineFlow(microphoneState.live, {
  signals: {
    close: (mic) => microphoneState.off({ ...mic, ...released }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
    // resetCanceller is a call handler of live, declared below: the row names it, and the engine runs it in this step
    resetEcho: (mic) =>
      mic.stream === null
        ? StateResult.ignored("the stream has not opened")
        : StateResult.call("resetCanceller", { stream: mic.stream }),
  },

  facts: {
    // The report waits for the lock, and the app may have opened another stream meanwhile.
    streamEnded: (mic, { stream }) =>
      mic.stream?.equals(stream) === true
        ? microphoneState.failed({ ...mic, ...released, error: "the track ended" })
        : StateResult.ignored("a stream the microphone no longer holds"),
  },

  handlers: {
    // Starts once the step that entered live committed, and waits for the browser without holding the lock. Each
    // outcome is a step of its own, which its row decides.
    openStream: {
      on: "background",
      args: (mic) => ({ constraints: mic.constraints }),
      outcomes: {
        gotStream: ok<{ stream: DisposableBox<OpenStream> }>(
          "the browser opened a stream that meets the constraints",
        ).row((mic, { stream }) => ({ ...mic, stream, fallback: false })),

        gotFallbackStream: ok<{ stream: DisposableBox<OpenStream> }>(
          "the device could not meet the constraints, so the browser opened its default stream",
        ).row((mic, { stream }) => ({ ...mic, stream, fallback: true })),

        nothingAsked: ignored("the constraints ask for no audio").row((mic) =>
          microphoneState.off({ ...mic, ...released }),
        ),

        // Unlike a refusal inside a step, it refuses nothing: it is a step of its own, and its row says what it
        // means: the microphone fails.
        refused: rejected<{ name: string }>("the browser refused").row((mic, { name }) =>
          microphoneState.failed({ ...mic, ...released, error: name }),
        ),
      },
    },

    // Inside the step, whenever live's stream or `enabled` changed, not on entering live: sets the track's sound. Its
    // outcomes carry no data, so they fold nothing and have no row.
    applyEnabled: {
      on: "update",
      args: (mic) => ({ stream: mic.stream, enabled: mic.enabled }),
      outcomes: {
        applied: ok("the track sends sound as the app wants"),
        noStream: ignored("the stream has not opened yet; it gets the sound when it lands"),
        ended: ignored("the track has ended; streamEnded fails the microphone"),
      },
    },

    // Called by resetEcho's row, inside its step, with the open stream.
    resetCanceller: {
      on: "call",
      args: passedByCaller<{ stream: DisposableBox<OpenStream> }>(),
      outcomes: {
        reset: ok("the echo canceller forgot the room"),
        // Refuses resetEcho's step, so nothing changes.
        noCanceller: rejected("the device has no echo canceller"),
      },
    },
  },
});

// failed: the app may open it again, and may turn the sound off meanwhile
defineFlow(microphoneState.failed, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints, error: null }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});
