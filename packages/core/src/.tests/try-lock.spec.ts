import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  lock,
  ok,
  ResultKind,
  type StateManager,
  StateResult,
  stateVar,
  tryLock,
} from "..";

/**
 * `tryLock` takes the lock only when the lock is free and no declared transition is pending. Otherwise it answers null
 * at once and claims no place in the lock's queue. The lock it takes is lock()'s: its release waits for the pending
 * transitions, then hands the lock to the next waiter. A disposed flow answers by the same rule, its sends Rejected.
 */
describe("tryLock", () => {
  const signals = { go: defineSignal("go"), load: defineSignal("load") };
  const s = defineState<{ n: number }>()
    .name("tl")
    .signals(signals)
    .variant("idle", { initial: true })
    .variant("loading")
    .variant("loaded", { async: true })
    .build();
  defineFlow(s.idle, {
    signals: {
      go: (state) => ({ n: state.n + 1 }),
      load: (state) => StateResult.transition(s.loaded(state), s.loading(state), s.idle(state)),
    },
  });
  const tlLoaded = defineFlow(s.loaded, {
    signals: { go: (state) => ({ n: state.n + 1 }) },
    handlers: { fetch: { on: "transition", args: () => ({}), outcomes: { fetched: ok() } } },
  });

  /** A target whose load ends when the returned `fetched` is called. */
  function loadable(): { app: { tl: { n: number } }; fetched: () => void } {
    const app = { tl: { n: 0 } };
    let fetched = (): void => {};
    applyFlow(app, [s], (sm: StateManager) =>
      sm.implement(
        tlLoaded.fetch,
        (_args, { answer }) =>
          new Promise((resolve) => {
            fetched = () => resolve(answer.fetched());
          }),
      ),
    );
    return { app, fetched: () => fetched() };
  }

  it("answers null while another caller holds the lock, whichever call took it, and claims no place in the queue: the release leaves the lock free", async () => {
    const { app } = loadable();

    const first = tryLock(app);
    expect(first).not.toBeNull();
    expect(tryLock(app)).toBeNull();
    await first?.[Symbol.asyncDispose]();

    const second = await lock(app);
    expect(tryLock(app)).toBeNull();
    await second[Symbol.asyncDispose]();

    await using third = tryLock(app);
    expect(third).not.toBeNull();
  });

  it("answers null while a declared transition is pending on a free lock, and takes the lock once it ended", async () => {
    const { app, fetched } = loadable();
    // A bare dispatch holds no lock, so the transition it declares is pending with the lock free.
    const load = dispatch(app, signals.load());
    expect(load.kind).toBe(ResultKind.InTransition);

    expect(tryLock(app)).toBeNull();

    fetched();
    expect((await load.done()).kind).toBe(ResultKind.OK);
    await using send = tryLock(app);
    expect(send?.(signals.go()).kind).toBe(ResultKind.OK);
  });

  it("its release waits for the transition its send declared, then hands the lock to the waiter", async () => {
    const { app, fetched } = loadable();
    const order: string[] = [];
    const held = tryLock(app);
    expect(held?.(signals.load()).kind).toBe(ResultKind.InTransition);

    const waiter = lock(app).then(async (send) => {
      order.push(`the waiter holds the lock, in ${String(stateVar(app.tl))}`);
      await send[Symbol.asyncDispose]();
    });
    const release = held?.[Symbol.asyncDispose]().then(() => order.push("released"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(order).toEqual([]);
    expect(tryLock(app)).toBeNull();

    fetched();
    await release;
    await waiter;
    expect(order).toEqual(["released", "the waiter holds the lock, in tl.loaded"]);
  });

  it("answers a disposed flow by the same rule: a free lock gives a send that answers Rejected, a lock held since before the dispose gives null until its release", async () => {
    const free = loadable().app;
    disposeFlow(free);
    const send = tryLock(free);
    const rejected = send?.(signals.go());
    expect(rejected?.kind).toBe(ResultKind.Rejected);
    expect(rejected?.message).toBe("Object is disposed");
    await send?.[Symbol.asyncDispose]();

    const { app } = loadable();
    const held = await lock(app);
    disposeFlow(app);
    expect(tryLock(app)).toBeNull();
    await held[Symbol.asyncDispose]();
    await using after = tryLock(app);
    expect(after).not.toBeNull();
  });

  it("throws for a target that is no flow", () => {
    expect(() => tryLock({})).toThrow(/SF007/);
  });
});
