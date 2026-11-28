import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  HandlerResult,
  type InstanceOf,
  type Items,
  listHandlers,
  listStates,
  mockHandlers,
  ok,
  passedByCaller,
  rejected,
  replaceHandlers,
  StateResult,
  setHandlersDisabled,
  timedOut,
} from "..";

describe("listStates and listHandlers", () => {
  const add = defineSignal<{ id: string }>("add");
  const load = defineSignal("load");
  const tick = defineSignal("tick");

  type Track = { id: string; n: number };
  const track = defineState<Track>()
    .name("track")
    .signals({ tick })
    .variant("idle", { initial: true })
    .variant("playing", {
      handlers: { start: { on: "enter", args: (t) => ({ id: t.id }), outcomes: { started: ok() } } },
    })
    .build();
  defineFlow(track.idle, { signals: { tick: (t) => track.playing(t) } });
  // track.playing has no reducer.

  type Player = { url: string; tracks: Items<typeof track> };
  const player = defineState<Player>()
    .name("player")
    .signals({ add, load, tick })
    .holds({ tracks: track })
    .variant("empty", { initial: true })
    .variant("loading", { transitional: true })
    .variant("ready", {
      async: true,
      handlers: {
        fetch: { on: "transition", args: (p) => ({ url: p.url }), outcomes: { loaded: ok<{ url: string }>() } },
      },
    })
    .variant("failed")
    .build();
  defineFlow(player.empty, {
    signals: {
      load: (p) => StateResult.transition(player.ready(p), player.loading(p), player.failed(p)),
      add: (p, { id }) => ({ ...p, tracks: p.tracks.with(id, track.idle({ id, n: 0 })) }),
    },
    outcomes: { loaded: (p) => p },
  });
  defineFlow(player.ready, { signals: { tick: (p) => p }, outcomes: { loaded: (p, { url }) => ({ ...p, url }) } });

  const make = () => ({ player: { url: "", tracks: track.items() } });

  it("lists a flow with nested states and an Items collection, in the caller's and the declarations' order", () => {
    expect(listStates([player, track])).toStrictEqual([
      {
        name: "player",
        signals: ["add", "load", "tick"],
        facts: [],
        holds: { tracks: "track" },
        events: [],
        variants: [
          {
            name: "empty",
            initial: true,
            transitional: false,
            async: false,
            signals: ["load", "add"],
            outcomeRows: ["loaded"],
            results: [],
            handlers: [],
            facts: [],
          },
          {
            name: "loading",
            initial: false,
            transitional: true,
            async: false,
            signals: [],
            outcomeRows: [],
            results: [],
            handlers: [],
            facts: [],
          },
          {
            name: "ready",
            initial: false,
            transitional: false,
            async: true,
            signals: ["tick"],
            outcomeRows: ["loaded"],
            results: [],
            handlers: [
              {
                name: "fetch",
                id: "player.ready.fetch",
                on: "transition",
                outcomes: [{ name: "loaded", kind: "ok" }],
              },
            ],
            facts: [],
          },
          {
            name: "failed",
            initial: false,
            transitional: false,
            async: false,
            signals: [],
            outcomeRows: [],
            results: [],
            handlers: [],
            facts: [],
          },
        ],
      },
      {
        name: "track",
        signals: ["tick"],
        facts: [],
        holds: {},
        events: [],
        variants: [
          {
            name: "idle",
            initial: true,
            transitional: false,
            async: false,
            signals: ["tick"],
            outcomeRows: [],
            results: [],
            handlers: [],
            facts: [],
          },
          {
            name: "playing",
            initial: false,
            transitional: false,
            async: false,
            signals: [],
            outcomeRows: [],
            results: [],
            handlers: [
              {
                name: "start",
                id: "track.playing.start",
                on: "enter",
                outcomes: [{ name: "started", kind: "ok" }],
              },
            ],
            facts: [],
          },
        ],
      },
    ]);
  });

  it("lists variants as the definition's keys go, integer names first, and no signal mapped to undefined", () => {
    const go = defineSignal("go");
    const stop = defineSignal("stop");
    const numbered = defineState()
      .name("numbered")
      .signals({ go, stop })
      .variant("b", { initial: true })
      .variant("2")
      .variant("1")
      .build();
    // defineFlow takes undefined under a signal's name without a cast; dispatching it finds no reducer.
    defineFlow(numbered.b, { signals: { go: undefined, stop: (s) => numbered[1](s) } });
    const [listed] = listStates([numbered]);
    // The order the engine itself walks a definition's variants in: Object.keys of the definition.
    expect(listed.variants.map((v) => v.name)).toStrictEqual(Object.keys(numbered));
    expect(listed.variants.map((v) => v.name)).toStrictEqual(["1", "2", "b"]);
    expect(listed.variants.find((v) => v.name === "b")?.signals).toStrictEqual(["stop"]);
  });

  it("lists each target's own handlers when one definition is applied to two", () => {
    const a = make();
    const b = make();
    applyFlow(a, [player], (sm) =>
      sm.addHandler(player.ready.handlers.fetch, async ({ url }, { answer }) => answer.loaded({ url })),
    );
    applyFlow(b, [player], (sm) =>
      sm.addHandler(track.playing.handlers.start, (_args, { answer }) => answer.started()),
    );
    expect(listHandlers(a)).toStrictEqual([
      { variant: "player.ready", kind: "transition", name: "fetch", set: "implementation" },
      { variant: "track.playing", kind: "enter", name: "start", set: null },
    ]);
    expect(listHandlers(b)).toStrictEqual([
      { variant: "player.ready", kind: "transition", name: "fetch", set: null },
      { variant: "track.playing", kind: "enter", name: "start", set: "implementation" },
    ]);
  });

  describe("declarations", () => {
    const ping = defineSignal("ping");
    const linkLost = defineFact("linkLost");

    /** A socket nested in a link: open declares an enter handler, a work with a timedOut, and a call. */
    function defineSocket() {
      const socket = defineState<{ url: string }>()
        .name("socket")
        .signals({ ping })
        .facts({ linkLost })
        .variant("closed", { initial: true })
        .variant("open", {
          handlers: {
            greet: { on: "enter", args: (s) => ({ url: s.url }), outcomes: { greeted: ok(), refused: rejected() } },
            watch: { on: "background", args: () => ({}), outcomes: { seen: ok<{ at: number }>(), late: timedOut(10) } },
            sendPing: { on: "call", args: passedByCaller<{ n: number }>(), outcomes: { pinged: ok() } },
          },
        })
        .events({ opened: (before, after) => (before?.url !== after?.url ? after?.url : undefined) })
        .build();
      defineFlow(socket.closed, {});
      defineFlow(socket.open, {
        signals: { ping: () => StateResult.call(socket.open.handlers.sendPing, { n: 1 }) },
        facts: { linkLost: (s) => socket.closed(s) },
        outcomes: { seen: (s) => s, late: (s) => socket.closed(s) },
      });
      return socket;
    }

    /** A link that holds a socket, whose up variant declares a commit handler. */
    function defineLink(socket: ReturnType<typeof defineSocket>) {
      return defineState<{ socket: InstanceOf<typeof socket> }>()
        .name("link")
        .holds({ socket })
        .variant("up", {
          initial: true,
          handlers: { announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } } },
        })
        .build();
    }

    it("listStates lists the states its definitions declare they hold, what each holds, its facts and events, each variant's rows by group, and its declared handlers with their ids, moments and outcomes, a timedOut with its deadline", () => {
      const socket = defineSocket();
      const link = defineLink(socket);

      const listed = listStates([link]);
      expect(listed.map(({ name }) => name)).toEqual(["link", "socket"]);
      const [listedLink, listedSocket] = listed;

      expect(listedLink).toMatchObject({ name: "link", holds: { socket: "socket" }, facts: [], events: [] });
      expect(listedLink.variants[0].handlers).toStrictEqual([
        { name: "announce", id: "link.up.announce", on: "commit", outcomes: [{ name: "announced", kind: "ok" }] },
      ]);
      expect(listedSocket).toMatchObject({ signals: ["ping"], facts: ["linkLost"], holds: {}, events: ["opened"] });
      const open = listedSocket.variants[1];
      expect([open.signals, open.facts, open.outcomeRows]).toStrictEqual([["ping"], ["linkLost"], ["seen", "late"]]);
      expect(open.handlers).toStrictEqual([
        {
          name: "greet",
          id: "socket.open.greet",
          on: "enter",
          outcomes: [
            { name: "greeted", kind: "ok" },
            { name: "refused", kind: "rejected" },
          ],
        },
        {
          name: "watch",
          id: "socket.open.watch",
          on: "background",
          outcomes: [
            { name: "seen", kind: "ok" },
            { name: "late", kind: "rejected", timeoutMs: 10 },
          ],
        },
        { name: "sendPing", id: "socket.open.sendPing", on: "call", outcomes: [{ name: "pinged", kind: "ok" }] },
      ]);
      expect(JSON.parse(JSON.stringify([listedLink, listedSocket]))).toStrictEqual([listedLink, listedSocket]);
    });

    it("listHandlers lists first every handler the flow declares, nested states' included, with what is set for it, then the added ones", () => {
      const socket = defineSocket();
      const link = defineLink(socket);
      const target = { link: { socket: socket.closed({ url: "" }) } };
      applyFlow(target, [link], (sm) => {
        sm.addHandler(socket.open.handlers.greet, (_args, { answer }) => answer.greeted());
        sm.addCommitHandler(link.up, function announceAdded() {});
      });

      expect(listHandlers(target)).toStrictEqual([
        { variant: "link.up", kind: "commit", name: "announce", set: "added" },
        { variant: "socket.open", kind: "enter", name: "greet", set: "implementation" },
        { variant: "socket.open", kind: "background", name: "watch", set: null },
        { variant: "socket.open", kind: "call", name: "sendPing", set: null },
        { variant: "link.up", kind: "commit", name: "announceAdded" },
      ]);
    });

    it("listHandlers lists every declared handler as a stand-in while replaceHandlers is in force, and what was set before after its dispose", () => {
      const socket = defineSocket();
      const target = { socket: { url: "" } };
      applyFlow(target, [socket], (sm) =>
        sm.addHandler(socket.open.handlers.greet, (_args, { answer }) => answer.greeted()),
      );
      const sets = () => listHandlers(target).map((entry) => ("set" in entry ? entry.set : undefined));

      {
        using _standIns = replaceHandlers(target, () => () => undefined);
        expect(sets()).toStrictEqual(["stand-in", "stand-in", "stand-in"]);
      }

      expect(sets()).toStrictEqual(["implementation", null, null]);
    });
  });

  it("throws for a target with no flow, as every other call on one does", () => {
    expect(() => listHandlers({})).toThrow("doesn't contain state flows");
  });

  it("returns data that survives a JSON round trip unchanged", () => {
    const target = make();
    applyFlow(target, [player], (sm) =>
      sm.addHandler(track.playing.handlers.start, (_args, { answer }) => answer.started()),
    );
    const states = listStates([player, track]);
    const handlers = listHandlers(target);
    expect(JSON.parse(JSON.stringify(states))).toStrictEqual(states);
    expect(JSON.parse(JSON.stringify(handlers))).toStrictEqual(handlers);
  });

  /**
   * What only a nested state held in a prop no .holds() declares, named results, the adders, mocks and the handlers-off
   * switch list. plainPlayer holds plainTrack without declaring it, and neither declares a handler.
   */
  describe("named results, the adders, mocks and the handlers-off switch", () => {
    const plainTrack = defineState<Track>()
      .name("track")
      .signals({ tick })
      .variant("idle", { initial: true })
      .variant("playing")
      .build();

    type PlainPlayer = { url: string; tracks: Items<typeof plainTrack> };
    const plainPlayer = defineState<PlainPlayer>()
      .name("player")
      .signals({ add, load, tick })
      .variant("empty", { initial: true })
      .variant("loading", { transitional: true })
      .variant("ready", { async: true, results: { loaded: (data) => data as { url: string } } })
      .variant("failed")
      .build();

    const makePlain = () => ({ player: { url: "", tracks: plainTrack.items() } });

    it("lists a nested definition that no .holds() declares only when the caller names it, and a variant's named results", () => {
      // A nested definition the caller does not name is not listed.
      expect(listStates([plainPlayer]).map((s) => s.name)).toStrictEqual(["player"]);
      expect(listStates([plainPlayer])[0].variants.map((v) => v.results)).toStrictEqual([[], [], ["loaded"], []]);
    });

    it("lists the handlers registered on a target, nested states' included, by variant, then kind", () => {
      const target = makePlain();
      const onLoad = async () => HandlerResult.ok();
      applyFlow(target, [plainPlayer], (sm) => {
        sm.addEnterHandler(plainTrack.playing, function startTrack() {
          return HandlerResult.ok();
        });
        sm.addTransitionHandler(plainPlayer.ready, onLoad);
        sm.addExitHandler(plainTrack.playing, () => HandlerResult.ok());
        sm.addEnterHandler(plainTrack.playing, () => HandlerResult.ok(), { [Symbol.toStringTag]: "Deck" });
        sm.addCommitHandler(plainPlayer.ready, () => {});
      });
      expect(listHandlers(target)).toStrictEqual([
        { variant: "track.playing", kind: "enter", name: "startTrack" },
        { variant: "track.playing", kind: "enter", name: "Deck." },
        { variant: "track.playing", kind: "exit", name: "" },
        { variant: "player.ready", kind: "transition", name: "onLoad" },
        { variant: "player.ready", kind: "commit", name: "" },
      ]);
    });

    it("lists the registrations, not the mocks, with the handlers-off switch on or off", () => {
      const target = makePlain();
      applyFlow(target, [plainPlayer], (sm) =>
        sm.addEnterHandler(plainTrack.idle, function enterIdle() {
          return HandlerResult.ok();
        }),
      );
      const registered = [{ variant: "track.idle", kind: "enter", name: "enterIdle" }];
      using _mock = mockHandlers(plainTrack.idle, {
        enter: function mocked() {
          return HandlerResult.ok();
        },
      });
      expect(listHandlers(target)).toStrictEqual(registered);
      setHandlersDisabled(true);
      try {
        expect(listHandlers(target)).toStrictEqual(registered);
      } finally {
        setHandlersDisabled(false);
      }
    });
  });
});
