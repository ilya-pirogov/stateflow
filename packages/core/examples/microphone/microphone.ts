import { applyFlow, type InstanceOf, lock, type Result, ResultKind, type StateManager } from "../../src";
import { type AudioConstraints, microphoneSignals, microphoneState } from "./microphone.state";

/** The app's microphone. Its handlers come from outside, so a test can run it on stand-ins. */
export class Microphone {
  /** Where the microphone is: off, live or failed. applyFlow finds the field by the state's name, "microphone", and
   * puts the new instance here on every commit. */
  microphone: InstanceOf<typeof microphoneState> = microphoneState.off({
    constraints: false,
    stream: null,
    fallback: false,
    enabled: true,
    error: null,
  });

  constructor(handlers: (sm: StateManager, mic: Microphone) => void) {
    applyFlow(this, [microphoneState], (sm) => handlers(sm, this));
  }

  /**
   * Opens the microphone from `constraints`. Resolves once the browser answered, to the name of openStream's outcome,
   * or to "dropped" when the app closed the microphone first. Rejects when the microphone is live already, and with
   * what openStream threw when it threw.
   */
  async open(constraints: AudioConstraints) {
    let opening: Result;
    // The lock is released before the browser answers, which may take as long as the user does: close() must not
    // wait behind it.
    {
      await using send = await lock(this);
      // Throws here when live ignores the open; openStream's outcome is read after done().
      opening = send(microphoneSignals.open({ constraints })).expect(ResultKind.OK);
    }

    const [opened] = (await opening.done()).outcomesOf(microphoneState.live.handlers.openStream);
    if (opened.name === "error") {
      throw opened.data;
    }
    return opened.name;
  }

  /** Lets the microphone go; its stream stops. */
  async close(): Promise<void> {
    await using send = await lock(this);
    send(microphoneSignals.close()).expect(ResultKind.OK, ResultKind.Ignored);
  }

  /** Turns the sound on or off: of the open stream, and of every stream the microphone opens later. */
  async setEnabled(enabled: boolean): Promise<void> {
    await using send = await lock(this);
    send(microphoneSignals.setEnabled({ enabled }));
  }

  /** Has the echo canceller forget the room. Resolves to false when there is no open stream or no canceller. */
  async resetEcho(): Promise<boolean> {
    await using send = await lock(this);
    // A call runs inside its step, so its outcome is on the send's result at once.
    const records = send(microphoneSignals.resetEcho()).outcomesOf(microphoneState.live.handlers.resetCanceller);
    return records.some(({ name }) => name === "reset");
  }
}
