import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  lock,
  ok,
  StateResult,
  stateVar,
  sync,
} from "@state-flow/core";
import { expect, it, vi } from "vitest";
import { dryRun, dummies, handlersOff, standIn, TestClock } from "..";

it("standIn boxes the value itself: its class, methods and getters stay", () => {
  class Socket {
    #open = true;
    get open(): boolean {
      return this.#open;
    }
    close(): void {
      this.#open = false;
    }
  }
  const socket = new Socket();
  const box = standIn(socket);
  box.deref().close();
  box.deref()[Symbol.dispose]();
  expect([box.deref() === socket, socket instanceof Socket, box.deref().open, box.deref().disposals]).toEqual([
    true,
    true,
    false,
    1,
  ]);
  // @ts-expect-error A value with its own Symbol.dispose would lose it.
  standIn({ [Symbol.dispose]() {} });
});
it("time never goes back: overlapping calls end at the latest end, a negative ms moves nothing", async () => {
  const clock = new TestClock();
  const ran: string[] = [];
  clock.setTimeout(() => ran.push("at 1000"), 1000);
  clock.setTimeout(() => ran.push("at 1005"), 1005);
  await Promise.all([clock.advance(1000), clock.advance(10)]);
  await clock.advance(-100);
  await clock.idle();
  expect(ran).toEqual(["at 1000"]);
  await clock.advance(5);
  expect(ran).toEqual(["at 1000", "at 1005"]);
});
it("idle drains whether the runner's fake timers were switched on before or after the module loaded", async () => {
  vi.useFakeTimers();
  try {
    vi.resetModules();
    const { TestClock: LoadedWhileFaked } = await import("..");
    await new LoadedWhileFaked().idle();
    await new TestClock().idle();
  } finally {
    vi.useRealTimers();
  }
});
/** A lamp whose declared enter handler touches the world when it turns on: `world` shows whether it ran. */
function lampWithWorld() {
  const toggle = defineSignal("toggle");
  const lamp = defineState<{ n: number }>()
    .name("lamp")
    .signals({ toggle })
    .variant("off", { initial: true })
    .variant("on", { handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } } })
    .build();
  defineFlow(lamp.off, { signals: { toggle: (s) => lamp.on(s) } });
  defineFlow(lamp.on, { signals: { toggle: (s) => lamp.off(s) } });
  const world: string[] = [];
  const target = { lamp: { n: 0 } };
  applyFlow(target, [lamp], (sm) =>
    sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
      world.push("light on");
      return answer.lit();
    }),
  );
  return { lamp, target, toggle, world };
}

it("a nested handlersOff scope's end keeps handlers off until the outer scope ends", async () => {
  const { target, toggle, world } = lampWithWorld();
  {
    using _outer = handlersOff();
    {
      using _inner = handlersOff();
    }
    await using send = await lock(target);
    await send(toggle()).done();
  }
  expect(world).toEqual([]);
});

it("ending a handlersOff scope twice changes nothing: the outer scope and later scopes keep handlers off", async () => {
  const { target, toggle, world } = lampWithWorld();
  {
    using _outer = handlersOff();
    const inner = handlersOff();
    inner[Symbol.dispose]();
    inner[Symbol.dispose]();
    await using send = await lock(target);
    await send(toggle()).done(); // on, inside the outer scope
  }
  expect(world).toEqual([]);
  {
    // A later, correct pair of scopes is not disturbed by the double end before it.
    using _outer = handlersOff();
    {
      using _inner = handlersOff();
    }
    await using send = await lock(target);
    await send(toggle()).done(); // off
    await send(toggle()).done(); // on, inside the outer scope
  }
  expect(world).toEqual([]);
  {
    // With every scope ended, handlers run again.
    await using send = await lock(target);
    await send(toggle()).done(); // off
    await send(toggle()).done(); // on
  }
  expect(world).toEqual(["light on"]);
});
it("handlersOff keeps a target's own stand-in: its dummies answer inside the scope and stay in force after it", async () => {
  const { lamp, target, toggle, world } = lampWithWorld();
  using stub = dummies(target);
  {
    using _off = handlersOff();
    await using send = await lock(target);
    await send(toggle()).done(); // on
  }
  await using send = await lock(target);
  await send(toggle()).done(); // off
  await send(toggle()).done(); // on
  expect([stub.calls(lamp.on.handlers.light).length, world]).toEqual([2, []]);
});
it("a dryRun inside handlersOff leaves its stand-ins: a target both send to runs no implementation after it", async () => {
  const { target, toggle, world } = lampWithWorld();
  using _off = handlersOff();
  dispatch(target, toggle()); // on
  await dryRun(target, toggle(), () => {
    dispatch(target, toggle()); // off
    return lampWithWorld().target;
  });
  dispatch(target, toggle()); // on
  expect(world).toEqual([]);
});
it("under handlersOff a declared transition's work answers noOutcome, so it ends a turn after its send", async () => {
  const go = defineSignal("go");
  const job = defineState<{ n: number }>()
    .name("job")
    .signals({ go })
    .variant("idle", { initial: true })
    .variant("waiting", { transitional: true })
    .variant("done", {
      async: true,
      handlers: { work: { on: "transition", args: () => ({}), outcomes: { did: ok() } } },
    })
    .build();
  defineFlow(job.idle, { signals: { go: (s) => StateResult.transition(job.done(s), job.waiting(s), job.idle(s)) } });
  const world: string[] = [];
  const target = { job: { n: 0 } };
  applyFlow(target, [job], (sm) =>
    sm.addHandler(job.done.handlers.work, async (_args, { answer }) => {
      world.push("worked");
      return answer.did();
    }),
  );
  using _off = handlersOff();
  dispatch(target, go());
  expect(String(stateVar(target.job))).toBe("job.waiting");
  await sync(target);
  expect([String(stateVar(target.job)), world]).toEqual(["job.done", []]);
});
it("a timer that throws rejects advance; time stays at its due time and later timers wait for the next call", async () => {
  const clock = new TestClock();
  const ran: number[] = [];
  clock.setTimeout(() => {
    throw new Error("boom");
  }, 5);
  clock.setTimeout(() => ran.push(8), 8);
  await expect(clock.advance(10)).rejects.toThrow("boom");
  await clock.advance(2);
  expect(ran).toEqual([]);
  await clock.advance(1);
  expect(ran).toEqual([8]);
});
