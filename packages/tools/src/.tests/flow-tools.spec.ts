import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addFlowTap,
  applyFlow,
  Box,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type FlowConfig,
  type Infer,
  type InstanceOf,
  type Items,
  ignored,
  isIn,
  lock,
  ok,
  ResultKind,
  StateResult,
  threw,
  timedOut,
} from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { Player, recordingWorld, Session } from "../../../core/examples/examples";
import { definitions, subject } from "../../../core/examples/flows";
import { microphoneState } from "../../../core/examples/microphone/microphone.state";
import { dryRun, dummies, flowReport, handlersOff, printStates, recordSessions, reportChanges, TestClock } from "..";
import { compareJson } from "../compare";
import { meterState } from "./microphone-meter";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const checkedIn = path("../../../core/examples/report.txt");
// The examples keep their signals to themselves; a signal made by name reaches the reducers of that name.
const open = defineSignal("open");
const addProducer = defineSignal<{ key: string; track: Box<{ id: string }> }>("addProducer");
const removeProducer = defineSignal<{ key: string }>("removeProducer");
const stop = defineSignal("stop");
const close = defineSignal("close");

/** The calls of handlers on `target` that the tap is told, as "<kind> <node> <name>", until the returned function is called. */
function handledOn(target: object): { told: string[]; remove: () => void } {
  const told: string[] = [];
  const remove = addFlowTap({
    dispatched() {},
    handled(handledTarget, kind, call) {
      if (handledTarget === target) {
        told.push(`${kind} ${call.name}`);
      }
    },
    ended() {},
  });
  return { told, remove };
}

describe("the flow report", () => {
  it("of the engine's examples is checked in and current", () => {
    expect(reportChanges(readFileSync(checkedIn, "utf8"), flowReport(definitions))).toEqual({
      stale: false,
      added: [],
      removed: [],
    });
  });
  it("gives one sorted fact per line, and a change of the model as the lines it adds and removes", () => {
    const toggle = defineSignal("toggle");
    const lamp = defineState<{ watts: number }>()
      .name("lamp")
      .signals({ toggle })
      .variant("on")
      .variant("off", { initial: true })
      .build();
    defineFlow(lamp.off, { signals: { toggle: (s) => lamp.on(s) } });
    defineFlow(lamp.on, {
      signals: { toggle: (s) => lamp.off(s) },
      handlers: {
        dim: {
          on: "enter",
          args: () => ({}),
          outcomes: { dimmed: ok<{ watts: number }>().row((s, { watts }) => ({ ...s, watts })) },
        },
      },
    });
    const report = flowReport([lamp]);
    expect(report).toBe(
      [
        "lamp.off",
        "lamp.off initial",
        "lamp.off reducer toggle",
        "lamp.on",
        "lamp.on handler dim enter",
        "lamp.on reducer lamp.on.dim:dimmed",
        "lamp.on reducer toggle",
        "lamp.on.dim outcome dimmed ok",
        "",
      ].join("\n"),
    );
    const older = report
      .replace("lamp.on.dim outcome dimmed ok\n", "lamp.on.dim outcome bright ok\n")
      .replaceAll("\n", "\r\n");
    expect(reportChanges(older, report)).toEqual({
      stale: true,
      added: ["lamp.on.dim outcome dimmed ok"],
      removed: ["lamp.on.dim outcome bright ok"],
    });
  });
  it("lists a variant's rows of facts and outcomes, its handlers with their moments and their outcomes with their kinds, and a definition's events and what its props hold", () => {
    const plug = defineSignal("plug");
    const bulb = defineState<{ watts: number }>().name("bulb").variant("off", { initial: true }).build();
    const lamp = defineState<{ volts: number; bulb: InstanceOf<typeof bulb> | null }>()
      .name("lamp")
      .signals({ plug })
      .facts({ mains: defineFact<{ volts: number }>("mains") })
      .holds({ bulb })
      .variant("off", { initial: true })
      .variant("warming")
      .events({ plugged: (before, after) => (isIn(after, "warming") && !isIn(before, "warming") ? {} : undefined) })
      .build();
    defineFlow(lamp.off, {
      signals: { plug: (s) => lamp.warming(s) },
      facts: { mains: (s, { volts }) => ({ ...s, volts }) },
    });
    defineFlow(lamp.warming, {
      handlers: {
        glow: { on: "enter", args: () => ({}), outcomes: { glowing: ok(), dim: ignored() } },
        warm: {
          on: "background",
          args: () => ({}),
          outcomes: {
            lit: ok().row((s) => lamp.off(s)),
            cold: timedOut(1000).row((s) => lamp.off(s)),
            fused: threw().row((s) => lamp.off(s)),
          },
        },
      },
    });
    expect(flowReport([lamp])).toBe(
      [
        "bulb.off",
        "bulb.off initial",
        "lamp event plugged",
        "lamp holds bulb bulb",
        "lamp.off",
        "lamp.off initial",
        "lamp.off reducer mains",
        "lamp.off reducer plug",
        "lamp.warming",
        "lamp.warming handler glow enter",
        "lamp.warming handler warm background",
        "lamp.warming reducer lamp.warming.warm:cold",
        "lamp.warming reducer lamp.warming.warm:fused",
        "lamp.warming reducer lamp.warming.warm:lit",
        "lamp.warming.glow outcome dim ignored",
        "lamp.warming.glow outcome glowing ok",
        "lamp.warming.warm outcome cold rejected timedOut 1000",
        "lamp.warming.warm outcome fused rejected",
        "lamp.warming.warm outcome lit ok",
        "",
      ].join("\n"),
    );
  });
  it("lists a row an outcome's declaration carries and a row under takes by its handler's id and its outcome, <variant> reducer <handler id>:<outcome>", () => {
    expect(flowReport([microphoneState, meterState])).toBe(
      [
        "meter.idle",
        "meter.idle initial",
        "meter.idle reducer microphone.live.openStream:gotFallbackStream",
        "meter.idle reducer microphone.live.openStream:gotStream",
        "meter.measuring",
        "microphone event failed",
        "microphone event opened",
        "microphone.failed",
        "microphone.failed reducer open",
        "microphone.failed reducer setEnabled",
        "microphone.live",
        "microphone.live handler applyEnabled update",
        "microphone.live handler openStream background",
        "microphone.live handler resetCanceller call",
        "microphone.live reducer close",
        "microphone.live reducer microphone.live.openStream:gotFallbackStream",
        "microphone.live reducer microphone.live.openStream:gotStream",
        "microphone.live reducer microphone.live.openStream:nothingAsked",
        "microphone.live reducer microphone.live.openStream:refused",
        "microphone.live reducer resetEcho",
        "microphone.live reducer setEnabled",
        "microphone.live reducer streamEnded",
        "microphone.live.applyEnabled outcome applied ok",
        "microphone.live.applyEnabled outcome ended ignored",
        "microphone.live.applyEnabled outcome noStream ignored",
        "microphone.live.openStream outcome gotFallbackStream ok",
        "microphone.live.openStream outcome gotStream ok",
        "microphone.live.openStream outcome nothingAsked ignored",
        "microphone.live.openStream outcome refused rejected",
        "microphone.live.resetCanceller outcome noCanceller rejected",
        "microphone.live.resetCanceller outcome reset ok",
        "microphone.off",
        "microphone.off initial",
        "microphone.off reducer open",
        "microphone.off reducer setEnabled",
        "",
      ].join("\n"),
    );
  });
  it("lists, for a prop that holds one of several states, a line per state it may hold", () => {
    const tape = defineState<{ n: number }>().name("tape").variant("stopped", { initial: true }).build();
    const disc = defineState<{ n: number }>().name("disc").variant("stopped", { initial: true }).build();
    const deck = defineState<{ slot: InstanceOf<typeof tape> | InstanceOf<typeof disc> | null }>()
      .name("deck")
      .holds({ slot: [tape, disc] })
      .variant("idle", { initial: true })
      .build();
    expect(flowReport([deck])).toBe(
      [
        "deck holds slot disc",
        "deck holds slot tape",
        "deck.idle",
        "deck.idle initial",
        "disc.stopped",
        "disc.stopped initial",
        "tape.stopped",
        "tape.stopped initial",
        "",
      ].join("\n"),
    );
  });
});

/**
 * The session of the engine's examples (examples.ts) on declared handlers, since dryRun lists only declared handlers
 * and the examples register theirs with adders: media opens a transport, whose transition handler connects, and holds
 * a producer per track, whose transition handler produces; leaving open closes the socket,
 * and leaving active the producer.
 */
const declaredTransport = defineState<{ socket: Box<object> | null }>()
  .name("transport")
  .variant("closed", { initial: true })
  .variant("open", { async: true })
  .stringRepr((t) => (t.socket === null ? "no socket" : "socket"))
  .build();
const declaredTransportOpen = defineFlow(declaredTransport.open, {
  handlers: {
    connect: {
      on: "transition",
      args: () => ({}),
      outcomes: { connected: ok<{ socket: Box<object> }>().row((t, { socket }) => ({ ...t, socket })) },
    },
    closeSocket: { on: "exit", args: () => ({}), outcomes: { socketClosed: ok() } },
  },
});
const declaredProducer = defineState<{ track: Box<{ id: string }> }>()
  .name("producer")
  .variant("creating", { transitional: true })
  .variant("active", { async: true })
  .variant("failed")
  .build();
const declaredProducerActive = defineFlow(declaredProducer.active, {
  handlers: {
    produce: { on: "transition", args: () => ({}), outcomes: { produced: ok() } },
    closeProducer: { on: "exit", args: () => ({}), outcomes: { producerClosed: ok() } },
  },
});
const declaredMedia = defineState<{
  transport: InstanceOf<typeof declaredTransport>;
  producers: Items<typeof declaredProducer>;
}>()
  .name("media")
  .signals({ open, addProducer, removeProducer, close })
  .holds({ transport: declaredTransport, producers: declaredProducer })
  .variant("idle", { initial: true })
  .variant("opening", { transitional: true })
  .variant("active")
  .build();
const closedMedia = () =>
  declaredMedia.idle({ transport: declaredTransport.closed({ socket: null }), producers: declaredProducer.items() });
defineFlow(declaredMedia.idle, {
  signals: {
    open: (s) =>
      StateResult.transition(
        declaredMedia.active({ ...s, transport: declaredTransport.open({ socket: null }) }),
        declaredMedia.opening(s),
        declaredMedia.idle(s),
      ),
  },
});
defineFlow(declaredMedia.active, {
  signals: {
    addProducer: (s, { key, track }) =>
      s.producers.has(key)
        ? StateResult.rejected(`${key} already exists`)
        : StateResult.transition(
            declaredMedia.active({ ...s, producers: s.producers.with(key, declaredProducer.active({ track })) }),
            declaredMedia.active({ ...s, producers: s.producers.with(key, declaredProducer.creating({ track })) }),
            declaredMedia.active({ ...s, producers: s.producers.with(key, declaredProducer.failed({ track })) }),
          ),
    removeProducer: (s, { key }) => declaredMedia.active({ ...s, producers: s.producers.without(key) }),
    close: closedMedia,
  },
});
/** A session on the declared media, whose implementations record each call of the world in `calls`. */
class DeclaredSession {
  readonly media: Infer<typeof declaredMedia> = {
    transport: declaredTransport.closed({ socket: null }),
    producers: declaredProducer.items(),
  };

  constructor(calls: string[], flow: FlowConfig = {}) {
    applyFlow(
      this,
      [declaredMedia],
      (sm) => {
        sm.implement(declaredTransportOpen.connect, async (_args, { answer }) => {
          calls.push("connect");
          return answer.connected({ socket: Box.of({}) });
        });
        sm.implement(declaredTransportOpen.closeSocket, (_args, { answer }) => {
          calls.push("close socket");
          return answer.socketClosed();
        });
        sm.implement(declaredProducerActive.produce, async (_args, { answer }) => {
          calls.push("produce");
          return answer.produced();
        });
        sm.implement(declaredProducerActive.closeProducer, (_args, { answer }) => {
          calls.push("close producer");
          return answer.producerClosed();
        });
      },
      flow,
    );
  }

  async open(): Promise<void> {
    await using send = await lock(this);
    await send(open()).expect(ResultKind.OK).done();
  }

  async addProducer(key: string): Promise<void> {
    await using send = await lock(this);
    await send(addProducer({ key, track: Box.of({ id: key }) }))
      .expect(ResultKind.OK)
      .done();
  }

  async close(): Promise<void> {
    await using send = await lock(this);
    await send(close()).expect(ResultKind.OK).done();
  }
}

describe("dryRun", () => {
  it("tells what a signal would do in three states of the session, with the real object unchanged and no handler run", async () => {
    const calls: string[] = [];
    const build = (flow: FlowConfig) => new DeclaredSession(calls, flow);
    const idle = new DeclaredSession(calls);
    const transition = await dryRun(idle, open(), build);
    expect(transition).toMatchObject({
      result: { kind: "InTransition", message: null, code: null },
      transition: "temp",
      changes: [{ node: "media" }],
      handlers: [{ variant: "transport.open", kind: "transition", name: "connect" }],
      events: [],
    });
    expect(JSON.parse(transition.changes[0]?.next ?? "")).toMatchObject({ $state: "media.opening" });
    const session = new DeclaredSession(calls);
    await session.open();
    await session.addProducer("cam");
    const [before, callsBefore] = [printStates(session), [...calls]];
    const plain = await dryRun(session, removeProducer({ key: "cam" }), build);
    expect(plain).toMatchObject({
      result: { kind: "OK", message: null, code: null },
      changes: [{ node: "media" }, { node: "media.producers[cam]", next: '{"$undefined":true}' }],
      handlers: [{ variant: "producer.active", kind: "exit", name: "closeProducer" }],
    });
    expect(plain.transition).toBeUndefined();
    const refused = await dryRun(session, addProducer({ key: "cam", track: Box.of({ id: "cam" }) }), build);
    expect(refused).toMatchObject({
      result: { kind: "Rejected", message: "cam already exists" },
      changes: [],
      handlers: [],
    });
    expect(printStates(session)).toBe(before);
    expect(calls).toEqual(callsBefore);
  });
  it("names the declared events the step would decide, by node and event", async () => {
    const bump = defineSignal("bump");
    const counter = defineState<{ n: number }>()
      .name("counter")
      .signals({ bump })
      .variant("on", { initial: true })
      .events({
        grew: (before, after) =>
          before !== undefined && after !== undefined && after.n > before.n ? after.n : undefined,
      })
      .build();
    defineFlow(counter.on, { signals: { bump: (c) => ({ n: c.n + 1 }) } });
    const build = (flow: FlowConfig) => {
      const target = { counter: { n: 0 } };
      applyFlow(target, [counter], () => {}, flow);
      return target;
    };
    const answer = await dryRun(build({ timers: new TestClock() }), bump(), build);
    expect(answer.events).toEqual([{ node: "counter", event: "counter.grew" }]);
  });
  it("is refused with the reason while a transition is pending", async () => {
    const player = new Player(recordingWorld().world);
    const playing = player.play("https://example.com/slow").catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The builder is never called: the refusal comes first.
    await expect(dryRun(player, stop(), subject.build)).rejects.toThrow("a transition is pending on the target");
    await player.stop();
    await playing;
    await expect(dryRun(player, stop(), subject.build)).resolves.toMatchObject({
      result: { kind: "Ignored" },
    });
  });
  it("leaves the target's own handlers on while it waits, for the target and for another object", async () => {
    const calls: string[] = [];
    const [session, other] = [new DeclaredSession(calls), new DeclaredSession(calls)];
    const opened = (async () => {
      await Promise.resolve();
      await Promise.resolve();
      return other.open();
    })();
    await Promise.all([dryRun(session, open(), (flow) => new DeclaredSession(calls, flow)), session.open(), opened]);
    expect(calls).toEqual(["connect", "connect"]);
    const active = "media.active(transport=transport.open(socket) producers=Items(0){})";
    expect([String(session.media), String(other.media)]).toEqual([active, active]);
  });
  it("lists the handlers the real step calls, in its order: the work's transition handlers and the exits", async () => {
    const calls: string[] = [];
    const build = (flow: FlowConfig) => new DeclaredSession(calls, flow);
    const session = new DeclaredSession(calls);
    await session.open();
    const adding = await dryRun(session, addProducer({ key: "cam", track: Box.of({ id: "cam" }) }), build);
    expect(adding.handlers).toEqual([{ variant: "producer.active", kind: "transition", name: "produce" }]);
    await session.addProducer("cam");
    await session.addProducer("mic");
    const closing = await dryRun(session, close(), build);
    const { told, remove } = handledOn(session);
    await session.close();
    remove();
    expect(told).toEqual(["exit media.producers[mic]", "exit media.producers[cam]", "exit media.transport"]);
    expect(closing.handlers.map(({ variant, name }) => `${variant} ${name}`)).toEqual([
      "producer.active closeProducer",
      "producer.active closeProducer",
      "transport.open closeSocket",
    ]);
  });
  it("lists the update handler of a node that changed only because a nested state its builder reads changed, as the engine runs it", async () => {
    const bump = defineSignal("bump");
    const kid = defineState<{ n: number }>().name("kid").signals({ bump }).variant("on", { initial: true }).build();
    const mom = defineState<{ kid: InstanceOf<typeof kid> }>()
      .name("mom")
      .signals({ bump })
      .holds({ kid })
      .variant("on", { initial: true })
      .build();
    const kidOn = defineFlow(kid.on, {
      signals: { bump: (s) => kid.on({ n: s.n + 1 }) },
      handlers: { kidUpdate: { on: "update", args: (k) => ({ n: k.n }), outcomes: { kidUpdated: ok() } } },
    });
    const momOn = defineFlow(mom.on, {
      signals: { bump: () => StateResult.ignored() },
      handlers: { momUpdate: { on: "update", args: (m) => ({ kid: m.kid }), outcomes: { momUpdated: ok() } } },
    });
    const build = (flow: FlowConfig) => {
      const target = { mom: { kid: kid.on({ n: 0 }) } };
      applyFlow(
        target,
        [mom],
        (sm) => {
          sm.implement(momOn.momUpdate, (_args, { answer }) => answer.momUpdated());
          sm.implement(kidOn.kidUpdate, (_args, { answer }) => answer.kidUpdated());
        },
        flow,
      );
      return target;
    };
    const target = build({});
    const answer = await dryRun(target, bump(), build);
    const { told, remove } = handledOn(target);
    {
      await using send = await lock(target);
      await send(bump()).done();
    }
    remove();
    expect(told).toEqual(["update mom", "update mom.kid"]);
    expect(answer.handlers).toEqual([
      { variant: "mom.on", kind: "update", name: "momUpdate" },
      { variant: "kid.on", kind: "update", name: "kidUpdate" },
    ]);
  });
  it("answers for the signal alone when the build sends one, a transition included", async () => {
    const go = defineSignal("go");
    const bump = defineSignal("bump");
    const box = defineState<{ n: number }>().name("goBox").signals({ go }).variant("a", { initial: true }).build();
    const aux = defineState<{ k: number }>().name("bumpBox").signals({ bump }).variant("on", { initial: true }).build();
    const boxA = defineFlow(box.a, {
      signals: { go: (s) => ({ n: s.n + 1 }) },
      handlers: { goUpdate: { on: "update", args: (s) => ({ n: s.n }), outcomes: { goUpdated: ok() } } },
    });
    const auxOn = defineFlow(aux.on, {
      signals: { bump: (s) => ({ k: s.k + 1 }) },
      handlers: { bumpUpdate: { on: "update", args: (s) => ({ k: s.k }), outcomes: { bumpUpdated: ok() } } },
    });
    const make = (sendInBuild: boolean) => (flow: FlowConfig) => {
      const target = { goBox: { n: 0 }, bumpBox: { k: 0 } };
      applyFlow(
        target,
        [box, aux],
        (sm) => {
          sm.implement(boxA.goUpdate, (_args, { answer }) => answer.goUpdated());
          sm.implement(auxOn.bumpUpdate, (_args, { answer }) => answer.bumpUpdated());
        },
        flow,
      );
      if (sendInBuild) {
        dispatch(target, bump());
      }
      return target;
    };
    const target = make(false)({});
    const sending = await dryRun(target, go(), make(true));
    expect(sending.handlers.map(({ name }) => name)).toEqual(["goUpdate"]);
    const calls: string[] = [];
    const opening = (flow: FlowConfig) => {
      const second = new DeclaredSession(calls, flow);
      dispatch(second, open());
      return second;
    };
    const closing = await dryRun(new DeclaredSession(calls), close(), opening);
    expect(closing.handlers.map(({ name }) => name)).toEqual(["closeSocket"]);
  });
  it("is refused by the engine's SF019 when a transition the build declared waits for a work no stand-in answers", async () => {
    const calls: string[] = [];
    // The build's own dummies leave the transition handler's call open.
    const opening = (flow: FlowConfig) => {
      const second = new DeclaredSession(calls, flow);
      dummies(second);
      dispatch(second, open());
      return second;
    };
    await expect(dryRun(new DeclaredSession(calls), close(), opening)).rejects.toMatchObject({ code: "SF019" });
  });
});

it("compareJson lists the paths where two JSON values differ, with each side", () => {
  expect(compareJson({ a: [1, 2], b: { c: "x" } }, { a: [1, 3], b: {}, d: null })).toEqual([
    { path: ["a", "1"], left: 2, right: 3 },
    { path: ["b", "c"], left: "x", right: undefined },
    { path: ["d"], left: undefined, right: null },
  ]);
  expect(compareJson([], {})).toEqual([{ path: [], left: [], right: {} }]);
  expect(compareJson({ a: [1] }, { a: [1] })).toEqual([]);
});

describe("the command, from a shell, on the engine's examples", { timeout: 60_000 }, () => {
  const viteNode = path("../../../../node_modules/vite-node/vite-node.mjs");
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [viteNode, "--config", path("../../vitest.config.ts"), path("../flow-command.ts"), ...args],
      {
        encoding: "utf8",
      },
    );
  const module = path("../../../core/examples/flows.ts");
  const dir = mkdtempSync(join(tmpdir(), "flow-command-"));
  it("describe writes the report, and with --check fails on a stale one", () => {
    const report = join(dir, "report.txt");
    expect(run("describe", module, report).status).toBe(0);
    expect(readFileSync(report, "utf8")).toBe(readFileSync(checkedIn, "utf8"));
    writeFileSync(report, readFileSync(checkedIn, "utf8").replace("media.idle reducer open\n", ""));
    const stale = run("describe", module, report, "--check");
    expect([stale.status, JSON.parse(stale.stdout)]).toEqual([
      1,
      { stale: true, added: ["media.idle reducer open"], removed: [] },
    ]);
  });
  it("dry-run answers for states given as a print, and fails on states that hold a transitional variant", async () => {
    const session = new Session(recordingWorld().world);
    await session.open();
    await session.addProducer("cam", { id: "cam" });
    const states = join(dir, "states.json");
    writeFileSync(states, printStates(session));
    const answer = run("dry-run", module, states, "removeProducer", '{"key":"cam"}');
    expect(answer.status).toBe(0);
    expect(JSON.parse(answer.stdout)).toMatchObject({
      result: { kind: "OK" },
      changes: [{ node: "media" }, { node: "media.producers[cam]" }],
      // The declared handler the step would call, which the dry run stands in for.
      handlers: [{ variant: "producer.active", kind: "exit", name: "closeProducer" }],
    });
    writeFileSync(states, printStates(session).replace('"$state":"media.active"', '"$state":"media.opening"'));
    const refused = run("dry-run", module, states, "close", "{}");
    expect([refused.status, refused.stdout]).toEqual([1, ""]);
  });
  it("prints its answer alone on stdout when the module it loads writes to the console", () => {
    const loud = join(dir, "loud.ts");
    writeFileSync(loud, `export { definitions, subject } from ${JSON.stringify(module)};\nconsole.log("loaded");\n`);
    const checked = run("describe", loud, checkedIn, "--check");
    expect([checked.status, JSON.parse(checked.stdout)]).toEqual([0, { stale: false, added: [], removed: [] }]);
    expect(checked.stderr).toContain("loaded");
  });
  it("walk prints the walk's report", () => {
    const walked = run("walk", module, '{"depth":3,"runs":1,"runLength":4,"seed":1}');
    expect(walked.status).toBe(0);
    expect(JSON.parse(walked.stdout)).toMatchObject({ seed: 1, failure: null });
  });
  it("replay prints a record's differences, and compare those of two prints", async () => {
    const record = join(dir, "record.json");
    const [first, second] = [join(dir, "first.json"), join(dir, "second.json")];
    {
      using _off = handlersOff();
      using recording = recordSessions();
      const clock = new TestClock();
      const target = subject.build({ timers: clock });
      await clock.send(target, open());
      writeFileSync(first, printStates(target));
      await clock.send(target, addProducer({ key: "cam", track: Box.of({ id: "cam" }) }));
      writeFileSync(second, printStates(target));
      writeFileSync(record, recording.record(target));
    }
    const replayed = run("replay", module, record);
    expect([replayed.status, JSON.parse(replayed.stdout)]).toEqual([0, []]);
    const same = run("compare", first, first);
    expect([same.status, JSON.parse(same.stdout)]).toEqual([0, []]);
    const differ = run("compare", first, second);
    expect(differ.status).toBe(1);
    expect(JSON.parse(differ.stdout)).toEqual(
      compareJson(JSON.parse(readFileSync(first, "utf8")), JSON.parse(readFileSync(second, "utf8"))),
    );
    expect(JSON.parse(differ.stdout).length).toBeGreaterThan(0);
  });
});
