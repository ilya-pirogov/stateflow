import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyFlow, type FlowConfig, type InstanceOf, lock, type Signal } from "@state-flow/core";
import { describe, expect, it } from "vitest";
import {
  microphoneFacts,
  microphoneSignals,
  microphoneState,
  type OpenStream,
} from "../../../core/examples/microphone/microphone.state";
import { drawStates, standInBox, walk } from "..";
import { door } from "./draw-states-door";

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
  it("draws what listStates lists, and a row that returns props as staying, read by the checker", () => {
    expect(drawStates([door], { tsconfig: tools })).toBe(`stateDiagram-v2
  state door {
    state "shut" as door.shut
    state "opening" as door.opening
    state "open" as door.open
    state "jammed" as door.jammed
    [*] --> door.shut
    door.shut --> door?: open
    door.shut --> door.shut: knocked
    door.open --> door?: close
    door.jammed --> door?: kick
    door.jammed --> door?: heard
    door.jammed --> door.jammed: late
    note right of door.open
      swing on transition: swung ok, stuck rejected
    end note
    note right of door.jammed
      listen on background: heard ok, late rejected after 500 ms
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
%% not read, drawn to door?: door.shut open
%% not read, drawn to door?: door.open close
%% not read, drawn to door?: door.jammed kick
%% not read, drawn to door?: door.jammed heard
`);
  });

  it("reads no row that another definition of the same name in the program also has", () => {
    // The program's other door takes open by staying; this door's open is a transition.
    expect(drawStates([door], { tsconfig: tools })).toContain("    door.shut --> door?: open\n");
  });

  it("draws a transition's targets from a walk's moves, and its end from the temporary variant", () => {
    const diagram = drawStates([door], {
      tsconfig: tools,
      moves: [
        { state: "door", from: "shut", message: "open", to: "opening" },
        { state: "door", from: "opening", message: "open", to: "open" },
      ],
    });
    expect(diagram).toContain("    door.shut --> door.opening: open\n    door.shut --> door.shut: knocked\n");
    expect(diagram).toContain("    door.opening --> door.open: open\n");
    expect(diagram).not.toContain("door?: door.shut open");
  });

  it("draws a row the checker cannot read from a walk's moves, an outcome's under the outcome's name", () => {
    const diagram = drawStates([door], {
      tsconfig: tools,
      moves: [
        { state: "door", from: "open", message: "close", to: "shut" },
        { state: "door", from: "jammed", message: "door.jammed.listen:heard", to: "shut" },
      ],
    });
    expect(diagram).toContain("    door.open --> door.shut: close\n");
    expect(diagram).toContain("    door.jammed --> door.shut: heard\n");
    expect(diagram).not.toContain("door?: door.open close");
    expect(diagram).not.toContain("door?: door.jammed heard");
  });

  it("lists a row drawn from a walk's moves alone, as the walk may not have taken all of its moves", () => {
    // kick stays until the third kick, then goes to shut; this walk saw only the stay.
    const diagram = drawStates([door], {
      tsconfig: tools,
      moves: [{ state: "door", from: "jammed", message: "kick", to: "jammed" }],
    });
    expect(diagram).toContain("    door.jammed --> door.jammed: kick\n");
    expect(diagram).toContain("\n%% only the moves a walk took: door.jammed kick\n");
  });

  it("draws the microphone example from a walk of it, as the file beside the example shows it", async () => {
    const stream = standInBox<OpenStream>("stream");
    const send = (signal: Signal) => async (target: object) => {
      await using sending = await lock(target);
      await sending(signal).done();
    };
    const { fixedPoint, moves } = await walk(
      {
        build(flow: FlowConfig) {
          const target = {
            microphone: microphoneState.off({
              constraints: false,
              stream: null,
              fallback: false,
              enabled: true,
              error: null,
            }),
          };
          applyFlow(target, [microphoneState], () => {}, flow);
          return target;
        },
        definitions: [microphoneState],
        actions: {
          // done() waits for openStream's fold: awaited with the lock released, so the microphone takes signals meanwhile.
          open: {
            call: async (target) => {
              const sending = await lock(target);
              const done = sending(microphoneSignals.open({ constraints: true })).done();
              await sending[Symbol.asyncDispose]();
              await done;
            },
          },
          close: { call: send(microphoneSignals.close()) },
          mute: { call: send(microphoneSignals.setEnabled({ enabled: false })) },
          resetEcho: { call: send(microphoneSignals.resetEcho()) },
          // The browser ends the track of the stream the microphone holds. The sample below never is that stream: each
          // step gets a new box of it.
          trackEnded: {
            fact: (target: { microphone: InstanceOf<typeof microphoneState> }) =>
              target.microphone.stream === null
                ? null
                : microphoneFacts.streamEnded({ stream: target.microphone.stream }),
          },
        },
        samples: {
          facts: { streamEnded: { stream } },
          outcomes: {
            gotStream: { stream },
            gotFallbackStream: { stream },
            nothingAsked: undefined,
            refused: { name: "x" },
          },
        },
        invariants: {},
        stepTime: 0,
      },
      { depth: 6, runs: 0, runLength: 0, seed: 1 },
    );
    expect(fixedPoint).toBe(true);
    await expect(drawStates([microphoneState], { tsconfig: core, moves })).toMatchFileSnapshot(
      "../../../core/examples/microphone/microphone.mmd",
    );
  });
});
