import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  type FlowConfig,
  listen,
  lock,
  ok,
  ResultKind,
  StateResult,
  settled,
  stateVar,
} from "@state-flow/core";
import { expect, it } from "vitest";
import { dryRun, dummies, recordEvents, TestClock } from "..";

it("now reads the clock's time, which only advance moves", async () => {
  const clock = new TestClock();
  await clock.advance(250);
  await clock.idle();
  expect(clock.now).toBe(250);
});
it("send resolves with the end, a refusal included, once the deliveries ran; on a silent world it waits for the clock", async () => {
  const signals = { go: defineSignal("go"), stop: defineSignal("stop") };
  const job = defineState<{ n: number }>()
    .name("job")
    .signals(signals)
    .variant("idle", { initial: true })
    .variant("waiting", { transitional: true })
    .variant("done", { async: true })
    .events({ job: (_before, after) => String(stateVar(after)) })
    .build();
  defineFlow(job.idle, {
    signals: {
      go: (s) => StateResult.transition(job.done(s), job.waiting(s), job.idle(s), { timeoutMs: 100 }),
      stop: () => StateResult.rejected("nothing to stop"),
    },
  });
  defineFlow(job.done, { handlers: { work: { on: "transition", args: () => ({}), outcomes: { did: ok() } } } });
  const clock = new TestClock();
  const target = { job: { n: 0 } };
  applyFlow(target, [job], () => {}, { timers: clock });
  // Unscripted, the work never answers.
  using _world = dummies(target);
  const events: string[] = [];
  listen(target, job.events.job, (event) => events.push(event));
  expect((await clock.send(target, signals.stop())).kind).toBe(ResultKind.Rejected);
  let ended = false;
  const going = clock.send(target, signals.go()).then((result) => {
    ended = true;
    return result;
  });
  await clock.idle();
  expect([ended, String(stateVar(target.job))]).toEqual([false, "job.waiting"]);
  await clock.advance(100);
  await going;
  // The timeout's failed end committed, and its event was delivered before send resolved.
  expect(events).toEqual(["job.waiting", "job.idle"]);
});
it("recordEvents keeps the order of deliveries across the events it records", async () => {
  const say = defineSignal<{ word: string; n: number }>("say");
  const speaker = defineState<{ word: string; n: number }>()
    .name("speaker")
    .signals({ say })
    .variant("idle", { initial: true })
    .events({
      a: (before, after) => (after?.word === "a" ? after.n : undefined),
      b: (before, after) => (after?.word === "b" ? after.n : undefined),
      c: (before, after) => (after?.word === "c" ? after.n : undefined),
    })
    .build();
  defineFlow(speaker.idle, { signals: { say: (s, { word, n }) => ({ ...s, word, n }) } });
  const target = { speaker: { word: "", n: 0 } };
  applyFlow(target, [speaker], () => {});
  const records = recordEvents(target, speaker.events.a, speaker.events.b);
  // Each word under a lock of its own: a lock's release delivers the events of what changed under it, so one lock over
  // all four would record only the last word.
  for (const [word, n] of [
    ["a", 1],
    ["c", 2],
    ["b", 3],
    ["a", 4],
  ] as const) {
    await using send = await lock(target);
    send(say({ word, n }));
  }
  await settled(target);
  expect(records).toEqual([
    ["speaker.a", 1],
    ["speaker.b", 3],
    ["speaker.a", 4],
  ]);
});
it("dryRun asks a product that has no implementation of its declared handlers yet", async () => {
  const flick = defineSignal("flick");
  const lamp = defineState<{ n: number }>()
    .name("lamp")
    .signals({ flick })
    .variant("off", { initial: true })
    .variant("on")
    .build();
  defineFlow(lamp.off, { signals: { flick: (s) => lamp.on(s) } });
  defineFlow(lamp.on, { handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } } });
  const build = (flow: FlowConfig) => {
    const target = { lamp: { n: 0 } };
    applyFlow(target, [lamp], () => {}, { ...flow, logHandlers: [() => {}] });
    return target;
  };

  expect(await dryRun(build({}), flick(), build)).toMatchObject({
    result: { kind: "OK" },
    changes: [{ node: "lamp" }],
  });
});
