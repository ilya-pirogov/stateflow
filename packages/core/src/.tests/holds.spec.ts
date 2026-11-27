import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type InstanceOf,
  type Items,
  ok,
  ResultKind,
  type StateFlowLogEntry,
  type StateInstance,
  type StateManager,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * Nested states declared: `.holds({ <prop>: state })` names the props that hold nested states and the state each
 * holds, an instance of it, null, or its Items. Building an instance checks it, by the held instance's or the Items'
 * definition, never item by item, and the engine finds the nodes in the declared props only. A nested state may
 * declare the view of its parent its reducers read through `ctx.parent`, which a holder's `.holds()` checks its props
 * against. Definitions with reducers are made inside each test, because defineFlow binds once per variant.
 */
describe("nested states declared", () => {
  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;
  const promote = defineSignal("promote");

  /** A member, which promote takes from waiting to active. */
  function defineMember() {
    const member = defineState<{ id: number }>()
      .name("member")
      .signals({ promote })
      .variant("waiting", { initial: true })
      .variant("active")
      .build();
    defineFlow(member.waiting, { promote: (m) => member.active(m) });
    defineFlow(member.active, {});
    return member;
  }

  /**
   * A second definition built as defineMember builds one, under the same name: its instances and Items have the types
   * of a member's, so only the check at construction tells them apart.
   */
  const twin = defineState<{ id: number }>()
    .name("member")
    .signals({ promote })
    .variant("waiting", { initial: true })
    .variant("active")
    .build();
  const guest = defineState<{ id: number }>().name("guest").variant("in", { initial: true }).build();

  /** A room that holds one host and members by key, both members, and data in `note`. */
  function defineRoom(member: ReturnType<typeof defineMember>) {
    return defineState<{
      host: InstanceOf<typeof member> | null;
      members: Items<typeof member, number>;
      note: unknown;
    }>()
      .name("room")
      .holds({ host: member, members: member })
      .variant("open", { initial: true })
      .build();
  }

  it("a prop declared for a state holds an instance of it, which is a node of the flow: a signal reaches it", () => {
    const member = defineMember();
    const room = defineRoom(member);
    const target = { room: { host: member.waiting({ id: 1 }), members: member.items<number>(), note: "" } };
    applyFlow(target, [room], () => {});

    expect(dispatch(target, promote()).kind).toBe(ResultKind.OK);
    expect(String(stateVar(target.room.host))).toBe("member.active");
  });

  it("a prop declared for a state may hold null, where the flow has no node", () => {
    const member = defineMember();
    const room = defineRoom(member);
    const target = { room: { host: null, members: member.items<number>(), note: "" } };
    applyFlow(target, [room], () => {});

    expect(dispatch(target, promote()).message).toBe("no reducer for promote in room.open");
  });

  it("a prop declared for a state holds its Items, whose items are nodes; Items of another definition throw SF102", () => {
    const member = defineMember();
    const room = defineRoom(member);
    const target = {
      room: { host: null, members: member.items<number>().with(7, member.waiting({ id: 7 })), note: "" },
    };
    applyFlow(target, [room], () => {});

    expect(dispatch(target, promote()).kind).toBe(ResultKind.OK);
    expect(String(stateVar(target.room.members.get(7)))).toBe("member.active");
    expect(() => room.open({ host: null, members: twin.items<number>(), note: "" })).toThrow(
      `room.open: members holds member; room declares member there${suffix("SF102")}`,
    );
  });

  it("an instance of another definition in a declared prop throws SF102", () => {
    const member = defineMember();
    const room = defineRoom(member);

    expect(() => room.open({ host: twin.waiting({ id: 1 }), members: member.items<number>(), note: "" })).toThrow(
      `room.open: host holds member; room declares member there${suffix("SF102")}`,
    );
  });

  it("a prop the declaration leaves out may hold data but no nested state: one there throws SF102", () => {
    const member = defineMember();
    const room = defineRoom(member);

    expect(room.open({ host: null, members: member.items<number>(), note: { text: "hi" } }).note).toEqual({
      text: "hi",
    });
    expect(() => room.open({ host: null, members: member.items<number>(), note: guest.in({ id: 2 }) })).toThrow(
      `room.open: note holds guest; room declares none there${suffix("SF102")}`,
    );
  });

  it("a declared prop may be undefined, and a getter the parser derives may return a nested state: neither is a position", () => {
    const member = defineMember();
    type Member = InstanceOf<typeof member>;
    const team = defineState<{
      lead?: Member;
      members: Items<typeof member, number>;
      readonly first: Member | undefined;
    }>()
      .name("team")
      .holds({ lead: member, members: member })
      .variant("on", { initial: true })
      .parser((p) => ({
        lead: (p as { lead?: Member }).lead,
        members: (p as { members: Items<typeof member, number> }).members,
        get first(): Member | undefined {
          return this.members.get(1);
        },
      }))
      .build();
    const members = member.items<number>().with(1, member.waiting({ id: 1 }));
    // The parser derives first, whatever is given for it.
    const target = { team: team.on({ lead: undefined, members, first: undefined }) };
    applyFlow(target, [team], () => {});

    expect(dispatch(target, promote()).kind).toBe(ResultKind.OK);
    expect(String(stateVar(target.team.first))).toBe("member.active");
    expect(target.team.lead).toBeUndefined();
  });

  it("the nodes of a declaring state come in the order of its declaration, not of its props", async () => {
    const member = defineMember();
    type Member = InstanceOf<typeof member>;
    const pair = defineState<{ first: Member; second: Member }>()
      .name("pair")
      .holds({ second: member, first: member })
      .variant("on", { initial: true })
      .build();
    const entries: StateFlowLogEntry[] = [];
    const target = { pair: { first: member.waiting({ id: 1 }), second: member.waiting({ id: 2 }) } };
    applyFlow(target, [pair], () => {}, { logHandlers: [(entry) => entries.push(entry)] });

    dispatch(target, promote());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(entries[0].stateChanges.map((change) => change.stateName)).toEqual(["pair", "pair.second", "pair.first"]);
  });

  it("applyFlow claims the result names of the states a declaration names, held or not: a clash throws SF014", () => {
    const book = defineState<{ title: string }>()
      .name("book")
      .variant("open", { initial: true, results: { loaded: (data) => data as { title: string } } })
      .build();
    const shelf = defineState<{ book: InstanceOf<typeof book> | null }>()
      .name("shelf")
      .holds({ book })
      .variant("on", { initial: true })
      .build();
    const driver = defineState<{ url: string }>()
      .name("driver")
      .variant("idle", { initial: true, results: { loaded: (data) => data as { url: string } } })
      .build();

    expect(() => applyFlow({ shelf: { book: null }, driver: { url: "" } }, [shelf, driver], () => {})).toThrow(
      "book and driver both declare a result named loaded",
    );
  });

  describe("the parent view", () => {
    it("a nested state's ctx.parent is the view of its parent it declares, or undefined, and the parent instance at run time; a state that declares none reads any instance or none", () => {
      const meter = defineState<{ level: number }, any, { readonly volume: number }>()
        .name("meter")
        .signals({ promote })
        .variant("on", { initial: true })
        .build();
      defineFlow(meter.on, {
        promote: (m, _payload, ctx) => {
          expectTypeOf(ctx.parent).toEqualTypeOf<{ readonly volume: number } | undefined>();
          return { ...m, level: ctx.parent?.volume ?? -1 };
        },
      });
      const mixer = defineState<{ volume: number; meter: InstanceOf<typeof meter> }>()
        .name("mixer")
        .signals({ promote })
        .holds({ meter })
        .variant("on", { initial: true })
        .build();
      defineFlow(mixer.on, {
        promote: (m, _payload, ctx) => {
          expectTypeOf(ctx.parent).toEqualTypeOf<StateInstance | undefined>();
          return m;
        },
      });
      const target = { mixer: { volume: 0.5, meter: meter.on({ level: 0 }) } };
      applyFlow(target, [mixer], () => {});

      dispatch(target, promote());

      expect(target.mixer.meter.level).toBe(0.5);
    });

    it("ctx.parent is undefined at the top level, and in an exit handler's builder when the parent left in the same step", () => {
      const drop = defineSignal("drop");
      const meter = defineState<{ level: number }, any, { readonly volume: number }>()
        .name("meter")
        .signals({ promote })
        .variant("on", {
          initial: true,
          handlers: {
            release: { on: "exit", args: (_m, ctx) => ({ volume: ctx.parent?.volume }), outcomes: { released: ok() } },
          },
        })
        .variant("off")
        .build();
      defineFlow(meter.on, { promote: (m, _payload, ctx) => meter.off({ ...m, level: ctx.parent?.volume ?? -1 }) });
      defineFlow(meter.off, {});
      const mixer = defineState<{ volume: number; meter: InstanceOf<typeof meter> }>()
        .name("mixer")
        .holds({ meter })
        .variant("on", { initial: true })
        .build();
      const desk = defineState<{ mixer: InstanceOf<typeof mixer> | null }>()
        .name("desk")
        .signals({ drop })
        .holds({ mixer })
        .variant("open", { initial: true })
        .build();
      defineFlow(desk.open, { drop: (d) => ({ ...d, mixer: null }) });
      const released: unknown[] = [];
      const setup = (sm: StateManager) =>
        sm.addHandler(meter.on.handlers.release, (args, { answer }) => {
          released.push(args.volume);
          return answer.released();
        });

      const alone = { meter: { level: 0 } };
      applyFlow(alone, [meter], setup);
      expect(dispatch(alone, promote()).kind).toBe(ResultKind.OK);
      expect(alone.meter.level).toBe(-1);

      const held = { desk: { mixer: mixer.on({ volume: 0.5, meter: meter.on({ level: 0 }) }) } };
      applyFlow(held, [desk], setup);
      expect(dispatch(held, drop()).kind).toBe(ResultKind.OK);
      expect(released).toEqual([undefined, undefined]);
    });

    it("the compile fixture fails exactly on its marked lines: a holder whose props do not fit the view its held state declares, or a handler's builder that reads what the view lacks", () => {
      const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
      const file = join(repo, "src/.tests/fixtures/holds-typing.ts");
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
});
