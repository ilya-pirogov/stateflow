import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { microphoneState } from "../../../core/src/.tests/fixtures/microphone-flow";
import { checkOutcomes } from "../check-outcomes.ts";
import { gate, yard } from "./check-outcomes-gate";

const core = fileURLToPath(new URL("../../../core/", import.meta.url));
const types = fileURLToPath(new URL("../../../../node_modules/@types/", import.meta.url));

/**
 * The door every fixture registers handlers of: two entry handlers that both declare `done`, and a background one
 * with a timedOut. It is never handed to checkOutcomes as a definition: the engine refuses two handlers of one variant
 * that declare one outcome's name.
 */
const door = `import { defineState, ignored, ok, rejected, timedOut } from "@state-flow/core";

export const door = defineState()
  .name("door")
  .variant("shut", { initial: true })
  .variant("open", {
    handlers: {
      latch: { on: "enter", args: () => ({}), outcomes: { done: ok(), jammed: rejected() } },
      release: { on: "enter", args: () => ({}), outcomes: { done: ok(), stuck: ignored() } },
      sense: { on: "background", args: () => ({}), outcomes: { seen: ok(), late: timedOut(100) } },
    },
  })
  .build();
`;

/** A program's gate.ts: the states of check-outcomes-gate.ts, which the cases about definitions also hand to checkOutcomes. */
const gateFile = `export { gate, yard } from "${fileURLToPath(new URL("./check-outcomes-gate", import.meta.url))}";
`;

/**
 * checkOutcomes of `definitions` over a program of door.ts and `files`, by name, written to a folder of their own, with
 * the folder cut from the paths it reports; with no definitions only the registrations are checked. The tsconfig names
 * the files `include` matches. `engine` is the file its paths map `@state-flow/core` to: by default through the
 * folder's node_modules, as a package is reached, so the program takes the engine as a library; the engine's real path
 * makes the engine one of the program's own sources.
 */
function check(
  definitions: Parameters<typeof checkOutcomes>[0],
  files: Record<string, string>,
  include = ["*.ts"],
  engine = "./node_modules/@state-flow/core/src/index.ts",
) {
  const folder = mkdtempSync(join(tmpdir(), "outcomes-"));
  mkdirSync(join(folder, "node_modules/@state-flow"), { recursive: true });
  symlinkSync(core, join(folder, "node_modules/@state-flow/core"));
  const tsconfig = {
    extends: join(core, "tsconfig.json"),
    compilerOptions: {
      typeRoots: [types],
      types: ["node"],
      paths: { "@state-flow/core": [engine] },
      // With the inherited outDir, TypeScript refuses a source outside the tsconfig's folder, such as the engine's
      // real path.
      rootDir: "/",
    },
    include,
  };
  writeFileSync(join(folder, "tsconfig.json"), JSON.stringify(tsconfig));
  for (const [name, text] of Object.entries({ "door.ts": door, ...files })) {
    writeFileSync(join(folder, name), text);
  }
  return JSON.parse(
    JSON.stringify(checkOutcomes(definitions, { tsconfig: join(folder, "tsconfig.json") })).replaceAll(
      `${folder}/`,
      "",
    ),
  );
}

/** `<file>:<line>` of the first line of `text` that holds `part`. */
function lineOf(file: string, text: string, part: string): string {
  return `${file}:${text.split("\n").findIndex((line) => line.includes(part)) + 1}`;
}

/** The finding of `outcome` of the declared handler `handler`, which no addHandler call registers. */
function unregistered(handler: string, outcome: string) {
  return { kind: "unanswered", handler, outcome, registered: "", unfollowed: [] };
}

const imports = `import type { Answers, Implementation, StateManager } from "@state-flow/core";
import { door } from "./door";

type LatchAnswers = Answers<typeof door.open.handlers.latch>;
`;

describe("checkOutcomes", () => {
  it("finds an outcome answered in a function written in the implementation that only a library calls", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => Promise.resolve().then(() => answer.seen()));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("finds an outcome answered in a helper the implementation calls, given the outcome's factory", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => confirm(answer.seen));
}

async function confirm(seen: Answers<typeof door.open.handlers.sense>["seen"]) {
  await Promise.resolve();
  return seen();
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("finds outcomes answered in a helper given answer, in files the program imports but the tsconfig does not name", () => {
    const settle = `import type { Answers } from "@state-flow/core";
import type { door } from "./door";

export function settle(answer: Answers<typeof door.open.handlers.latch>, ready: boolean) {
  return ready ? answer.done() : answer.jammed();
}
`;
    const latch = `import type { Answers } from "@state-flow/core";
import type { door } from "./door";
import { settle } from "./settle";

export function latchDoor(_args: object, { answer }: { answer: Answers<typeof door.open.handlers.latch> }) {
  return settle(answer, true);
}
`;
    const setup = `${imports}import { latchDoor } from "./latch";

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, latchDoor);
}
`;
    expect(check([], { "settle.ts": settle, "latch.ts": latch, "setup.ts": setup }, ["setup.ts"])).toEqual([]);
  });

  it("walks an implementation given by a name annotated with Implementation", () => {
    const setup = `${imports}
const senseDoor: Implementation<typeof door.open.handlers.sense> = async (_args, { answer }) => answer.seen();

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, senseDoor);
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("reports an outcome no walked body answers, not a timedOut, and not an answer in a test or bench file", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => answer.done());
  sm.addHandler(door.open.handlers.sense, async (_args, { answer }) => answer.seen());
}
`;
    const test = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => answer.jammed());
}
`;
    expect(check([], { "setup.ts": setup, "setup.spec.ts": test, "setup.bench.ts": test })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "latch,"),
        unfollowed: [],
      },
    ]);
  });

  it("does not count a call of a function typed to return the outcome that never answers it", () => {
    const setup = `${imports}
function refuse(_answer: LatchAnswers): ReturnType<LatchAnswers["jammed"]> {
  throw new Error("not written yet");
}

export function setup(sm: StateManager, ready: boolean) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (ready ? answer.done() : refuse(answer)));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("lists beside a missing outcome the call of a parameter it could not follow, and not Math.random, a library's", () => {
    const setup = `${imports}
export function setup(sm: StateManager, decide: (answer: LatchAnswers) => ReturnType<LatchAnswers["jammed"]>) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) =>
    Math.random() > 0.5 ? answer.done() : decide(answer),
  );
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "decide(answer)")} decide`],
      },
    ]);
  });

  it("does not walk the engine's functions, so lists none of their calls, in a program that maps the engine to its source", () => {
    const setup = `${imports}import { listStates } from "@state-flow/core";

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    listStates([door]);
    return answer.done();
  });
}
`;
    expect(check([], { "setup.ts": setup }, ["*.ts"], join(core, "src/index.ts"))).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("walks a recursive helper once", () => {
    const setup = `${imports}
type LatchAnswer = ReturnType<LatchAnswers["done"]> | ReturnType<LatchAnswers["jammed"]>;

function retry(answer: LatchAnswers, n: number): LatchAnswer {
  return n === 0 ? answer.jammed() : Math.random() > 0.5 ? answer.done() : retry(answer, n - 1);
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => retry(answer, 3));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("counts an outcome for its own handler only: another handler's outcome of the same name does not count", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : answer.jammed()));
  sm.addHandler(door.open.handlers.release, (_args, { answer }) => answer.stuck());
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.release",
        outcome: "done",
        registered: lineOf("setup.ts", setup, "release,"),
        unfollowed: [],
      },
    ]);
  });

  it("takes only the engine's own Answers for an answer factory: a project's type of that name changes no finding", () => {
    const setup = (typeName: string) => `import type { StateManager } from "@state-flow/core";
import { door } from "./door";

type ${typeName} = { note(): string };
const notes: ${typeName} = { note: () => "latched" };

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    notes.note();
    return answer.done();
  });
}
`;
    const findings = [
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup("Notes"), "sm.addHandler"),
        // The member is read through the type the const is annotated with, which holds no body.
        unfollowed: [`${lineOf("setup.ts", setup("Notes"), "notes.note()")} notes.note`],
      },
    ];
    expect(check([], { "setup.ts": setup("Notes") })).toEqual(findings);
    expect(check([], { "setup.ts": setup("Answers") })).toEqual(findings);
  });

  it("checks an implementation registered for a ref chosen at run time against each handler it may be", () => {
    const setup = `${imports}
export function setup(sm: StateManager, first: boolean) {
  sm.addHandler(first ? door.open.handlers.latch : door.open.handlers.release, (_args, { answer }) => answer.done());
}
`;
    const registered = lineOf("setup.ts", setup, "sm.addHandler");
    expect(check([], { "setup.ts": setup })).toEqual([
      { kind: "unanswered", handler: "door.open.latch", outcome: "jammed", registered, unfollowed: [] },
      { kind: "unanswered", handler: "door.open.release", outcome: "stuck", registered, unfollowed: [] },
    ]);
  });

  it("counts an answer factory handed on, as to a library's then, as its call counts", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => Promise.resolve().then(answer.seen));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("lists an addHandler call whose handler a generic helper's type parameter types as not read, in the form of a call not followed", () => {
    const setup = `import type { HandlerRef, Implementation, StateManager } from "@state-flow/core";
import { door } from "./door";

type Refs = typeof door.open.handlers;

function register<R extends HandlerRef>(sm: StateManager, ref: R, implementation: Implementation<R>) {
  sm.addHandler(ref, implementation);
}

function registerByKey<K extends keyof Refs>(sm: StateManager, key: K, implementation: Implementation<Refs[K]>) {
  sm.addHandler(door.open.handlers[key], implementation);
}

function registerById<Id extends string>(
  sm: StateManager,
  refById: HandlerRef<Id>,
  implementation: Implementation<HandlerRef<Id>>,
) {
  sm.addHandler(refById, implementation);
}

export function setup(sm: StateManager) {
  register(sm, door.open.handlers.latch, (_args, { answer }) => answer.done());
  registerByKey(sm, "latch", (_args, { answer }) => answer.done());
  registerById(sm, door.open.handlers.latch, () => {
    throw new Error("jammed");
  });
  sm.addHandler(door.open.handlers.release, (_args, { answer }) => answer.done());
}
`;
    const unread = (part: string) => {
      const registered = lineOf("setup.ts", setup, part);
      return { kind: "unread", registered, unfollowed: [`${registered} sm.addHandler`] };
    };
    expect(check([], { "setup.ts": setup })).toEqual([
      unread("sm.addHandler(ref,"),
      unread("sm.addHandler(door.open.handlers[key]"),
      unread("sm.addHandler(refById"),
      {
        kind: "unanswered",
        handler: "door.open.release",
        outcome: "stuck",
        registered: lineOf("setup.ts", setup, "release,"),
        unfollowed: [],
      },
    ]);
  });

  it("reports each outcome of a declared handler that no addHandler call registers, with registered empty, not a timedOut", () => {
    expect(check([gate], {})).toEqual([
      unregistered("gate.open.lift", "lifted"),
      unregistered("gate.open.lift", "stuck"),
      unregistered("gate.open.watch", "seen"),
    ]);
  });

  it("reports the unregistered handlers of a definition the given one holds, given the holder only", () => {
    const setup = `import type { StateManager } from "@state-flow/core";
import { gate } from "./gate";

export function setup(sm: StateManager) {
  sm.addHandler(gate.open.handlers.lift, (_args, { answer }) => (Math.random() > 0.5 ? answer.lifted() : answer.stuck()));
}
`;
    expect(check([yard], { "gate.ts": gateFile, "setup.ts": setup })).toEqual([
      unregistered("gate.open.watch", "seen"),
    ]);
  });

  it("reads a handler declared in defineFlow by the ref defineFlow returned: the outcomes its implementation does not answer, and each outcome of the flow's handlers that no addHandler call registers", () => {
    // The checked program reads the fixture through this file.
    const microphone = `export { microphoneLive } from "${fileURLToPath(new URL("../../../core/src/.tests/fixtures/microphone-flow", import.meta.url))}";
`;
    const setup = `import type { StateManager } from "@state-flow/core";
import { microphoneLive } from "./microphone";

export function setup(sm: StateManager) {
  sm.addHandler(microphoneLive.openStream, async (_args, { answer }) => answer.nothingAsked());
}
`;
    const unanswered = (outcome: string) => ({
      kind: "unanswered",
      handler: "microphone.live.openStream",
      outcome,
      registered: lineOf("setup.ts", setup, "sm.addHandler"),
      unfollowed: [],
    });
    expect(check([microphoneState], { "microphone.ts": microphone, "setup.ts": setup })).toEqual([
      unanswered("gotStream"),
      unanswered("gotFallbackStream"),
      unanswered("refused"),
      unregistered("microphone.live.applyEnabled", "applied"),
      unregistered("microphone.live.applyEnabled", "noStream"),
      unregistered("microphone.live.applyEnabled", "ended"),
      unregistered("microphone.live.resetCanceller", "reset"),
      unregistered("microphone.live.resetCanceller", "noCanceller"),
    ]);
  });

  it("does not count an answer in a function written in the implementation that nothing calls or names", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    function jam() {
      return answer.jammed();
    }
    const refuse = () => answer.jammed();
    return answer.done();
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("counts an answer in a function written in the implementation that it calls, or hands to another call", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    function jam() {
      return answer.jammed();
    }
    return Math.random() > 0.5 ? answer.done() : jam();
  });
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => {
    const see = () => answer.seen();
    return Promise.resolve().then(see);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("counts an answer in a function declared outside the implementation that the implementation only hands on", () => {
    const setup = `${imports}
type SenseAnswers = Answers<typeof door.open.handlers.sense>;

function finish(answer: SenseAnswers) {
  return answer.seen();
}

function run<T>(answer: SenseAnswers, then: (answer: SenseAnswers) => T): T {
  return then(answer);
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => run(answer, finish));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("does not count an answer in an object literal bound to a name nothing refers to, and counts it once the code destructures the binding", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const spare = { jam: () => answer.jammed() };
    return answer.done();
  });
  sm.addHandler(door.open.handlers.release, (_args, { answer }) => {
    const spare = { stick: () => answer.stuck() };
    const { stick } = spare;
    return Math.random() > 0.5 ? answer.done() : stick();
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "latch,"),
        unfollowed: [],
      },
    ]);
  });

  it("counts the calls a binding's initializer runs, and a function one of them takes, where they are written", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const spare = { done: answer.done(), jam: () => answer.jammed() };
    throw new Error("not written yet");
  });
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const waiting = new Promise((resolve) => resolve(answer.done()));
    const spare = { jam: () => answer.jammed() };
    throw new Error("not written yet");
  });
}
`;
    const [first, second] = setup.split("\n").flatMap((line, index) => (line.includes("latch,") ? [index + 1] : []));
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: `setup.ts:${first}`,
        unfollowed: [],
      },
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: `setup.ts:${second}`,
        unfollowed: [`${lineOf("setup.ts", setup, "resolve(answer.done())")} resolve`],
      },
    ]);
  });

  it("does not count an answer in a function a module-level const's initializer hands to a call: the const holds what the call returns", () => {
    const setup = `${imports}
declare function remember<T>(make: T): T;

const refuse = remember((answer: LatchAnswers) => answer.jammed());

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : refuse(answer)));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "refuse(answer)")} refuse`],
      },
    ]);
  });

  it("does not count an answer in a module function named only in a local binding nothing refers to", () => {
    const setup = `${imports}
function refuse(answer: LatchAnswers) {
  return answer.jammed();
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const spare = { jam: refuse };
    const other = refuse;
    return answer.done();
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("walks only the member a call reaches of an object the sources declare, and the whole value a library's member uses", () => {
    const setup = `${imports}
type SenseAnswers = Answers<typeof door.open.handlers.sense>;

const rules = {
  refuse(answer: LatchAnswers) {
    return answer.jammed();
  },
  accept(answer: LatchAnswers) {
    return answer.done();
  },
};

function finish(answer: SenseAnswers) {
  return answer.seen();
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => rules.accept(answer));
  sm.addHandler(door.open.handlers.sense, async (_args, { answer }) => {
    const steps = [finish];
    return steps.map((step) => step(answer))[0];
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "latch,"),
        unfollowed: [],
      },
    ]);
  });

  it("does not count a class or a function named only in a type, a cast's or a type argument", () => {
    const setup = `${imports}
class Jammer {
  jam(answer: LatchAnswers) {
    return answer.jammed();
  }
}

function refuse(answer: LatchAnswers) {
  return answer.jammed();
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    void ([] as Jammer[]);
    return answer.done();
  });
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    void new Array<typeof refuse>();
    return answer.done();
  });
}
`;
    const [first, second] = setup.split("\n").flatMap((line, index) => (line.includes("latch,") ? [index + 1] : []));
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: `setup.ts:${first}`,
        unfollowed: [],
      },
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: `setup.ts:${second}`,
        unfollowed: [],
      },
    ]);
  });

  it("does not count an answer in a method of a local class nothing constructs or names, and counts it once the code constructs the class", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    class Spare {
      jam() {
        return answer.jammed();
      }
    }
    return answer.done();
  });
  sm.addHandler(door.open.handlers.release, (_args, { answer }) => {
    class Spare {
      stick() {
        return answer.stuck();
      }
    }
    return Math.random() > 0.5 ? answer.done() : new Spare().stick();
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "latch,"),
        unfollowed: [],
      },
    ]);
  });

  it("does not count an answer in a function bound through a cast to a name nothing refers to, and counts it once the code names the binding", () => {
    const setup = `${imports}
type ReleaseAnswers = Answers<typeof door.open.handlers.release>;

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const jam = (() => answer.jammed()) as () => unknown;
    return answer.done();
  });
  sm.addHandler(door.open.handlers.release, (_args, { answer }) => {
    const stick = (() => answer.stuck()) as () => ReturnType<ReleaseAnswers["stuck"]>;
    return Math.random() > 0.5 ? answer.done() : stick();
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "latch,"),
        unfollowed: [],
      },
    ]);
  });

  it("does not read through a let holding a function written in place, and reads a member of a let's object by its own name", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    let decide = (a: LatchAnswers) => a.jammed();
    return Math.random() > 0.5 ? answer.done() : decide(answer);
  });
  sm.addHandler(door.open.handlers.release, (_args, { answer }) => {
    let spare = { stick: (a: Answers<typeof door.open.handlers.release>) => a.stuck() };
    return Math.random() > 0.5 ? answer.done() : spare.stick(answer);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "decide(answer)")} decide`],
      },
    ]);
  });

  it("does not read through a parameter's default written in place, destructured or not: the outcome is reported and the call listed as not followed", () => {
    const setup = `${imports}
type LatchAnswer = ReturnType<LatchAnswers["done"]> | ReturnType<LatchAnswers["jammed"]>;
type Decide = (a: LatchAnswers) => LatchAnswer;

function settle(answer: LatchAnswers, decide: Decide = (a) => a.jammed()): LatchAnswer {
  return decide(answer);
}

function settleWith(answer: LatchAnswers, { choose = (a) => a.jammed() }: { choose?: Decide } = {}): LatchAnswer {
  return choose(answer);
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : settle(answer)));
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : settleWith(answer)));
}
`;
    const registered = setup.split("\n").flatMap((line, index) => (line.includes("sm.addHandler") ? [index + 1] : []));
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: `setup.ts:${registered[0]}`,
        unfollowed: [`${lineOf("setup.ts", setup, "return decide(answer)")} decide`],
      },
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: `setup.ts:${registered[1]}`,
        unfollowed: [`${lineOf("setup.ts", setup, "return choose(answer)")} choose`],
      },
    ]);
  });

  it("follows a call through a const alias of an answer factory, and of a helper, listing neither as not followed", () => {
    const setup = `${imports}
function refuse(answer: LatchAnswers) {
  return answer.jammed();
}

const decide = refuse;

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const finish = answer.done;
    return Math.random() > 0.5 ? finish() : decide(answer);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("follows a call of a function or an alias a const holds under a cast or parentheses, listing neither as not followed", () => {
    const setup = `${imports}
type Refuse = (answer: LatchAnswers) => ReturnType<LatchAnswers["jammed"]>;

function refuse(answer: LatchAnswers) {
  return answer.jammed();
}

const decide = (refuse as Refuse);

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const jam = ((a: LatchAnswers) => a.jammed()) as Refuse;
    return Math.random() > 0.5 ? jam(answer) : decide(answer);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "done",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("follows a callee written under a cast, parentheses or a non-null mark, and a property's or a satisfies' value, listing none as not followed", () => {
    const setup = `${imports}
type Refuse = (answer: LatchAnswers) => ReturnType<LatchAnswers["jammed"]>;

function refuse(answer: LatchAnswers) {
  return answer.jammed();
}

const checked = refuse satisfies Refuse;
const rules = { jam: ((a: LatchAnswers) => a.jammed()) as Refuse };

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    const pick = Math.random();
    if (pick > 0.8) return (refuse as Refuse)(answer);
    if (pick > 0.6) return (refuse)(answer);
    if (pick > 0.4) return checked!(answer);
    return rules.jam(answer);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "done",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("follows a call through a const alias of a member, a helper of a module imported whole", () => {
    const rules = `import type { Answers } from "@state-flow/core";
import type { door } from "./door";

export function refuse(answer: Answers<typeof door.open.handlers.latch>) {
  return answer.jammed();
}
`;
    const setup = `${imports}import * as rules from "./rules";

const decide = rules.refuse;

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : decide(answer)));
}
`;
    expect(check([], { "rules.ts": rules, "setup.ts": setup })).toEqual([]);
  });

  it("follows a call of a member written in shorthand, `{ refuse }`, to the function its name names", () => {
    const setup = `${imports}
function refuse(answer: LatchAnswers) {
  return answer.jammed();
}

const rules = { refuse };

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : rules.refuse(answer)));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("counts an answer in a member written in shorthand that the implementation hands on, `.then(rules.finish)`", () => {
    const setup = `${imports}
type SenseAnswers = Answers<typeof door.open.handlers.sense>;

function finish(answer: SenseAnswers) {
  return answer.seen();
}

const rules = { finish };

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => Promise.resolve(answer).then(rules.finish));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([]);
  });

  it("does not read through a let that is assigned again, and lists its call as not followed", () => {
    const setup = `${imports}
type LatchAnswer = ReturnType<LatchAnswers["done"]> | ReturnType<LatchAnswers["jammed"]>;

function refuse(answer: LatchAnswers): LatchAnswer {
  return answer.jammed();
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => {
    let decide: (a: LatchAnswers) => LatchAnswer = refuse;
    decide = (a: LatchAnswers) => a.done();
    return decide(answer);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "return decide(answer)")} decide`],
      },
    ]);
  });

  it("does not read through a parameter's default, which a caller may replace, and lists its call as not followed", () => {
    const setup = `${imports}
type LatchAnswer = ReturnType<LatchAnswers["done"]> | ReturnType<LatchAnswers["jammed"]>;

function refuse(answer: LatchAnswers): LatchAnswer {
  return answer.jammed();
}

function accept(answer: LatchAnswers): LatchAnswer {
  return answer.done();
}

function settle(answer: LatchAnswers, decide: (a: LatchAnswers) => LatchAnswer = refuse): LatchAnswer {
  return decide(answer);
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => settle(answer, accept));
}
`;
    const registered = lineOf("setup.ts", setup, "sm.addHandler");
    const unfollowed = [`${lineOf("setup.ts", setup, "return decide(answer)")} decide`];
    expect(check([], { "setup.ts": setup })).toEqual([
      { kind: "unanswered", handler: "door.open.latch", outcome: "jammed", registered, unfollowed },
    ]);
  });

  it("does not read through a let named as a value, and lists where it is named as not followed", () => {
    const setup = `${imports}
export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => {
    let later = () => answer.seen();
    return Promise.resolve().then(later);
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.sense",
        outcome: "seen",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "then(later)")} later`],
      },
    ]);
  });

  it("does not read through a parameter with a default named as a value, and lists where it is named as not followed", () => {
    const setup = `${imports}
type SenseAnswers = Answers<typeof door.open.handlers.sense>;

function settle(answer: SenseAnswers, finish = (a: SenseAnswers) => a.seen()) {
  return Promise.resolve(answer).then(finish);
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => settle(answer));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.sense",
        outcome: "seen",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "then(finish)")} finish`],
      },
    ]);
  });

  it("does not read through a destructured name with a default named as a value, and lists where it is named as not followed", () => {
    const setup = `${imports}
type SenseAnswers = Answers<typeof door.open.handlers.sense>;
type Finish = (a: SenseAnswers) => ReturnType<SenseAnswers["seen"]>;

function settle(answer: SenseAnswers, { finish = (a) => a.seen() }: { finish?: Finish } = {}) {
  return Promise.resolve(answer).then(finish);
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, (_args, { answer }) => settle(answer));
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.sense",
        outcome: "seen",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "then(finish)")} finish`],
      },
    ]);
  });

  it("lists no let, parameter or destructured name that holds no function, wherever it is named", () => {
    const setup = `${imports}
type SenseAnswers = Answers<typeof door.open.handlers.sense>;

function wait(answer: SenseAnswers, delayMs = 10) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.sense, async (_args, { answer }) => {
    let tries = 0;
    for (let i = 0; i < 3; i++) {
      tries += 1;
    }
    let pending: Array<() => void> = [];
    [pending] = [[]];
    const { step = 1 }: { step?: number } = {};
    await wait(answer);
    console.log(tries, pending, step);
    return undefined as never;
  });
}
`;
    expect(check([], { "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.sense",
        outcome: "seen",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [],
      },
    ]);
  });

  it("stops at two names that lead to each other, and lists the call as not followed", () => {
    // Two modules, since TypeScript refuses a const read before its declaration within one.
    const first = `${imports}import { second } from "./second";

export const first: (answer: LatchAnswers) => ReturnType<LatchAnswers["jammed"]> = second;
`;
    const second = `${imports}import { first } from "./first";

export const second: typeof first = first;
`;
    const setup = `${imports}import { first } from "./first";

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => (Math.random() > 0.5 ? answer.done() : first(answer)));
}
`;
    expect(check([], { "first.ts": first, "second.ts": second, "setup.ts": setup })).toEqual([
      {
        kind: "unanswered",
        handler: "door.open.latch",
        outcome: "jammed",
        registered: lineOf("setup.ts", setup, "sm.addHandler"),
        unfollowed: [`${lineOf("setup.ts", setup, "first(answer)")} first`],
      },
    ]);
  });

  it("throws over a program that does not compile", () => {
    const setup = `${imports}import { missing } from "./missing";

export function setup(sm: StateManager) {
  sm.addHandler(door.open.handlers.latch, (_args, { answer }) => missing(answer));
}
`;
    expect(() => check([], { "setup.ts": setup })).toThrow(/Cannot find module '\.\/missing'/);
  });
});
