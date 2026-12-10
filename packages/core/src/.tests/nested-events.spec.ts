import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowChange,
  type InstanceOf,
  type Items,
  listen,
  subscribeFlow,
} from "..";

/**
 * Events of nested states: a nested state's declared event is decided per node of that definition that changed;
 * subscribeFlow delivers a FlowChange per changed nested node, with its path, after its top-level state's change.
 * Every definition with reducers is made inside its test, because defineFlow binds once per variant.
 */
describe("events and subscribeFlow on nested states", () => {
  // Subscribers, listeners and log entries are delivered after the dispatch returns.
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("subscribeFlow: after a top-level state's change, which has no path, one FlowChange per nested node that changed, named by its own state, with its path, the commit's signal and dispatchOrder; an empty side is undefined, its variant (none)", async () => {
    const add = defineSignal<{ id: string }>("add");
    const drop = defineSignal<{ id: string }>("drop");
    const cam = defineState<{ id: string }>().name("cam").variant("live", { initial: true }).build();
    const rack = defineState<{ cams: Items<typeof cam> }>()
      .name("rack")
      .signals({ add, drop })
      .holds({ cams: cam })
      .variant("up", { initial: true })
      .build();
    defineFlow(rack.up, {
      signals: {
        add: (r, { id }) => ({ cams: r.cams.with(cam.live({ id })) }),
        drop: (r, { id }) => ({ cams: r.cams.without(id) }),
      },
    });
    const target = { rack: { cams: cam.items({ key: (c) => c.id }) } };
    applyFlow(target, [rack], () => {});
    const changes: FlowChange[] = [];
    using _sub = subscribeFlow(target, (change) => changes.push(change));

    dispatch(target, add({ id: "a" }));
    const element = target.rack.cams.get("a");
    dispatch(target, drop({ id: "a" }));
    await tick();

    expect(changes.map((c) => [c.stateName, c.path, c.prevVariant, c.nextVariant])).toEqual([
      ["rack", undefined, "up", "up"],
      ["cam", "rack.cams[a]", "(none)", "live"],
      ["rack", undefined, "up", "up"],
      ["cam", "rack.cams[a]", "live", "(none)"],
    ]);
    // A top-level state's change has no path key at all.
    expect(changes.filter((c) => "path" in c)).toEqual([changes[1], changes[3]]);
    expect(changes[1].prev).toBeUndefined();
    expect(changes[1].next).toBe(element);
    expect(changes[3].prev).toBe(element);
    expect(changes[3].next).toBeUndefined();
    expect([changes[1].signal, changes[1].dispatchOrder]).toEqual([changes[0].signal, changes[0].dispatchOrder]);
    expect([changes[3].signal, changes[3].dispatchOrder]).toEqual([changes[2].signal, changes[2].dispatchOrder]);
  });

  it("two definitions that share a name: a listener of one's event hears only that definition's nodes", async () => {
    const step = defineSignal("step");
    const a = defineState<{ n: number }>()
      .name("twin")
      .signals({ step })
      .variant("on", { initial: true })
      .events({ stepped: (_before, after) => after?.n })
      .build();
    const b = defineState<{ n: number }>()
      .name("twin")
      .signals({ step })
      .variant("on", { initial: true })
      .events({ stepped: (_before, after) => after?.n })
      .build();
    defineFlow(a.on, { signals: { step: (s) => ({ n: s.n + 1 }) } });
    defineFlow(b.on, { signals: { step: (s) => ({ n: s.n + 10 }) } });
    const pair = defineState<{ a: InstanceOf<typeof a>; b: InstanceOf<typeof b> }>()
      .name("pair")
      .holds({ a, b })
      .variant("x", { initial: true })
      .build();
    const target = { pair: { a: a.on({ n: 0 }), b: b.on({ n: 0 }) } };
    applyFlow(target, [pair], () => {});
    const told: string[] = [];
    using _listener = listen(target, a.events.stepped, (n, { path }) => {
      told.push(`${path}: ${n}`);
    });

    dispatch(target, step());
    await tick();

    expect(told).toEqual(["pair.a: 1"]);
  });
});
