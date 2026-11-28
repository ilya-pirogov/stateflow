import { applyFlow, Box, disposeFlow, type Infer, SIGNALS, stateVar } from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { driverState, type Manifest, media, producer, transport } from "../../../core/examples/examples";
import { dummies, recordEvents, standIn, TestClock } from "..";

// The examples' signals, as their definitions carry them.
const { play } = driverState[SIGNALS];
const { addProducer, removeProducer } = media[SIGNALS];
const { fetchManifest, attach } = driverState.active.handlers;
const { produce, closeProducer } = producer.active.handlers;

describe("harness", () => {
  it("drives a player and a session on one clock, on their dummies, with refused, silent and scripted answers", async () => {
    const clock = new TestClock();
    const worldCalls: string[] = [];
    // examples.ts's player and session, built by the test so their flows take the clock. The player registers a
    // handler that would touch the world; its dummy stands in for it as for every other declared handler.
    const player: { driver: Infer<typeof driverState> } = { driver: { url: "", manifest: null } };
    applyFlow(
      player,
      [driverState],
      (sm) => {
        sm.addHandler(attach, (_args, { answer }) => {
          worldCalls.push("attach");
          return answer.attached();
        });
      },
      { timers: clock },
    );
    // The session starts open and sending cam: no step and no handler runs for a given start.
    const socket = standIn({
      close() {
        worldCalls.push("close socket");
      },
    });
    const cam = standIn({
      close() {
        worldCalls.push("close cam");
      },
      pause() {},
      resume() {},
    });
    const camProducer = producer.active({ track: Box.of({ id: "cam" }), producer: cam, paused: false });
    const start = media.active({
      transport: transport.open({ socket }),
      producers: producer.items().with("cam", camProducer),
    });
    const session = { media: start };
    applyFlow(session, [media], () => {}, { timers: clock, start: { media: start } });
    using playerWorld = dummies(player);
    using sessionWorld = dummies(session);
    const mic = standIn({
      close() {
        worldCalls.push("close mic");
      },
      pause() {},
      resume() {},
    });
    sessionWorld.answer(produce, (_args, answer) => answer.created({ producer: mic }));
    const playerEvents = recordEvents(player, driverState.events.playing, driverState.events.failed);
    const sessionEvents = recordEvents(session, producer.events.sending);

    // Refused: failed holds the refusal; the events wait for the clock.
    const refused = clock.send(player, play({ url: "https://example.com/a" }));
    await clock.idle();
    playerWorld.pending(fetchManifest)[0].resolve((answer) => answer.noManifest());
    await refused;
    // send ran the clock, so its events were delivered.
    expect(playerEvents).toEqual([["driver.failed", { reason: "no manifest" }]]);
    // One wait for both: the session adds mic while the player waits for an answer that never comes.
    const playing = clock.send(player, play({ url: "https://example.com/b", timeoutMs: 500 }));
    await clock.send(session, addProducer({ key: "mic", track: Box.of({ id: "mic" }) }));
    expect(stateVar(player.driver)).toBe(driverState.activating);
    // The timeout runs on the clock: 499 ms keep the play waiting, the 500th ends it.
    await clock.advance(499);
    expect(stateVar(player.driver)).toBe(driverState.activating);
    await clock.advance(1);
    await playing;
    // Scripted: from now on the world gives the manifest.
    const manifest: Manifest = { url: "https://example.com/c", tracks: ["video"] };
    playerWorld.answer(fetchManifest, (_args, answer) => answer.loaded({ manifest }));
    await clock.send(player, play({ url: "https://example.com/c" }));
    expect(player.driver.manifest).toBe(manifest);
    // The engine disposes cam's stand-in once a commit drops it, and the rest at disposeFlow; closeProducer's dummy
    // did nothing with it.
    await clock.send(session, removeProducer({ key: "cam" }));
    expect(sessionWorld.calls(closeProducer)).toEqual([{ rtp: cam }]);
    expect(cam.deref().disposals).toBe(1);
    disposeFlow(session);
    disposeFlow(player);
    expect([socket, mic, cam].map((box) => box.deref().disposals)).toEqual([1, 1, 1]);
    expect(worldCalls).toEqual([]);
    expect(playerWorld.calls(attach)).toEqual([{ manifest }]);
    expect(playerEvents).toEqual([
      ["driver.failed", { reason: "no manifest" }],
      [
        "driver.failed",
        {
          reason:
            "driver did not reach driver.active within 500 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
        },
      ],
      ["driver.playing", { url: "https://example.com/c" }],
    ]);
    expect(sessionEvents).toEqual([["producer.sending", { key: "mic" }]]);
  });
});
