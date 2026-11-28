import { DisposableBox, listen, lock, type Result, type Signal } from "@state-flow/core";
import { doNothingOn, onFirstDispatch } from "./dummies";

export { checkAbort } from "./abort";
export { checkOutcomes } from "./check-outcomes";
export { coverageGate, startCoverage } from "./coverage";
export { drawStates } from "./draw-states";
export { dryRun } from "./dry-run";
export { dummies, standInBox } from "./dummies";
export { printStates, printValue } from "./print";
export { checkPurity } from "./purity";
export { recordSessions } from "./recorder";
export { parsePrint, replay } from "./replay";
export { flowReport, reportChanges } from "./report";
export { signalTable, signalTableMarkdown } from "./signal-table";
export { type WalkMove, type WalkSamples, type WalkSubject, walk, walkPath } from "./walk";

/**
 * Waits one macrotask, which runs only after the microtask queue is empty, so every promise reaction queued so far,
 * and those they queue, has run. It goes through a MessageChannel, which test runners' fake timers do not replace,
 * so it works whether they were switched on before or after this module loaded. Needs a global MessageChannel
 * (Node 15+, browsers).
 */
function drain(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    // An open port keeps Node's event loop alive, so the listener closes it; a port delivers to addEventListener
    // listeners only once started.
    port1.addEventListener("message", () => {
      port1.close();
      resolve();
    });
    port1.start();
    port2.postMessage(null);
  });
}

interface Timer {
  due: number;
  callback: () => void;
}

/**
 * Pass it as `FlowConfig.timers` to every flow in a test: time moves only when the test moves it, and never back.
 * The engine's own `settled()` waits on the flow's timers, so on this clock it resolves only while the clock is
 * driven: wait with `idle()`. `idle()` cannot see an answer that arrives on real timers the test did not route
 * through the clock.
 */
export class TestClock {
  #now = 0;
  // Insertion order is creation order.
  #timers = new Set<Timer>();

  /** `ms` is a finite number; a negative one counts as 0, as the platform's setTimeout does. */
  setTimeout(callback: () => void, ms: number): unknown {
    const timer = { due: this.#now + Math.max(ms, 0), callback };
    this.#timers.add(timer);
    return timer;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as Timer);
  }

  /** The time in ms the first timer is due at, undefined while no timer is set. */
  get nextDue(): number | undefined {
    return this.#first()?.due;
  }

  /** The clock's time in ms, 0 at its creation; only `advance` moves it. */
  get now(): number {
    return this.#now;
  }

  /**
   * Moves time to `ms` after the time of the call, running each timer that falls due by then, earliest first, and
   * what its callback queues. Overlapping calls do not add up: each runs the timers due by its own end, and time ends
   * at the latest end any of them reached. `ms` is a finite number, and a negative one moves nothing. A callback that
   * throws rejects the call: the timer is gone, time stays at its due time, and the timers due after it wait for the
   * next call.
   */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms;
    await drain();
    for (let timer = this.#first(); timer !== undefined && timer.due <= end; timer = this.#first()) {
      this.#timers.delete(timer);
      this.#now = timer.due;
      timer.callback();
      await drain();
    }
    this.#now = Math.max(this.#now, end);
  }

  /** Runs what is due now and never moves time, so it fires no timeout. */
  idle(): Promise<void> {
    return this.advance(0);
  }

  /**
   * Sends `signal` to `target` under the target's lock, as a method does, waits for the send's end, releases the lock,
   * then runs what is due now (`idle()`), so the deliveries of its commits and the sends they make have run. Resolves
   * with the send's result, a refusal included: it asserts no kind. While the world has not answered, the send's end
   * and so this promise wait until the test moves the clock or the world answers; so does a lock held by another
   * caller. A target with no flow rejects, as `lock` throws for it.
   */
  async send(target: object, signal: Signal): Promise<Result> {
    let result: Result;
    // A block, so the lock is released before idle(): what the commits' deliveries send waits for it.
    {
      await using send = await lock(target);
      result = await send(signal).done();
    }
    await this.idle();
    return result;
  }

  /** The timer due first, the earliest created among equals: sort is stable. Every timer is due at or after now. */
  #first(): Timer | undefined {
    return [...this.#timers].sort((a, b) => a.due - b.due)[0];
  }
}

/**
 * A transition handler for a world that never answers. It rejects once the work's signal aborts: an accepted abort
 * waits for the work to settle or for the transition's deadline, so a work that ignored the abort would hold it
 * until the timeout.
 */
export function neverAnswers(
  _next: unknown,
  _snapshot: unknown,
  _prev: unknown,
  _key: unknown,
  signal: AbortSignal,
): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

// The handlersOff scopes that are open, and the stand-ins they set: every target sent to while one is open keeps its
// stand-in until the last of them ends. A set, not a count, so that ending a scope twice takes nothing away from
// another scope. The first scope opened while none is replaces the stack, so the one it starts with is never used.
const openScopes = new Set<Disposable>();
let standIns = new DisposableStack();

/**
 * Turns off the declared handlers, not those an adder registered, which keep running. Until the scope ends, each
 * target sent to stands in for every declared handler from its first send on (see replaceHandlers): each answers
 * noOutcome, so no implementation runs and a declared handler needs none. A target that already has a stand-in, a
 * test's dummies, keeps it. While several scopes are open, the stand-ins stay until the last of them ends, in whatever
 * order they end. Ending a scope twice changes nothing. Open it with `using`: a scope a failed test left open keeps
 * the stand-ins for the tests after it. A declared transition ends a turn after its send, once its work's stand-in
 * answered, not inside it.
 */
export function handlersOff(): Disposable {
  const scope: Disposable = {
    [Symbol.dispose]: () => {
      openScopes.delete(scope);
      if (openScopes.size === 0) {
        standIns.dispose();
      }
    },
  };
  if (openScopes.size === 0) {
    const opened = new DisposableStack();
    onFirstDispatch(opened, (target) => opened.use(doNothingOn(target)));
    standIns = opened;
  }
  openScopes.add(scope);
  return scope;
}

/** A declared event, `state.events.<name>`: the type listen() takes, which core does not export. */
type EventRef = Parameters<typeof listen>[1];

/**
 * Each payload the flow of `target` delivers for the declared `events`, as `[the event's id, payload]`, in the order
 * delivered across all of them (see listen). A payload is delivered on a turn of the flow's timers after the step that
 * decided it, so its record appears after `settled(target)`, or after `idle()` for a flow on a TestClock. An event
 * given twice records each of its payloads twice. It records for as long as the target lives.
 */
export function recordEvents(target: object, ...events: EventRef[]): Array<[id: string, payload: unknown]> {
  const records: Array<[id: string, payload: unknown]> = [];
  for (const event of events) {
    listen(target, event, (payload) => records.push([event.id, payload]));
  }
  return records;
}

/**
 * Puts `value` itself in a DisposableBox, adding `disposals`, which counts how often the engine disposed it, and the
 * `Symbol.dispose` that counts. The value is the one the test gave, so its class, methods and getters stay; a value
 * that cannot take new fields (frozen, sealed or not extensible) throws. A value that has `disposals` or
 * `Symbol.dispose`, its own or inherited, does not compile. One stand-in per value: a value given again counts from 0.
 */
export function standIn<T extends object>(
  value: T & { disposals?: never; [Symbol.dispose]?: never },
): DisposableBox<T & Disposable & { readonly disposals: number }> {
  const given: T = value; // The parameter's extra type only refuses those two keys; the value is a T.
  const stand = Object.assign(given, {
    disposals: 0,
    [Symbol.dispose]: () => {
      stand.disposals += 1;
    },
  });
  return DisposableBox.of(stand);
}
