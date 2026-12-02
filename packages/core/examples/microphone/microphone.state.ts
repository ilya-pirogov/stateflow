/**
 * The microphone: the app opens it with the constraints it wants, turns its sound on and off, and closes it. Opening
 * waits for the browser, which may first ask the user, so the microphone keeps taking the app's signals meanwhile.
 *
 * Who moves it
 *   the app        the signals open, close, setEnabled and resetEcho
 *   the browser    the fact streamEnded: the track ended (the device was unplugged, the permission revoked)
 *   its handlers   openStream's outcome, once the browser answered
 *
 * The words of this page
 *   instance  the microphone's value at one time: its variant (off, live or failed) with its props, frozen
 *   signal    what the app asks for
 *   fact      what the world reports. The engine takes it as it takes a signal; the log says which it was.
 *             streamEnded comes from the track's onended, which openStream's implementation sets
 *             (microphone.handlers.ts): it takes the lock and sends the fact
 *   step      the microphone takes one signal, fact or openStream's outcome: its row decides the next instance, the
 *             handlers that run inside the step run, and the instance commits
 *   lock      one sender at a time: a sender takes the microphone's lock, and its steps run while it holds it.
 *             openStream's outcome waits for the lock as a sender does, unless the send that entered live still holds
 *             it: then it runs under that send's lock. microphone.ts lets the lock go before it awaits the outcome
 *   row       what a variant does with one signal, fact or outcome, given in its defineFlow: a function under the
 *             message's name, or the one an outcome's declaration takes by `.row()`. A variant ignores a message it
 *             has no row for, as live ignores open
 *   handler   what a variant asks of the world (the browser here), declared under `handlers` in its defineFlow: when
 *             it runs (`on`), what it gets (`args`), and its outcomes. defineFlow returns the handlers' refs, such as
 *             microphoneLive.openStream, by which microphone.handlers.ts registers their implementations
 *   outcome   what a handler answers: its name, its kind, the reason that says what it means, and its data's type
 *   on        the moment: when a handler runs, and what its outcomes' rows do. This file uses three of the seven:
 *               "background"  after the step that entered live committed, with the lock free. Each outcome is a step
 *                             of its own, decided by its row: required on an outcome with data and on a rejected one,
 *                             optional on the rest, which without one change nothing here
 *               "update"      inside a step that gives live another instance whose arguments differ; entering live is
 *                             no update. Only an ok outcome with data has a row; it folds: it puts the data into live
 *                             in the same step. applyEnabled's outcomes carry none
 *               "call"        inside the step whose row answered StateResult.call("<name>", args), by the name of a
 *                             call live's defineFlow declares: its ref does not exist yet inside that defineFlow, and
 *                             the compiler checks the name and the arguments all the same. No row: a call's outcomes
 *                             carry no data
 *             enter, exit, commit and transition: the API reference, "Declared handlers"; examples.ts uses each
 *   kind      ok, ignored or rejected: what the outcome says of the world, and the kind of its record (microphone.ts
 *             reads it). Inside a step, a rejected outcome refuses the step. A background outcome's row alone decides
 *             its step, so an ignored outcome may still move the microphone (nothingAsked) and a rejected one refuses
 *             nothing (refused)
 *
 * Another state, such as a level meter, takes an outcome of openStream under `takes` in its own defineFlow. `from` is
 * a function so that it may name the refs of a module that imports this one back:
 *   takes: [{ from: () => [microphoneLive.openStream], rows: { gotStream: (meter, { stream }) => ... } }]
 *
 * Besides openStream's outcomes the engine records two of its own, whose kind and name are both `error` or both
 * `dropped`: error when openStream threw, which leaves the microphone live without a stream until the app closes it,
 * and dropped when the microphone left live, or its flow was disposed, before the browser answered.
 *
 * microphone.mmd beside this file is its diagram, which drawStates of @state-flow/tools draws from this file's code,
 * with no walk.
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

export const microphoneFacts = {
  /** The browser ended the track of `stream`. */
  streamEnded: defineFact<{ stream: DisposableBox<OpenStream> }>("streamEnded"),
};

export const microphoneState = defineState<MicrophoneProps>()
  // its name in the log, and the field of the target that holds its instance (microphone.ts)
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

defineFlow(microphoneState.off, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});

export const microphoneLive = defineFlow(microphoneState.live, {
  signals: {
    close: (mic) => microphoneState.off({ ...mic, ...released }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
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
    // It would start again only if its arguments changed while it waits, and no row of live changes the constraints.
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

        refused: rejected<{ name: string }>("the browser refused").row((mic, { name }) =>
          microphoneState.failed({ ...mic, ...released, error: name }),
        ),
      },
    },

    applyEnabled: {
      on: "update",
      args: (mic) => ({ stream: mic.stream, enabled: mic.enabled }),
      outcomes: {
        applied: ok("the track sends sound as the app wants"),
        noStream: ignored("the stream has not opened yet; it gets the sound when it lands"),
        ended: ignored("the track has ended; streamEnded fails the microphone"),
      },
    },

    resetCanceller: {
      on: "call",
      args: passedByCaller<{ stream: DisposableBox<OpenStream> }>(),
      outcomes: {
        reset: ok("the echo canceller forgot the room"),
        noCanceller: rejected("the device has no echo canceller"),
      },
    },
  },
});

defineFlow(microphoneState.failed, {
  signals: {
    open: (mic, { constraints }) => microphoneState.live({ ...mic, constraints, error: null }),
    setEnabled: (mic, { enabled }) => ({ ...mic, enabled }),
  },
});
