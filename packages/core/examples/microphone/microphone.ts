import { applyFlow, type InstanceOf, lock, type Result, ResultKind, type Signal, type StateManager } from "../../src";
import { type AudioConstraints, microphoneLive, microphoneSignals, microphoneState } from "./microphone.state";

/** The app's microphone. */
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

  /**
   * `handlers` registers the microphone's handlers: `microphoneHandlers(browser)` in the app. A logic test registers
   * none and calls `dummies(mic)` of @state-flow/tools, which stands in for every declared handler and answers what the
   * test scripts. The handlers get the microphone to send it the fact streamEnded.
   */
  constructor(handlers: (sm: StateManager, mic: Microphone) => void) {
    applyFlow(this, [microphoneState], (sm) => handlers(sm, this));
  }

  /**
   * Opens the microphone from `constraints`. Resolves once the browser answered, to the name of openStream's outcome,
   * or to "dropped" when the app closed the microphone first. Rejects when the microphone is live already (live
   * ignores open, and expect(OK) throws on Ignored), and with what openStream threw when it threw.
   */
  async open(constraints: AudioConstraints) {
    const opening = (await this.#send(microphoneSignals.open({ constraints }))).expect(ResultKind.OK);
    // A list, one record per place in the target that holds the state; the microphone is in one.
    const [opened] = (await opening.done()).outcomesOf(microphoneLive.openStream);
    if (opened.kind === "error") {
      throw opened.data;
    }
    return opened.name;
  }

  /** Lets the microphone go; its stream stops. */
  async close(): Promise<void> {
    await this.#send(microphoneSignals.close());
  }

  /** Turns the sound on or off: of the open stream, and of every stream the microphone opens later. */
  async setEnabled(enabled: boolean): Promise<void> {
    await this.#send(microphoneSignals.setEnabled({ enabled }));
  }

  /** Has the echo canceller forget the room. Resolves to false when there is no open stream or no canceller. */
  async resetEcho(): Promise<boolean> {
    // A call runs inside its step, so its outcome is on the send's result at once.
    const records = (await this.#send(microphoneSignals.resetEcho())).outcomesOf(microphoneLive.resetCanceller);
    return records.some(({ name }) => name === "reset");
  }

  /**
   * Takes the microphone's lock, sends `signal`, and lets the lock go before it returns the send's result. So open()
   * awaits done() with the lock released, and close() does not wait behind the browser, which may take as long as the
   * user does.
   */
  async #send(signal: Signal): Promise<Result> {
    await using send = await lock(this);
    return send(signal);
  }
}
