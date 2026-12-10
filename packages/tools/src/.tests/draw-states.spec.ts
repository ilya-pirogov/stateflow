import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineState, type InstanceOf } from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { driverState, media, producer, transport } from "../../../core/examples/examples";
import { microphoneState } from "../../../core/examples/microphone/microphone.state";
import { drawStates } from "..";
import { bell, dimmer, door, flap, gate, hatch, lamp, lever, lift, pump, shutter, valve } from "./draw-states-door";
import { meterState } from "./microphone-meter";

/**
 * The tools' tsconfig, whose program holds the door's file, with Node's types: the tools' program takes them only
 * through its spec files, which drawStates leaves out. TypeScript looks for them above the tsconfig, here a temporary
 * folder, so their folder is named.
 */
const tools = join(mkdtempSync(join(tmpdir(), "draw-states-")), "tsconfig.json");
writeFileSync(
  tools,
  JSON.stringify({
    extends: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
    compilerOptions: {
      typeRoots: [fileURLToPath(new URL("../../../../node_modules/@types/", import.meta.url))],
      types: ["node"],
    },
  }),
);
/** The engine's tsconfig: its program holds the examples' rows. */
const core = fileURLToPath(new URL("../../../core/tsconfig.json", import.meta.url));

describe("drawStates", () => {
  // The door shows each rule once: shut's open is a transition, the row's move to temp, then from temp its end and
  // its failed end; open's close is StateResult.ok with a failed end; shut's kick only refuses and draws no arrow,
  // jammed's kick may return props and so stays beside its move; open's kick is also a row of shopDoor, another
  // definition of the name, so it is not read.
  it("draws what listStates lists, and each row by the factories of its state's variants that its code calls, labelled with the row", () => {
    expect(drawStates([door], { tsconfig: tools })).toBe(`stateDiagram-v2
  state door {
    state "shut" as door.shut
    state "opening" as door.opening
    state "open" as door.open
    state "jammed" as door.jammed
    [*] --> door.shut
    door.opening --> door.open: open
    door.shut --> door.opening: open
    door.opening --> door.jammed: open (failed end)
    door.shut --> door.shut: knocked
    door.open --> door.shut: close
    door.open --> door.jammed: close (failed end)
    door.open --> door?: kick
    door.jammed --> door.shut: kick
    door.jammed --> door.jammed: kick, late, broke
    door.jammed --> door.shut: heard
    note right of door.open
      swing on transition: swung ok, stuck rejected
    end note
    note right of door.jammed
      listen on background: heard ok, late rejected after 500 ms, broke rejected
    end note
  }
  note right of door
    events: opened
    holds latch in bolt
  end note
  state latch {
    state "free" as latch.free
    [*] --> latch.free
  }
%% not read, drawn to door?: door.open kick
`);
  });

  it("draws a factory reached through a helper the row calls, and a row whose rows object is written outside defineFlow's call", () => {
    expect(drawStates([gate], { tsconfig: tools })).toBe(`stateDiagram-v2
  state gate {
    state "up" as gate.up
    state "down" as gate.down
    [*] --> gate.up
    gate.up --> gate.down: lower
    gate.down --> gate.up: raise
  }
`);
  });

  it("lists after the diagram a call it could not follow and draws what it did read, and draws to <state>? a row whose function it cannot follow", () => {
    // The hatch's helper calls the callback it is given, a parameter; the callback, written in the row, is read.
    // Shut's open is the function a call returns.
    const file = fileURLToPath(new URL("./draw-states-door.ts", import.meta.url));
    const line = readFileSync(file, "utf8").split("\n").indexOf("  return then(true);") + 1;
    expect(drawStates([hatch], { tsconfig: tools })).toBe(`stateDiagram-v2
  state hatch {
    state "open" as hatch.open
    state "shut" as hatch.shut
    [*] --> hatch.open
    hatch.open --> hatch.shut: shut
    hatch.shut --> hatch?: open
  }
%% not followed in hatch.open shut: ${file}:${line} then
%% not read, drawn to hatch?: hatch.shut open
`);
  });

  it("draws each transition of a row from its own temp, a factory a helper builds in an argument taking that argument's role", () => {
    expect(drawStates([lift], { tsconfig: tools })).toBe(`stateDiagram-v2
  state lift {
    state "idle" as lift.idle
    state "rising" as lift.rising
    state "falling" as lift.falling
    state "up" as lift.up
    state "down" as lift.down
    state "stuck" as lift.stuck
    [*] --> lift.idle
    lift.rising --> lift.up: call
    lift.idle --> lift.rising: call
    lift.rising --> lift.stuck: call (failed end)
    lift.falling --> lift.down: call
    lift.idle --> lift.falling: call
    lift.falling --> lift.stuck: call (failed end)
  }
`);
  });

  it("draws the node's own instance, def(ctx), in the row's variant: a temp that keeps it, and ok's next that stays", () => {
    expect(drawStates([valve], { tsconfig: tools })).toBe(`stateDiagram-v2
  state valve {
    state "shut" as valve.shut
    state "open" as valve.open
    state "stuck" as valve.stuck
    [*] --> valve.shut
    valve.shut --> valve.open: turn
    valve.shut --> valve.shut: turn, hold
    valve.shut --> valve.stuck: turn (failed end)
    valve.shut --> valve.stuck: hold (failed end)
  }
`);
  });

  it("draws an instance a row answers but did not build, bare or through StateResult.ok, as staying, and a row whose return type is any as not read", () => {
    const file = fileURLToPath(new URL("./draw-states-door.ts", import.meta.url));
    const lines = readFileSync(file, "utf8").split("\n");
    const flick = lines.indexOf("      flick: () => kept(),") + 1;
    const dim = lines.indexOf("      dim: () => StateResult.ok(kept()),") + 1;
    expect(drawStates([lamp], { tsconfig: tools })).toBe(`stateDiagram-v2
  state lamp {
    state "on" as lamp.on
    [*] --> lamp.on
    lamp.on --> lamp.on: flick, dim
    lamp.on --> lamp?: parse
  }
%% not followed in lamp.on flick: ${file}:${flick} kept
%% not followed in lamp.on dim: ${file}:${dim} kept
%% not read, drawn to lamp?: lamp.on parse
`);
  });

  it("draws both moves of a factory chosen at run time, lists a choice of a factory and a helper as not followed and draws the helper it names, and draws a stay for props typed as an intersection", () => {
    const file = fileURLToPath(new URL("./draw-states-door.ts", import.meta.url));
    const hum =
      readFileSync(file, "utf8").split("\n").indexOf("    hum: (b) => (b.level > 5 ? bell.loud : soften)(b),") + 1;
    expect(drawStates([bell], { tsconfig: tools })).toBe(`stateDiagram-v2
  state bell {
    state "quiet" as bell.quiet
    state "loud" as bell.loud
    state "soft" as bell.soft
    [*] --> bell.quiet
    bell.quiet --> bell.loud: ring
    bell.quiet --> bell.soft: ring
    bell.quiet --> bell.loud: tune
    bell.quiet --> bell.quiet: tune
    bell.quiet --> bell.loud: hum
    bell.quiet --> bell.soft: hum
  }
%% not followed in bell.quiet hum: ${file}:${hum} (b.level > 5 ? bell.loud : soften)
`);
  });

  it("draws a function written in a row where the row calls it, in that call's role, and not one that nothing calls", () => {
    expect(drawStates([shutter], { tsconfig: tools })).toBe(`stateDiagram-v2
  state shutter {
    state "down" as shutter.down
    state "rolling" as shutter.rolling
    state "up" as shutter.up
    state "stuck" as shutter.stuck
    [*] --> shutter.down
    shutter.rolling --> shutter.up: roll
    shutter.down --> shutter.rolling: roll
    shutter.rolling --> shutter.down: roll (failed end)
  }
`);
  });

  it("lists no let as not followed that holds no function", () => {
    expect(drawStates([lever], { tsconfig: tools })).toBe(`stateDiagram-v2
  state lever {
    state "off" as lever.off
    state "on" as lever.on
    [*] --> lever.off
    lever.off --> lever.on: flip
  }
`);
  });

  it("draws the rows that leave a variant in place as one arrow to itself, labelled with each row in order, beside a row's move", () => {
    expect(drawStates([dimmer], { tsconfig: tools })).toBe(`stateDiagram-v2
  state dimmer {
    state "low" as dimmer.low
    state "high" as dimmer.high
    [*] --> dimmer.low
    dimmer.low --> dimmer.low: dim, brighten, blink
    dimmer.low --> dimmer.high: brighten
  }
`);
  });

  it("draws a transition's temp and failed end that are the variant its row starts from in that variant's one arrow to itself", () => {
    expect(drawStates([pump], { tsconfig: tools })).toBe(`stateDiagram-v2
  state pump {
    state "idle" as pump.idle
    state "running" as pump.running
    [*] --> pump.idle
    pump.idle --> pump.running: prime
    pump.idle --> pump.idle: prime, prime (failed end), tap
  }
`);
  });

  it("draws the player: play, one named function of two rows, declares a transition, drawn once per arrow", () => {
    expect(drawStates([driverState], { tsconfig: core })).toBe(`stateDiagram-v2
  state driver {
    state "idle" as driver.idle
    state "activating" as driver.activating
    state "active" as driver.active
    state "failed" as driver.failed
    [*] --> driver.idle
    driver.activating --> driver.active: play
    driver.idle --> driver.activating: play
    driver.activating --> driver.failed: play (failed end)
    driver.activating --> driver.idle: stop
    driver.active --> driver.idle: stop
    driver.active --> driver.active: loaded
    driver.failed --> driver.activating: play
    driver.failed --> driver.idle: stop
    note right of driver.active
      fetchManifest on transition: loaded ok, noManifest rejected
      attach on enter: attached ok
      detach on exit: detached ok
    end note
  }
  note right of driver
    events: playing, failed
  end note
`);
  });

  it("draws the session: media's rows enter the transport's and the producers' variants they build, labelled with the row", () => {
    expect(drawStates([media, transport, producer], { tsconfig: core })).toBe(`stateDiagram-v2
  state media {
    state "idle" as media.idle
    state "opening" as media.opening
    state "active" as media.active
    [*] --> media.idle
    media.opening --> media.active: open
    media.idle --> media.opening: open
    media.opening --> media.idle: open (failed end)
    media.opening --> media.idle: close
    media.active --> media.active: addProducer, addProducer (failed end), removeProducer
    media.active --> media.idle: close
  }
  note right of media
    holds transport in transport
    holds producer in producers
  end note
  state transport {
    state "closed" as transport.closed
    state "open" as transport.open
    [*] --> transport.closed
    [*] --> transport.open: media.idle open
    [*] --> transport.closed: media.opening close
    [*] --> transport.closed: media.active close
    transport.open --> transport.open: opened
    note right of transport.open
      connect on transition: opened ok
      closeSocket on exit: disconnected ok
    end note
  }
  state producer {
    state "creating" as producer.creating
    state "active" as producer.active
    state "failed" as producer.failed
    [*] --> producer.active: media.active addProducer
    [*] --> producer.creating: media.active addProducer
    [*] --> producer.failed: media.active addProducer (failed end)
    producer.active --> producer.active: pause, resume, created
    note right of producer.active
      produce on transition: created ok
      pauseOrResume on update: applied ok
      closeProducer on exit: closed ok
    end note
  }
  note right of producer
    events: sending
  end note
`);
  });

  it("draws the microphone example from its source alone, as the file beside the example shows it", async () => {
    await expect(drawStates([microphoneState], { tsconfig: core })).toMatchFileSnapshot(
      "../../../core/examples/microphone/microphone.mmd",
    );
  });

  it("draws a row under takes from the variant that takes the outcome, labelled by the outcome's name, for the handler its entry's from returns", () => {
    expect(drawStates([meterState], { tsconfig: tools })).toBe(`stateDiagram-v2
  state meter {
    state "idle" as meter.idle
    state "measuring" as meter.measuring
    [*] --> meter.idle
    meter.idle --> meter.measuring: gotStream
    meter.idle --> meter.measuring: gotFallbackStream
  }
`);
  });

  it("draws as not read a variant given spread or typed as the bare StateVariant, and lists a call of a name typed bare as not followed", () => {
    const file = fileURLToPath(new URL("./draw-states-door.ts", import.meta.url));
    const line = readFileSync(file, "utf8").split("\n").indexOf("      anyDown(f);") + 1;
    expect(drawStates([flap], { tsconfig: tools })).toBe(`stateDiagram-v2
  state flap {
    state "down" as flap.down
    state "up" as flap.up
    state "stuck" as flap.stuck
    [*] --> flap.down
    flap.down --> flap?: lift
    flap.up --> flap.down: drop
    flap.stuck --> flap?: lift
  }
%% not read, drawn to flap?: flap.down lift
%% not followed in flap.up drop: ${file}:${line} anyDown
%% not followed in flap.up drop: ${file}:${line + 1} anyFlap
%% not read, drawn to flap?: flap.stuck lift
`);
  });

  it("names every state a prop may hold in its holder's note", () => {
    const tape = defineState<{ n: number }>().name("tape").variant("stopped", { initial: true }).build();
    const disc = defineState<{ n: number }>().name("disc").variant("stopped", { initial: true }).build();
    const deck = defineState<{ slot: InstanceOf<typeof tape> | InstanceOf<typeof disc> | null }>()
      .name("deck")
      .holds({ slot: [tape, disc] })
      .variant("idle", { initial: true })
      .build();
    expect(drawStates([deck], { tsconfig: tools })).toBe(`stateDiagram-v2
  state deck {
    state "idle" as deck.idle
    [*] --> deck.idle
  }
  note right of deck
    holds tape or disc in slot
  end note
  state tape {
    state "stopped" as tape.stopped
    [*] --> tape.stopped
  }
  state disc {
    state "stopped" as disc.stopped
    [*] --> disc.stopped
  }
`);
  });
});
