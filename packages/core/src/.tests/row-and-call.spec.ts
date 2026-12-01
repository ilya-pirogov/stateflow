import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  FAILURE,
  type Items,
  ok,
  passedByCaller,
  ResultKind,
  type StateManager,
  StateResult,
  stateVar,
} from "..";
import { ROW } from "../symbols";

/**
 * An outcome's declaration carries its row once `.row()` gave it one, and a row asks for a call of its own variant by
 * the call handler's name, as it does by the handler's ref. Definitions are made inside each test, because defineFlow
 * binds once per variant.
 */
describe("an outcome's row", () => {
  it("row() returns a frozen copy of the declaration that carries the row, leaves the declaration as it was, and gives two rows on one shared declaration a copy each", () => {
    const declared = ok<{ level: number }>("the lamp lit", ({ level }) => `${level} W`);
    const full = (_state: unknown, { level }: { level: number }) => ({ level });
    const dim = (_state: unknown, { level }: { level: number }) => ({ level: level / 2 });

    const inKitchen = declared.row(full);
    const inHall = declared.row(dim);

    expect(inKitchen).not.toBe(declared);
    expect(Object.isFrozen(inKitchen)).toBe(true);
    expect([inKitchen[ROW], inHall[ROW]]).toEqual([full, dim]);
    expect([inKitchen.kind, inKitchen.reason, inKitchen.stringRepr]).toEqual([
      "ok",
      "the lamp lit",
      declared.stringRepr,
    ]);
    expect(ROW in declared).toBe(false);
    expect(Object.keys(declared)).toEqual(["kind", "reason", "stringRepr"]);
  });
});

describe("a call by name", () => {
  const tick = defineSignal("tick");

  const variantOf = (instance: object): string => String(stateVar(instance));

  /** A state `name` whose live variant declares the call beep, which its tick row asks for by name with the node's id. */
  function defineCaller<N extends string>(name: N) {
    const caller = defineState<{ id: string }>()
      .name(name)
      .signals({ tick })
      .variant("live", {
        initial: true,
        handlers: { beep: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { beeped: ok() } } },
      })
      .build();
    defineFlow(caller.live, { signals: { tick: (s) => StateResult.call("beep", { id: s.id }) } });
    return caller;
  }

  function apply<T extends object>(target: T, states: object[], setup: (sm: StateManager) => void): void {
    applyFlow(target as never, states as never, setup);
  }

  it("a row asks for a call of its own variant by the handler's name: its node stays as it is, and the call runs in the row's step with the arguments the row passed and the step's AbortSignal", () => {
    const socket = defineCaller("socket");
    const target = { socket: { id: "s1" } };
    const seen: Array<[unknown, AbortSignal]> = [];
    apply(target, [socket], (sm) => {
      sm.addHandler(socket.live.handlers.beep, (args, { answer, signal }) => {
        seen.push([args, signal]);
        return answer.beeped();
      });
    });
    const before = target.socket;

    expect(dispatch(target, tick()).kind).toBe(ResultKind.OK);

    expect(target.socket).toBe(before);
    expect(seen.map(([args]) => args)).toEqual([{ id: "s1" }]);
    expect(seen[0][1].aborted).toBe(false);
  });

  it("the calls asked for by name run after the step's enter handlers, in the order the rows answered", () => {
    const bell = defineCaller("bell");
    const room = defineState<{ bells: Items<typeof bell> }>()
      .name("room")
      .holds({ bells: bell })
      .variant("quiet", { initial: true })
      .build();
    // A variant with no signals and no results has rows only for FAILURE, which are required.
    defineFlow(room.quiet, { outcomes: { [FAILURE]: (r) => r } });
    const lamp = defineState<{ level: number }>()
      .name("lamp")
      .signals({ tick })
      .variant("off", { initial: true })
      .variant("on", {
        handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok<{ level: number }>() } } },
      })
      .build();
    defineFlow(lamp.off, { signals: { tick: (l) => lamp.on(l) } });
    defineFlow(lamp.on, { outcomes: { lit: (l, { level }) => ({ ...l, level }) } });
    const bells = bell
      .items()
      .with("a", bell.live({ id: "a" }))
      .with("b", bell.live({ id: "b" }));
    const target = { room: { bells }, lamp: { level: 0 } };
    const order: string[] = [];
    apply(target, [room, lamp], (sm) => {
      sm.addHandler(bell.live.handlers.beep, ({ id }, { answer }) => {
        order.push(`beep ${id}`);
        return answer.beeped();
      });
      sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => {
        order.push("light");
        return answer.lit({ level: 1 });
      });
    });

    expect(dispatch(target, tick()).kind).toBe(ResultKind.OK);

    expect(order).toEqual(["light", "beep a", "beep b"]);
    expect(variantOf(target.lamp)).toBe("lamp.on");
  });

  it("a name that is no call handler of the answering node's variant runs nothing, as a ref of another variant's call does", () => {
    const byName = defineSignal("byName");
    const byRef = defineSignal("byRef");
    const socket = defineState<{ id: string }>()
      .name("socket")
      .signals({ byName, byRef })
      .variant("live", {
        handlers: { beep: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { beeped: ok() } } },
      })
      .variant("closed", { initial: true })
      .build();
    // Cast: neither the name nor the ref of live's call compiles as an answer of closed's rows (see the compile fixture).
    defineFlow(socket.closed, {
      signals: {
        byName: () => StateResult.call("beep", { id: "by name" }) as StateResult,
        byRef: () => StateResult.call(socket.live.handlers.beep, { id: "by ref" }) as StateResult,
      },
    });
    const target = { socket: { id: "s1" } };
    const beeped: unknown[] = [];
    apply(target, [socket], (sm) => {
      sm.addHandler(socket.live.handlers.beep, (args, { answer }) => {
        beeped.push(args);
        return answer.beeped();
      });
    });

    const named = dispatch(target, byName());
    const reffed = dispatch(target, byRef());

    expect([named.kind, named.error]).toEqual([reffed.kind, reffed.error]);
    expect(reffed.kind).toBe(ResultKind.OK);
    expect(beeped).toEqual([]);
    expect(variantOf(target.socket)).toBe("socket.closed");
  });

  it("the compile fixture fails exactly on its marked lines: what a call by name may and may not be", () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const file = join(repo, "src/.tests/fixtures/row-and-call-typing.ts");
    const config = ts.readConfigFile(join(repo, "tsconfig.json"), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, repo);
    const program = ts.createProgram([file], options);
    const source = program.getSourceFile(file);
    if (source === undefined) {
      throw new Error(`the compiler did not read ${file}`);
    }
    const diagnosed = new Map<number, string>();
    for (const diagnostic of ts.getPreEmitDiagnostics(program, source)) {
      const line = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
      diagnosed.set(line, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    }
    const marked = source.text.split("\n").flatMap((text, i) => (/\/\/ EXPECT ERROR\s*$/.test(text) ? [i + 1] : []));

    // The messages of unmarked lines show in the failure, so a wrong typing is readable from it.
    expect([...diagnosed].filter(([line]) => !marked.includes(line))).toEqual([]);
    expect([...diagnosed.keys()].sort((a, b) => a - b)).toEqual(marked);
    expect(marked.length).toBeGreaterThan(0);
  }, 60_000); // A program over the package's sources takes the compiler a few seconds.
});
