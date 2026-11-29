/**
 * What the tools that drive objects of their own (walk, replay, dryRun) share with each other and with a test: the
 * clock they drive them on, the build function they take, and the loop that moves the clock.
 */
import { type FlowConfig, lock, type Result, type Signal } from "@state-flow/core";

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
   * Moves time to `ms` after the time of the call. It runs each timer that falls due by then, earliest first, and what
   * its callback queues. `ms` is a finite number; a negative one moves nothing.
   * - Overlapping calls do not add up. Each runs the timers due by its own end, and time ends at the latest end any of
   *   them reached: `advance(10)` and `advance(5)`, called together, leave the clock at 10.
   * - A callback that throws rejects the call. The timer is gone, time stays at its due time, and the timers due after
   *   it wait for the next call.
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
 * What the tools that build objects of their own take (walk, replay, dryRun): it returns a new object, the target of
 * its flow, whose flow takes `flow` as its config (applyFlow's last argument) as it is: its start states and its
 * timers.
 */
export type Build<T extends object = object> = (flow: FlowConfig & { timers: TestClock }) => T;

/**
 * Moves `clock` from one timer to the next, each move after what is due ran, until `done()` holds or no timer is left.
 */
export async function advanceUntil(clock: TestClock, done: () => boolean): Promise<void> {
  for (let due = clock.nextDue; !done() && due !== undefined; due = clock.nextDue) {
    await clock.advance(due - clock.now);
  }
}
