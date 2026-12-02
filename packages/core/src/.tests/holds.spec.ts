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
  listen,
  listHandlers,
  listStates,
  lock,
  noOutcome,
  ok,
  ResultKind,
  replaceHandlers,
  type StateDefinition,
  type StateFlowLogEntry,
  StateResult,
  settled,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";
import { HOLDS } from "../symbols";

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

  it("the compile fixture fails exactly on its marked lines: a prop the state lacks, one typed as data, as another state's instance or as another state's Items, whether the state is named or returned by a function; a list that leaves out a state the prop's type admits, or that is given for an Items", () => {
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

  /**
   * A prop that `.holds()` gives a list holds an instance of one of the listed states, or null. The states one entry
   * lists may declare outcomes of one name: the node that answered runs its own row of it, and another state takes
   * it from any of them by one row under `takes`, whose `from` lists their handlers.
   */
  describe("a prop that holds one of several states", () => {
    const use = defineSignal("use");
    const swap = defineSignal("swap");
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    const side = (x: object | undefined): string => (x === undefined ? "none" : String(x));

    /**
     * Two kinds of driver, each its own state with its own props, whose variants, handlers, outcomes and event have
     * the same names. Entering loading runs attach, a new instance of it refresh, leaving it detach; its background
     * handler fetch answers loaded, whose row moves the driver to ready. Each tells changed with its two sides. Returns
     * the two states and their loading's refs.
     */
    function defineDrivers() {
      const webrtc = defineState<{ room: string }>()
        .name("webrtc")
        .variant("loading", { initial: true })
        .variant("ready")
        .events({ changed: (before, after) => [side(before), side(after)] })
        .build();
      const webrtcLoading = defineFlow(webrtc.loading, {
        handlers: {
          attach: { on: "enter", args: (d) => ({ room: d.room }), outcomes: { attached: ok() } },
          refresh: { on: "update", args: (d) => ({ room: d.room }), outcomes: { refreshed: ok() } },
          detach: { on: "exit", args: (d) => ({ room: d.room }), outcomes: { detached: ok() } },
          fetch: {
            on: "background",
            args: (d) => ({ room: d.room }),
            outcomes: { loaded: ok<{ label: string }>().row((d) => webrtc.ready(d)) },
          },
        },
      });
      defineFlow(webrtc.ready, {});
      const hls = defineState<{ manifest: string }>()
        .name("hls")
        .variant("loading", { initial: true })
        .variant("ready")
        .events({ changed: (before, after) => [side(before), side(after)] })
        .build();
      const hlsLoading = defineFlow(hls.loading, {
        handlers: {
          attach: { on: "enter", args: (d) => ({ manifest: d.manifest }), outcomes: { attached: ok() } },
          refresh: { on: "update", args: (d) => ({ manifest: d.manifest }), outcomes: { refreshed: ok() } },
          detach: { on: "exit", args: (d) => ({ manifest: d.manifest }), outcomes: { detached: ok() } },
          fetch: {
            on: "background",
            args: (d) => ({ manifest: d.manifest }),
            outcomes: { loaded: ok<{ label: string }>().row((d) => hls.ready(d)) },
          },
        },
      });
      defineFlow(hls.ready, {});
      return { webrtc, hls, webrtcLoading, hlsLoading };
    }
    type Drivers = ReturnType<typeof defineDrivers>;
    type Driver = InstanceOf<Drivers["webrtc"]> | InstanceOf<Drivers["hls"]>;

    /** A player whose driver is one of the two kinds or none: use gives it a webrtc driver, swap an hls one. */
    function definePlayer({ webrtc, hls }: Drivers) {
      const player = defineState<{ driver: Driver | null }>()
        .name("player")
        .signals({ use, swap })
        .holds({ driver: [webrtc, hls] })
        .variant("on", { initial: true })
        .build();
      defineFlow(player.on, {
        signals: {
          use: () => ({ driver: webrtc.loading({ room: "r1" }) }),
          swap: () => ({ driver: hls.loading({ manifest: "m.m3u8" }) }),
        },
      });
      return player;
    }

    /** A background handler's call the test answers. */
    type Fetch = {
      id: string;
      path: string;
      signal: AbortSignal;
      answer: { loaded: (data: { label: string }) => unknown };
      resolve: (outcome: unknown) => void;
    };

    /**
     * Stands in for every handler of `target`: each one inside a step records its id and arguments in `calls` and
     * answers its one outcome; each background fetch stays open in `fetches` until the test answers it.
     */
    function standIn(target: object) {
      const calls: Array<[string, object]> = [];
      const fetches: Fetch[] = [];
      const disposable = replaceHandlers(target, (handler, { on, path }) => (args, tools) => {
        const { answer, signal } = tools as { answer: Record<string, (data?: object) => unknown>; signal: AbortSignal };
        if (on === "background") {
          return new Promise((resolve) => fetches.push({ id: handler.id, path, signal, answer, resolve } as Fetch));
        }
        calls.push([handler.id, args]);
        return Object.values(answer)[0]();
      });
      return { calls, fetches, [Symbol.dispose]: () => disposable[Symbol.dispose]() };
    }

    it("a prop declared with a list builds with an instance of each listed state and with null; an instance of an unlisted state throws SF102, which names the listed ones", () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const flv = defineState<{ url: string }>().name("flv").variant("idle", { initial: true }).build();

      expect(String(player.on({ driver: drivers.webrtc.loading({ room: "r1" }) }))).toBe(
        "player.on(driver=webrtc.loading(room=r1))",
      );
      expect(String(player.on({ driver: drivers.hls.ready({ manifest: "m" }) }))).toBe(
        "player.on(driver=hls.ready(manifest=m))",
      );
      expect(player.on({ driver: null }).driver).toBeNull();
      // A cast: the type refuses the flv driver, which the list leaves out.
      expect(() => player.on({ driver: flv.idle({ url: "" }) as never })).toThrow(
        `player.on: driver holds flv; player declares webrtc, hls there${suffix("SF102")}`,
      );
    });

    it("a list, and a single state, given as they are, are kept as one list that every read returns: the check at each build of an instance makes none", () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const lamp = defineState<{ on: boolean }>().name("lamp").variant("off", { initial: true }).build();
      const room = defineState<{ lamp: InstanceOf<typeof lamp> | null }>()
        .name("room")
        .holds({ lamp })
        .variant("lit", { initial: true })
        .build();

      expect(player[HOLDS].driver()).toBe(player[HOLDS].driver());
      expect(room[HOLDS].lamp()).toBe(room[HOLDS].lamp());
      expect(room[HOLDS].lamp()).toEqual([lamp]);
    });

    it("a list returned by a function names states not built yet: a state that lists itself, and one built after it", () => {
      // A definition whose props name it cannot be inferred from its own initializer, so its type is written out.
      interface Folder {
        inside: InstanceOf<FolderDefinition> | InstanceOf<typeof file> | null;
      }
      type FolderDefinition = StateDefinition<Folder, "open", unknown, "folder">;
      const folder: FolderDefinition = defineState<Folder>()
        .name("folder")
        .holds({ inside: () => [folder, file] })
        .variant("open", { initial: true })
        .build();
      const file = defineState<{ size: number }>().name("file").variant("closed", { initial: true }).build();

      const tree = folder.open({ inside: folder.open({ inside: file.closed({ size: 1 }) }) });

      expect(String(tree)).toBe("folder.open(inside=folder.open(inside=file.closed(size=1)))");
      expect(listStates([folder]).map(({ name, holds }) => [name, holds])).toEqual([
        ["folder", { inside: ["folder", "file"] }],
        ["file", {}],
      ]);
    });

    it("listStates, listHandlers and the check that every declared handler is set read every listed state: the first send is refused while no node holds one", () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const target = { player: { driver: null } };
      applyFlow(target, [player], () => {});

      expect(listStates([player]).map(({ name, holds }) => [name, holds])).toEqual([
        ["player", { driver: ["webrtc", "hls"] }],
        ["webrtc", {}],
        ["hls", {}],
      ]);
      expect(listHandlers(target).map(({ variant, name }) => `${variant}.${name}`)).toEqual([
        "webrtc.loading.attach",
        "webrtc.loading.refresh",
        "webrtc.loading.detach",
        "webrtc.loading.fetch",
        "hls.loading.attach",
        "hls.loading.refresh",
        "hls.loading.detach",
        "hls.loading.fetch",
      ]);
      expect(() => dispatch(target, use())).toThrow(
        "no implementation is set for webrtc.loading.attach, webrtc.loading.refresh, webrtc.loading.detach, " +
          "webrtc.loading.fetch, hls.loading.attach, hls.loading.refresh, hls.loading.detach, hls.loading.fetch;",
      );
    });

    it("a row that gives the prop an instance of another listed state exits the old node and enters the new one, each handler with its own state's arguments, and runs no update handler, though variant and handlers have the same names", () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const target = { player: { driver: null } };
      applyFlow(target, [player], () => {});
      using handlers = standIn(target);

      dispatch(target, use());
      dispatch(target, swap());

      expect(handlers.calls).toEqual([
        ["webrtc.loading.attach", { room: "r1" }],
        ["webrtc.loading.detach", { room: "r1" }],
        ["hls.loading.attach", { manifest: "m.m3u8" }],
      ]);
    });

    it("the same replacement while the old node's background handler runs drops its answer, which changes nothing; the new node's own background handler runs and its answer is taken", async () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const target = { player: { driver: null } };
      applyFlow(target, [player], () => {});
      using handlers = standIn(target);
      const used = dispatch(target, use());
      const swapped = dispatch(target, swap());
      const [webrtcFetch, hlsFetch] = handlers.fetches;

      webrtcFetch.resolve(webrtcFetch.answer.loaded({ label: "webrtc" }));
      hlsFetch.resolve(hlsFetch.answer.loaded({ label: "hls" }));
      await swapped.done();

      expect(handlers.fetches.map(({ id, path }) => `${id} at ${path}`)).toEqual([
        "webrtc.loading.fetch at player.driver",
        "hls.loading.fetch at player.driver",
      ]);
      expect(webrtcFetch.signal.aborted).toBe(true);
      expect((await used.done()).outcomesOf(drivers.webrtcLoading.fetch)).toMatchObject([{ kind: "dropped" }]);
      expect(String(target.player)).toBe("player.on(driver=hls.ready(manifest=m.m3u8))");
    });

    it("the same replacement while the old node's transition is pending ends that transition as a replacement by another instance of its own state ends it", async () => {
      const start = defineSignal("start");
      const stop = defineSignal("stop");
      /** A link whose start is a declared transition through connecting to live, whose transition handler connects. */
      function defineLink<N extends string>(name: N) {
        const link = defineState<{ id: string }>()
          .name(name)
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("connecting", { transitional: true })
          .variant("live", { async: true })
          .variant("failed")
          .build();
        defineFlow(link.idle, {
          signals: { start: (l) => StateResult.transition(link.live(l), link.connecting(l), link.failed(l)) },
        });
        defineFlow(link.live, {
          handlers: { connect: { on: "transition", args: () => ({}), outcomes: { connected: ok() } } },
        });
        return link;
      }

      // How the cam's pending transition ends: replaced first by a cam, its own state, then by a mic.
      const ends: Array<{
        stopKind: ResultKind;
        startEnd: string;
        connectAborted: boolean[];
        loggedAborted?: string[];
      }> = [];
      for (const replacedBy of ["cam", "mic"] as const) {
        const cam = defineLink("cam");
        const mic = defineLink("mic");
        const media = defineState<{ link: InstanceOf<typeof cam> | InstanceOf<typeof mic> }>()
          .name("media")
          .signals({ stop })
          .holds({ link: [cam, mic] })
          .variant("on", { initial: true })
          .build();
        // A new link in place of the one whose transition is pending; the link's temp has no row for stop.
        defineFlow(media.on, {
          signals: { stop: () => ({ link: (replacedBy === "cam" ? cam : mic).idle({ id: "new" }) }) },
        });
        const entries: StateFlowLogEntry[] = [];
        const target = { media: { link: cam.idle({ id: "old" }) } };
        applyFlow(target, [media], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
        const signals: AbortSignal[] = [];
        // Each connect waits until its signal aborts, and then throws the signal's reason.
        using _standIns = replaceHandlers(target, () => (_args, tools) => {
          const { signal } = tools as { signal: AbortSignal };
          signals.push(signal);
          return new Promise((_resolve, fail) => signal.addEventListener("abort", () => fail(signal.reason)));
        });
        const send = await lock(target);
        const original = send(start());

        const aborting = send(stop(), { abort: true });
        await tick();

        expect(String(target.media)).toBe(`media.on(link=${replacedBy}.idle(id=new))`);
        ends.push({
          stopKind: (await aborting.done()).kind,
          startEnd: String(await original.done()),
          connectAborted: signals.map((signal) => signal.aborted),
          // The accepted abort's log entry names the nodes whose transitions it aborted.
          loggedAborted: await send[Symbol.asyncDispose]()
            .then(tick)
            .then(() => entries.find((entry) => entry.aborted !== undefined)?.aborted),
        });
      }

      const [byOwnState, byOtherState] = ends;
      expect(byOtherState).toEqual(byOwnState);
      expect(byOwnState).toEqual({
        stopKind: ResultKind.OK,
        startEnd: "Rejected: aborted by stop",
        connectAborted: [true],
        loggedAborted: ["media.link"],
      });
    });

    it("events at such a replacement: the old state's builders get (old, undefined), then the new one's (undefined, next), so no builder gets an instance of another state; the log keeps one change for the position", async () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const entries: StateFlowLogEntry[] = [];
      const target = { player: { driver: null } };
      applyFlow(target, [player], () => {}, { logHandlers: [(entry) => entries.push(entry)] });
      using _handlers = standIn(target);
      const told: string[] = [];
      using _webrtc = listen(target, drivers.webrtc.events.changed, (sides) => told.push(`webrtc: ${sides}`));
      using _hls = listen(target, drivers.hls.events.changed, (sides) => told.push(`hls: ${sides}`));
      dispatch(target, use());
      await settled(target);
      told.length = 0;

      dispatch(target, swap());
      await settled(target);
      await tick();

      expect(told).toEqual(["webrtc: webrtc.loading(room=r1),none", "hls: none,hls.loading(manifest=m.m3u8)"]);
      expect(entries.at(-1)?.stateChanges.map((change) => change.stateName)).toEqual(["player", "player.driver"]);
    });

    it("listed states may declare outcomes of one name; a third that declares it and is listed with only one of them is refused (SF014), as are two that no entry lists together", () => {
      const loads = <N extends string>(name: N) =>
        defineState<{ n: number }>()
          .name(name)
          .variant("loading", {
            initial: true,
            handlers: { fetch: { on: "background", args: () => ({}), outcomes: { loaded: ok() } } },
          })
          .build();
      const a = loads("a");
      const b = loads("b");
      const c = loads("c");
      type Held = InstanceOf<typeof a> | InstanceOf<typeof b> | InstanceOf<typeof c> | null;
      const holder = (lists: Readonly<Record<"first" | "second", readonly (typeof a | typeof b | typeof c)[]>>) =>
        defineState<{ first: Held; second: Held }>()
          .name("holder")
          .holds(lists)
          .variant("on", { initial: true })
          .build();
      const target = () => ({ holder: { first: null, second: null }, other: { n: 0 } });

      expect(() => applyFlow(target(), [holder({ first: [a, b], second: [b] })], () => {})).not.toThrow();
      expect(() => applyFlow(target(), [holder({ first: [a, b], second: [b, c] })], () => {})).toThrow(
        "a and c both declare an outcome named loaded; every state with a row of that name takes it, so one state of a " +
          `flow declares it, or several that one .holds() entry lists together${suffix("SF014")}`,
      );
      const other = loads("other");
      expect(() => applyFlow(target(), [holder({ first: [a, b], second: [b] }), other], () => {})).toThrow(
        "a and other both declare an outcome named loaded",
      );
    });

    it("whichever listed state answers, a state that does not declare the name takes it by its one row, with that answer's data", async () => {
      const drivers = defineDrivers();
      const player = definePlayer(drivers);
      const quality = defineState<{ label: string }>().name("quality").variant("shown", { initial: true }).build();
      defineFlow(quality.shown, {
        takes: [
          {
            from: () => [drivers.webrtcLoading.fetch, drivers.hlsLoading.fetch],
            rows: { loaded: (_q, { label }) => ({ label }) },
          },
        ],
      });
      const target = { player: { driver: null }, quality: { label: "" } };
      applyFlow(target, [player, quality], () => {});
      using handlers = standIn(target);
      const labels: string[] = [];

      for (const signal of [use, swap]) {
        const sent = dispatch(target, signal());
        const fetch = handlers.fetches.at(-1) as Fetch;
        fetch.resolve(fetch.answer.loaded({ label: fetch.id }));
        await sent.done();
        labels.push(target.quality.label);
      }

      expect(labels).toEqual(["webrtc.loading.fetch", "hls.loading.fetch"]);
    });

    it("two nodes of different listed states that share a background outcome's name, each with its own row of it: one's answer runs its own row only, never the other node's", async () => {
      const both = defineSignal("both");
      const { webrtc, hls } = defineDrivers();
      const player = defineState<{ main: Driver | null; preview: Driver | null }>()
        .name("player")
        .signals({ both })
        .holds({ main: [webrtc, hls], preview: [webrtc, hls] })
        .variant("on", { initial: true })
        .build();
      defineFlow(player.on, {
        signals: {
          both: () => ({ main: webrtc.loading({ room: "r1" }), preview: hls.loading({ manifest: "m.m3u8" }) }),
        },
      });
      const target = { player: { main: null, preview: null } };
      applyFlow(target, [player], () => {});
      using handlers = standIn(target);
      const sent = dispatch(target, both());
      const [mainFetch, previewFetch] = handlers.fetches;

      mainFetch.resolve(mainFetch.answer.loaded({ label: "main" }));
      await tick();

      expect(String(target.player)).toBe("player.on(main=webrtc.ready(room=r1) preview=hls.loading(manifest=m.m3u8))");
      previewFetch.resolve(previewFetch.answer.loaded({ label: "preview" }));
      await sent.done();
      expect(String(target.player)).toBe("player.on(main=webrtc.ready(room=r1) preview=hls.ready(manifest=m.m3u8))");
    });
  });
});
