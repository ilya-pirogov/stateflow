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
  type InstanceOf,
  type Items,
  noOutcome,
  ok,
  ResultKind,
  replaceHandlers,
  type StateDefinition,
  type StateFlowLogEntry,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * Nested states declared: `.holds({ <prop>: state })` names the props that hold nested states and the state each
 * holds, an instance of it, null, or its Items. Building an instance checks it, by the held instance's or the Items'
 * definition, never item by item. A state that holds itself names itself by a function. Definitions with reducers are
 * made inside each test, because defineFlow binds once per variant.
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
    defineFlow(member.waiting, { signals: { promote: (m) => member.active(m) } });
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

  it("a state that declares nothing it holds holds no nested state: an instance or Items in any prop throws SF102", () => {
    const member = defineMember();
    const lobby = defineState<{ visitor: unknown }>().name("lobby").variant("open", { initial: true }).build();

    expect(lobby.open({ visitor: { id: 1 } }).visitor).toEqual({ id: 1 });
    expect(() => lobby.open({ visitor: member.waiting({ id: 1 }) })).toThrow(
      `lobby.open: visitor holds member; lobby declares none there${suffix("SF102")}`,
    );
    expect(() => lobby.open({ visitor: member.items() })).toThrow(
      `lobby.open: visitor holds member; lobby declares none there${suffix("SF102")}`,
    );
  });

  it("a prop named as a member of Object.prototype is declared by .holds() alone: a nested state there throws SF102", () => {
    const member = defineMember();
    const lobby = defineState<{ constructor: unknown }>().name("lobby").variant("open", { initial: true }).build();
    // An own enumerable __proto__ key, as JSON.parse makes one.
    const proto = Object.defineProperty({}, "__proto__", { value: member.waiting({ id: 1 }), enumerable: true });

    expect(() => lobby.open({ constructor: member.waiting({ id: 1 }) })).toThrow(
      `lobby.open: constructor holds member; lobby declares none there${suffix("SF102")}`,
    );
    expect(() => lobby.open(proto as { constructor: unknown })).toThrow(
      `lobby.open: __proto__ holds member; lobby declares none there${suffix("SF102")}`,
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

  it("building an instance freezes deep the data a getter the parser defines returns", () => {
    const derived = { list: [{ text: "lead" }] };
    const note = defineState<{ readonly derived: { list: { text: string }[] } }>()
      .name("note")
      .variant("on", { initial: true })
      .parser(() => ({
        get derived() {
          return derived;
        },
      }))
      .build();

    // The parser derives `derived`, whatever is given for it.
    note.on({ derived: { list: [] } });

    expect(Object.isFrozen(derived.list[0])).toBe(true);
  });

  it("a nested state inside the data a getter the parser defines returns throws SF079, as inside any prop's data", () => {
    const member = defineMember();
    const team = defineState<{ members: Items<typeof member, number>; readonly firsts: unknown[] }>()
      .name("team")
      .holds({ members: member })
      .variant("on", { initial: true })
      .parser((p) => ({
        members: (p as { members: Items<typeof member, number> }).members,
        get firsts(): unknown[] {
          return [this.members.get(1)];
        },
      }))
      .build();
    const members = member.items<number>().with(1, member.waiting({ id: 1 }));

    // The parser derives firsts, whatever is given for it.
    expect(() => team.on({ members, firsts: [] })).toThrow(
      `State prop \`firsts\` holds member.waiting(id=1) inside its data; ` +
        `a nested state goes directly in a prop, as an instance or in Items (def.items()).${suffix("SF079")}`,
    );
  });

  it("the nodes of a declaring state come in the order of its props, not of its declaration", async () => {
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

    expect(entries[0].stateChanges.map((change) => change.stateName)).toEqual(["pair", "pair.first", "pair.second"]);
  });

  /** An enter handler that declares the outcome loaded, which carries `D`. */
  const loading = <D extends object>() =>
    ({ load: { on: "enter", args: () => ({}), outcomes: { loaded: ok<D>() } } }) as const;

  it("applyFlow claims the outcome names of a definition only .holds() names, even while its prop is null: a clash throws SF014", () => {
    const book = defineState<{ title: string }>()
      .name("book")
      .variant("open", { initial: true, handlers: loading<{ title: string }>() })
      .build();
    const shelf = defineState<{ book: InstanceOf<typeof book> | null }>()
      .name("shelf")
      .holds({ book })
      .variant("on", { initial: true })
      .build();
    const driver = defineState<{ url: string }>()
      .name("driver")
      .variant("idle", { initial: true, handlers: loading<{ url: string }>() })
      .build();

    expect(() => applyFlow({ shelf: { book: null }, driver: { url: "" } }, [shelf, driver], () => {})).toThrow(
      "book and driver both declare an outcome named loaded",
    );
  });

  it("a state that holds Items of itself names itself by a function: its tree builds, passes the check, and applyFlow's walk of its declared tree ends", () => {
    // A definition whose props name it cannot be inferred from its own initializer, so its type is written out.
    interface Folder {
      folders: Items<FolderDefinition, number>;
    }
    type FolderDefinition = StateDefinition<Folder, "waiting" | "active", { promote: typeof promote }, "folder">;
    const folder: FolderDefinition = defineState<Folder>()
      .name("folder")
      .signals({ promote })
      .holds({ folders: () => folder })
      .variant("waiting", { initial: true, handlers: loading<Folder>() })
      .variant("active")
      .build();
    defineFlow(folder.waiting, { signals: { promote: (f) => folder.active(f) }, outcomes: { loaded: (f) => f } });
    defineFlow(folder.active, {});
    const driver = defineState<{ url: string }>()
      .name("driver")
      .variant("idle", { initial: true, handlers: loading<{ url: string }>() })
      .build();
    const leaf = folder.waiting({ folders: folder.items<number>() });
    const target = {
      folder: {
        folders: folder.items<number>().with(1, folder.waiting({ folders: folder.items<number>().with(2, leaf) })),
      },
    };
    applyFlow(target, [folder], () => {});
    // addHandler types an implementation by the handlers a definition's type names, and the folder's type, written
    // out, names none; so a stand-in answers for its declared handler.
    using _standIns = replaceHandlers(target, () => () => noOutcome);

    expect(dispatch(target, promote()).kind).toBe(ResultKind.OK);
    expect(String(stateVar(target.folder.folders.get(1)?.folders.get(2)))).toBe("folder.active");
    // The clash with the folder's outcome shows that applyFlow walked the folder's declared tree, and returned.
    expect(() =>
      applyFlow({ folder: { folders: folder.items<number>() }, driver: { url: "" } }, [folder, driver], () => {}),
    ).toThrow("folder and driver both declare an outcome named loaded");
  });

  it("a function in .holds() is called only for a prop that holds a nested state: a holder built before the state it returns exists may hold null there", () => {
    const tree = defineState<{ child: InstanceOf<typeof node> | null }>()
      .name("tree")
      .holds({ child: () => node })
      .variant("on", { initial: true })
      .build();

    expect(tree.on({ child: null }).child).toBeNull();
    const node = defineState<{ id: number }>().name("node").variant("on", { initial: true }).build();
    expect(tree.on({ child: node.on({ id: 1 }) }).child?.id).toBe(1);
  });

  it("the compile fixture fails exactly on its marked lines: a prop the state lacks, one typed as data, as another state's instance or as another state's Items, whether the state is named or returned by a function", () => {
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
