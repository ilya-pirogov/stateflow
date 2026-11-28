import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  listen,
  settled,
  subscribeFlow,
} from "..";

/**
 * A listener's and a subscriber's delivery runs on a timer turn after the point that decided it, and only while it is
 * still registered: one its disposer took off after the commit is told nothing of it. disposeFlow takes the listeners
 * off, so their deliveries set before it are dropped, while a subscriber's change set before it still arrives.
 */
describe("a delivery reaches only what is still registered", () => {
  const signals = { bump: defineSignal("bump") };
  const cnt = defineState<{ n: number }>()
    .name("cnt")
    .signals(signals)
    .variant("only", { initial: true })
    // The n a commit gave the counter.
    .events({ bumped: (before, after) => (after !== before ? after?.n : undefined) })
    .build();
  defineFlow(cnt.only, { signals: { bump: (s) => ({ n: s.n + 1 }) } });

  it("a listener and a subscriber disposed after a commit, before its delivery, are told nothing of it", async () => {
    const target = { cnt: { n: 0 } };
    applyFlow(target, [cnt], () => {});
    const told: string[] = [];
    const listener = listen(target, cnt.events.bumped, () => told.push("listener"));
    using _keptListener = listen(target, cnt.events.bumped, () => told.push("kept listener"));
    const subscriber = subscribeFlow(target, () => told.push("subscriber"));

    dispatch(target, signals.bump());
    listener[Symbol.dispose]();
    subscriber[Symbol.dispose]();
    await settled(target);

    expect(told).toEqual(["kept listener"]);
  });

  it("disposeFlow drops the deliveries set before it of the listeners it removes; a subscriber's change still arrives", async () => {
    const target = { cnt: { n: 0 } };
    applyFlow(target, [cnt], () => {});
    const told: string[] = [];
    listen(target, cnt.events.bumped, () => told.push("listener"));
    subscribeFlow(target, () => told.push("subscriber"));

    dispatch(target, signals.bump());
    disposeFlow(target);
    await settled(target);

    expect(told).toEqual(["subscriber"]);
  });
});
