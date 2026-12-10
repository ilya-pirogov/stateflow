/**
 * The builder of a log entry (StateFlowLogEntry in logger.ts).
 *
 * Its words, defined at the top of index.ts: a run, a step, a declared transition's end, a delivery point.
 */
import type { StateFlowLogEntry } from "./logger";
import { MergedErrors, type Result, ResultKind } from "./result";
import type { Signal } from "./signal";
import type { StateInstance } from "./state";
import { MESSAGE_KIND } from "./symbols";

// The number of entries started so far on the page, across all flows. Each entry takes the next one when its
// collector is made. That orders the starts of steps, which neither the order of delivery nor a startTime shared by
// two entries in one millisecond can do.
let entriesStarted = 0;

/**
 * Builds one log entry:
 * - of a run (DispatchRun in run.ts): a dispatch, a declared transition's end, or an accepted abort;
 * - of a lock's release, for the events it delivered (tellRelease in events.ts).
 */
export class ResultCollector {
  /**
   * The entry's `dispatchOrder`, as a number: the entry's type leaves it optional for hand-built entries.
   * A field is set before the constructor's body runs. So a collector whose signal's string form throws there has
   * taken its number, and the next entry's is one more.
   */
  readonly dispatchOrder = ++entriesStarted;
  /** The entry as written so far; finish completes it. The engine reads its transition mark and its events when it
   * tells the taps that a step ended (FlowTap.ended in taps.ts). */
  readonly entry: StateFlowLogEntry;

  /** Starts an entry of flow `flowName` for `signal`; it takes the next `dispatchOrder`. */
  constructor(flowName: string, signal: Signal) {
    this.entry = {
      message: "",
      flowName,
      signal: String(signal),
      messageKind: signal[MESSAGE_KIND],
      isAsync: false,
      startTime: Date.now(),
      dispatchOrder: this.dispatchOrder,
      finalStates: {},
      stateChanges: [],
      handlerResults: [],
      events: [],
      finalResult: "",
    };
  }

  /** The signal's string form, as the entry records it. */
  get signal(): string {
    return this.entry.signal;
  }

  /** Marks the entry as a declared transition's: its temp step, or the end it reached (next state or failed state). */
  setTransition(which: "temp" | "final" | "failed"): void {
    this.entry.transition = which;
  }

  /** Whether the entry is marked as a declared transition's (see setTransition). */
  get ofTransition(): boolean {
    return this.entry.transition !== undefined;
  }

  /** Marks the entry as an accepted abort of the transitions of the nodes at `paths` (`media.producers[cam]`). */
  setAborted(paths: string[]): void {
    this.entry.aborted = paths;
  }

  /** Marks the entry as an asynchronous end of a transition that started at `startTime`. */
  markAsync(startTime: number): void {
    this.entry.isAsync = true;
    this.entry.duration = Date.now() - startTime;
  }

  /** Adds a state change to the entry, named by the node's path. An undefined side is a nested state's position that
   * is empty on that side, written "(none)". */
  logStateChange(stateName: string, oldState: StateInstance | undefined, newState: StateInstance | undefined) {
    this.entry.stateChanges.push({
      stateName,
      oldState: oldState === undefined ? "(none)" : String(oldState),
      newState: newState === undefined ? "(none)" : String(newState),
    });
  }

  /** Adds a handler result to the entry: the handler's moment and name, its node's path, and what it answered. That is
   * the Result it returned, the error it threw, or what became of a transition handler's work. */
  logHandler(
    stateName: string,
    type: "enter" | "exit" | "update" | "commit" | "transition" | "call",
    handlerName: string,
    result: unknown,
  ): void {
    this.entry.handlerResults.push({
      type,
      handlerName,
      stateName,
      result: String(result),
    });
  }

  /** Adds the declared events a delivery point decided to the entry. */
  logEvents(events: StateFlowLogEntry["events"]): void {
    this.entry.events.push(...events);
  }

  /** Completes the entry with the final states and the result. It resolves on a later microtask, so an entry is
   * delivered after the dispatch that wrote it returns. */
  async finish(snapshot: Record<string, StateInstance>, result: Result): Promise<StateFlowLogEntry> {
    this.entry.finalStates = Object.fromEntries(Object.entries(snapshot).map(([k, v]) => [k, String(v)]));
    this.entry.finalResult = String(result);
    // The data reads an error's name and message again after the text did, and a getter may throw on a later read
    // only. Such an entry goes out without the data rather than not at all.
    try {
      this.entry.finalResultData = {
        kind: ResultKind[result.kind],
        message: result.message,
        code: result.code,
        errors: flatErrors(result.error),
      };
    } catch {}

    const timing = this.entry.duration != null ? `[${this.entry.duration}ms] ` : "";

    this.entry.message = `[SF/${this.entry.flowName}] ${this.entry.signal} - ${
      this.entry.isAsync ? "async " : ""
    }${timing}${this.entry.finalResult}`;
    return this.entry;
  }
}

/**
 * The name and message of `error`, or of each error inside a merge of the engine, at any depth (Result.merge nests a
 * merge of merges). None for null. Any other error is one entry, an AggregateError a handler threw included:
 * - a missing (null or undefined) name reads "Error";
 * - a missing message reads "";
 * - anything else reads as its string form.
 */
function flatErrors(error: Error | null): NonNullable<StateFlowLogEntry["finalResultData"]>["errors"] {
  if (error == null) {
    return [];
  }
  if (!(error instanceof MergedErrors)) {
    return [{ name: String(error.name ?? "Error"), message: String(error.message ?? "") }];
  }
  return error.errors.flatMap((inner: Error) => flatErrors(inner));
}
