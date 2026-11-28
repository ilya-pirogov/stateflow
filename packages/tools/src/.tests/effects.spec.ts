import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { listHandlers } from "@state-flow/core";
import { describe, expect, it } from "vitest";
import { Player, recordingWorld, Session } from "../../../core/examples/examples";
import { listEffects } from "../effects.ts";

const examples = fileURLToPath(new URL("../../../core/examples/examples.ts", import.meta.url));
const source = readFileSync(examples, "utf8");
const listed = (text: string) => listEffects(examples, text, ["world"]);
/** The lines in `after` that are not in `before`. */
const added = (before: string[], after: string[]) => after.filter((line) => !before.includes(line));

describe("the list of effects", () => {
  it("lists each handler of the engine's examples with its calls on the world, and the checked-in list is current", () => {
    const checkedIn = fileURLToPath(new URL("../../../core/examples/effects.txt", import.meta.url));
    // A checkout under git's autocrlf has CRLF line ends.
    expect(readFileSync(checkedIn, "utf8").replaceAll("\r\n", "\n")).toBe(`${listed(source).sort().join("\n")}\n`);
  });

  it("lists the handlers listHandlers gives for the examples' objects, by variant and name", () => {
    const { world } = recordingWorld();
    // effects.txt names a handler's state by its variable (driverState) and listHandlers by its name (driver), so both
    // sides compare by variant and handler.
    const registered = [new Player(world), new Session(world)]
      .flatMap((target) => listHandlers(target))
      .map(({ variant, name }) => `${variant.slice(variant.indexOf(".") + 1)} ${name}`);
    const statics = listed(source)
      // The counter registers its handlers inside its run function, on a target no caller reaches.
      .filter((line) => !line.startsWith("second."))
      .map((line) => {
        const [, variant, , name] = line.slice(0, line.indexOf(":")).split(".");
        return `${variant} ${name}`;
      });
    expect(statics.sort()).toEqual(registered.sort());
  });

  it("changes exactly one line for a new call on the world in a handler, and for a new handler", () => {
    const microphone = readFileSync(
      fileURLToPath(new URL("../../../core/examples/microphone/microphone.handlers.ts", import.meta.url)),
      "utf8",
    );
    const listedOn = (text: string) => listEffects("microphone.handlers.ts", text, ["browser"]);
    const before = listedOn(microphone);
    const call = listedOn(microphone.replace("canceller.reset();", "canceller.reset();\n      browser.forgetRoom();"));
    // The list is read from syntax alone, so the handler a new registration names need not be declared.
    const handler = listedOn(
      microphone.replace(
        "sm.addHandler(microphoneState.live.handlers.applyEnabled,",
        "sm.addHandler(microphoneState.failed.handlers.announce, () => browser.announce());\n    sm.addHandler(microphoneState.live.handlers.applyEnabled,",
      ),
    );
    expect([added(before, call), added(call, before)]).toEqual([
      ["microphoneState.live.handlers.resetCanceller: browser.forgetRoom"],
      ["microphoneState.live.handlers.resetCanceller:"],
    ]);
    expect([added(before, handler), added(handler, before)]).toEqual([
      ["microphoneState.failed.handlers.announce: browser.announce"],
      [],
    ]);
  });

  it("names a world kept in a field as the caller writes it, and follows a name to its declaration among the file's statements", () => {
    const text = `function other() { const onEnter = () => world.wrong(); }
{ const onEnter = () => world.wrong(); }
for (const onEnter of []) world.wrong();
function onEnter(): void;
function onEnter() { world.right(); this.world.light(); }
sm.addHandler(s.a.handlers.light, onEnter);`;
    expect(listEffects("a.ts", text, ["world", "this.world"])).toEqual([
      "s.a.handlers.light: world.right this.world.light",
    ]);
  });

  it("follows an implementation given by name, lists every world named, and writes each handler as its registration does", () => {
    const text = `
import { playerState } from "./states";
const track = defineState<{ url: string }>().name("track").variant("on", { initial: true }).build();
const { announce } = track.on.handlers;
function start() { device.start(); }
const stop = () => device?.stop();
applyFlow(this, [track], (sm) => {
  sm.addHandler(track.on.handlers.start, start);
  sm.addHandler(track.on.handlers.stop, stop);
  sm.addHandler(playerState.ready.handlers.light, (_args, { answer }) => { world.light(false); return answer.lit(); });
  sm.addHandler(announce, this.announce.bind(this));
  sm.addHandler(track.on.handlers.load, async function load({ url }) { await device.load(url); world.notify(device.name); return other.load(); });
});`;
    expect(listEffects("a.ts", text, ["world", "device"])).toEqual([
      "track.on.handlers.start: device.start",
      "track.on.handlers.stop: device.stop",
      "playerState.ready.handlers.light: world.light",
      "announce:",
      "track.on.handlers.load: device.load world.notify device.name",
    ]);
  });
});

describe("the command", () => {
  const dir = mkdtempSync(join(tmpdir(), "effects-"));
  const [out, a, b] = [join(dir, "effects.txt"), join(dir, "a.ts"), join(dir, "b.ts")];
  writeFileSync(a, "sm.addHandler(track.on.handlers.light, () => world.light(true));\n");
  writeFileSync(b, "sm.addHandler(track.on.handlers.stop, () => device.stop());\n");
  const command = fileURLToPath(new URL("../list-effects.ts", import.meta.url));
  const run = (...args: string[]) => execFileSync(process.execPath, [command, ...args], { encoding: "utf8" });

  // Node runs a TypeScript file as it is from 22.18; the gate also runs on Node versions that cannot.
  it.runIf(process.features.typescript)(
    "writes every file's lines sorted, and with --check fails on a stale list",
    () => {
      run("--world", "world", "--world", "device", "--out", out, b, a);
      expect(readFileSync(out, "utf8")).toBe(
        "track.on.handlers.light: world.light\ntrack.on.handlers.stop: device.stop\n",
      );
      expect(run("--check", "--world", "world", "--world", "device", "--out", out, a, b)).toBe("");
      expect(() => run("--check", "--world", "world", "--out", out, a, b)).toThrow(
        expect.objectContaining({
          status: 1,
          stdout: `${out} is stale: run the command without --check to write it.\n`,
        }),
      );
      // A checkout that turned line ends into CRLF holds the same list.
      writeFileSync(out, readFileSync(out, "utf8").replaceAll("\n", "\r\n"));
      expect(run("--check", "--world", "world", "--world", "device", "--out", out, a, b)).toBe("");
    },
  );
});
